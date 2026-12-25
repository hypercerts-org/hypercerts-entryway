import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import type {
  SpacesKemMigrationLease,
  SpacesMigrationStore,
} from "../../database/spaces-migration.port.js";
import { SpacesMigrationPdsError } from "../../pds/spaces-migration-client.js";
import { isDirectoryOutage } from "../../plc/observations.js";
import type { PublishKemOutcome } from "./publish-kem.js";

export interface HostSpacesMigrationSnapshot {
  readonly publisher?: unknown;
  readonly total?: unknown;
}

export interface SpacesMigrationWorkerDeps {
  store: SpacesMigrationStore;
  publishKem: (did: string) => Promise<PublishKemOutcome>;
  listAssociatedHostIds: () => Promise<readonly string[]>;
  readHostHealth: (
    hostId: string,
  ) => Promise<{ spacesMigration?: HostSpacesMigrationSnapshot } | null>;
  listActiveAccounts: (
    hostIds: readonly string[],
    limit: number,
    before?: number,
  ) => Promise<{
    accounts: readonly {
      did: string;
      hostId: string;
      attention: readonly string[];
    }[];
    next: number | null;
  }>;
  owner: string;
  enabled: boolean;
  publishIntervalMs: number;
  jitterWindowMs: number;
  leaseMs?: number;
  batchLimit?: number;
  shouldStop?: () => boolean;
  onWake?: () => void;
}

export interface SpacesMigrationWorker {
  runPass(): Promise<void>;
  wake(): void;
  setWake(callback: (() => void) | undefined): void;
  stop(): void;
}

const PLC_BACKOFF_BASE_MS = 30_000;
const PLC_BACKOFF_CAP_MS = 3_600_000;
const AUTHORITY_BACKOFF_BASE_MS = 60_000;
const AUTHORITY_BACKOFF_CAP_MS = 86_400_000;
const DEFER_MS = 30_000;
const UNSUPPORTED_DEFER_MS = 60_000;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 50;
const SEED_PAGE_LIMIT = 100;
const BUSY = new Set([
  "OperationPending",
  "OperationConflict",
  "OperationLeaseLost",
]);
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9]{0,127}$/;

const expBackoff = (attempts: number, baseMs: number, capMs: number): number =>
  Math.min(capMs, baseMs * 2 ** Math.min(attempts, 11));

function errorCodeOf(error: unknown): string | undefined {
  const thrown = error as { error?: unknown; code?: unknown } | null;
  const code = thrown?.error ?? thrown?.code;
  return typeof code === "string" && SAFE_CODE.test(code) ? code : undefined;
}

/** A host is eligible for Entryway KEM backfill only when `_health.spacesMigration`
 * is present and reports active numeric migration counters. */
export function isHostSpacesMigrationEligible(
  snapshot: HostSpacesMigrationSnapshot | null | undefined,
): boolean {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (snapshot.publisher === "complete") return false;
  return typeof snapshot.total === "number" && Number.isFinite(snapshot.total);
}

/** Multi-node safe paced backfill worker for `#atproto_kem` publication. */
export function createSpacesMigrationWorker(
  deps: SpacesMigrationWorkerDeps,
): SpacesMigrationWorker {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const detached = AsyncLocalStorage.snapshot();
  let stopped = false;
  let wakeCallback: (() => void) | undefined = deps.onWake;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  const isStopping = () => stopped || (deps.shouldStop?.() ?? false);

  async function eligibleHosts(): Promise<string[]> {
    const eligible: string[] = [];
    for (const hostId of await deps.listAssociatedHostIds()) {
      const health = await deps.readHostHealth(hostId);
      if (isHostSpacesMigrationEligible(health?.spacesMigration))
        eligible.push(hostId);
    }
    return eligible;
  }

  async function seedAccounts(hostIds: readonly string[]): Promise<void> {
    let before: number | undefined;
    while (!isStopping()) {
      const page = await deps.listActiveAccounts(
        hostIds,
        SEED_PAGE_LIMIT,
        before,
      );
      const entries = page.accounts
        .filter((item) => !item.attention.includes("takenDown"))
        .map((item) => ({ did: item.did, pdsId: item.hostId }));
      if (entries.length > 0) await deps.store.seedPending(entries);
      if (page.next === null) break;
      before = page.next;
    }
  }

  async function applyOutcome(
    claimed: SpacesKemMigrationLease,
    outcome: PublishKemOutcome,
  ): Promise<void> {
    switch (outcome.status) {
      case "published":
        await deps.store.recordPublished(claimed.did, deps.owner);
        if (!outcome.alreadyPublished) await deps.store.clearGlobalBackoff();
        return;
      case "parked":
        await deps.store.park(claimed.did, deps.owner);
        return;
      case "excluded":
        if (outcome.reason === "pds-unsupported")
          await deps.store.defer(claimed.did, deps.owner, UNSUPPORTED_DEFER_MS);
        else await deps.store.remove(claimed.did);
        return;
      case "unpublishable":
        await deps.store.recordUnpublishable(
          claimed.did,
          deps.owner,
          outcome.reason,
        );
        return;
      case "deferred":
        if (outcome.reason === "authority-not-delegated") {
          await deps.store.recordRetryableFailure({
            did: claimed.did,
            leaseOwner: deps.owner,
            errorCode: outcome.reason,
            delayMs: expBackoff(
              claimed.attempts,
              AUTHORITY_BACKOFF_BASE_MS,
              AUTHORITY_BACKOFF_CAP_MS,
            ),
          });
          return;
        }
        await deps.store.defer(claimed.did, deps.owner, DEFER_MS);
    }
  }

  async function applyError(
    claimed: SpacesKemMigrationLease,
    error: unknown,
  ): Promise<boolean> {
    const code = errorCodeOf(error);
    if (error instanceof SpacesMigrationPdsError) {
      await deps.store.recordRetryableFailure({
        did: claimed.did,
        leaseOwner: deps.owner,
        errorCode: code ?? "UpstreamUnavailable",
        delayMs: expBackoff(
          claimed.attempts,
          PLC_BACKOFF_BASE_MS,
          PLC_BACKOFF_CAP_MS,
        ),
      });
      return true;
    }
    if (isDirectoryOutage(error) || code === "CustodyEvidenceUnavailable") {
      const state = await deps.store.recordGlobalBackoff({
        baseMs: PLC_BACKOFF_BASE_MS,
        capMs: PLC_BACKOFF_CAP_MS,
      });
      await deps.store.defer(
        claimed.did,
        deps.owner,
        Math.max(DEFER_MS, state.backoffMs),
      );
      return false;
    }
    if (code && BUSY.has(code)) {
      await deps.store.defer(claimed.did, deps.owner, DEFER_MS);
      return true;
    }
    await deps.store.recordRetryableFailure({
      did: claimed.did,
      leaseOwner: deps.owner,
      errorCode: code ?? "SpacesKemPublishFailed",
      delayMs: expBackoff(
        claimed.attempts,
        PLC_BACKOFF_BASE_MS,
        PLC_BACKOFF_CAP_MS,
      ),
    });
    return true;
  }

  async function runPass(): Promise<void> {
    if (!deps.enabled || isStopping()) return;
    const delay =
      deps.jitterWindowMs > 0 ? randomInt(0, deps.jitterWindowMs + 1) : 0;
    await deps.store.ensureGlobalState(delay);
    const hostIds = await eligibleHosts();
    if (hostIds.length === 0) return;
    await seedAccounts(hostIds);
    for (let processed = 0; processed < batchLimit; processed++) {
      if (isStopping()) break;
      const claimed = await deps.store.claimNext({
        owner: deps.owner,
        leaseMs,
        publishIntervalMs: deps.publishIntervalMs,
        eligibleHostIds: hostIds,
      });
      if (!claimed) break;
      try {
        await applyOutcome(claimed, await deps.publishKem(claimed.did));
      } catch (error) {
        if (!(await applyError(claimed, error))) break;
      }
    }
  }

  const wake = (): void => {
    if (!deps.enabled || isStopping() || !wakeCallback || wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      if (!deps.enabled || isStopping()) return;
      detached(() => wakeCallback?.());
    }, 0).unref();
  };

  return {
    runPass,
    wake,
    setWake(callback) {
      wakeCallback = callback;
    },
    stop() {
      stopped = true;
      clearTimeout(wakeTimer ?? undefined);
    },
  };
}

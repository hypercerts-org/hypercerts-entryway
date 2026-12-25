import {
  adminAuditEvent,
  type AdminAuditEvent,
  hostCheckOf,
  type AdminAuthority,
  type AssertHost,
} from "../../accounts/admin-audit.js";
import { DomainError } from "../../accounts/errors.js";
import { isTakenDown } from "../../accounts/takedown.js";
import type { AccountRow } from "../../accounts/types.js";
import type { AccountTransactor } from "../../database/accounts.port.js";
import { HttpError } from "../../http/http-error.mjs";
import type {
  TakedownClient,
  TakedownPds,
} from "../../pds/account-takedown.js";

export interface AccountTakedownDeps {
  db: { transact<T>(operation: () => Promise<T>): Promise<T> };
  storage: Pick<
    AccountTransactor,
    "getByDid" | "setTakedown" | "confirmTakedown" | "listPendingTakedowns"
  >;
  /** An account by DID or handle. */
  get(id: string): Promise<AccountRow | null>;
  /** The host the account is placed on, authenticated against the registry. */
  pdsFor(row: AccountRow): Promise<TakedownPds>;
  pds: TakedownClient;
  /** One owner per account across nodes. */
  serialized(
    did: string,
    perform: () => Promise<void>,
    intent: { kind: string; request: unknown },
  ): Promise<void>;
  assertNoMigration(did: string): Promise<void>;
  /** The host that an unfinished move takes the account to, or null. */
  unfinishedMoveTarget(did: string): Promise<string | null>;
  /** Ends every session and token of the account; keeps its passwords. The
   * person's browser sessions end as well, unless they are preserved. */
  revokeAccount(
    did: string,
    options: { preserveBrowserSessions: boolean },
  ): Promise<void>;
  /** Stores the audit record on the caller's transaction. */
  recordEvent(event: AdminAuditEvent & { ref: string | null }): Promise<void>;
  onTakedownReversed?(did: string, pdsId: string): Promise<unknown>;
  now?: () => Date;
}

export interface TakedownState {
  did: string;
  applied: boolean;
  ref: string | null;
  /** Whether the PDS has confirmed this state. */
  confirmed: boolean;
}

export interface TakedownResult extends TakedownState {
  /** The code of the failure that left the PDS unconfirmed. */
  error?: string;
}

export interface TakedownStatus extends TakedownState {
  handle: string;
  hostId: string;
  accountStatus: string;
}

export interface TakedownRepairItem {
  id: string;
  status: "complete" | "pending";
  error?: string;
}

// Each attempt that reaches the PDS adds a row to authority_operations, so a
// failing account is left alone for a while on this node.
const RETRY_AFTER_MS = 5 * 60_000;

// A move or another account operation in progress is not a failure of the PDS:
// the next pass retries, and refusing it adds no row.
const WAITING = new Set(["MigrationPending", "OperationPending"]);

const stateOf = (row: AccountRow): TakedownState => ({
  did: row.did,
  applied: isTakenDown(row),
  ref: row.takedownRef ?? null,
  confirmed: row.takedownSyncPending !== true,
});

const notFound = () =>
  new HttpError(404, "AccountNotFound", "Account not found");

function failureCode(error: unknown): string {
  const thrown = error as { error?: unknown; code?: unknown } | null;
  const code = thrown?.error ?? thrown?.code;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9]{0,127}$/.test(code)
    ? code
    : "UpstreamUnavailable";
}

/**
 * An account takedown. Entryway applies its own state first, together with
 * revoking every session; the PDS follows and a worker retries until it
 * confirms. The call to the PDS is an absolute write followed by a read that
 * must match, so a lost reply or a repeat is safe.
 */
export function createAccountTakedown(deps: AccountTakedownDeps) {
  const { storage } = deps;
  const retryAfter = new Map<string, number>();
  const now = deps.now ?? (() => new Date());

  async function sync(did: string): Promise<void> {
    // Checked before admission so waiting out a move adds no operation row.
    await deps.assertNoMigration(did);
    await deps.serialized(
      did,
      async () => {
        await deps.assertNoMigration(did);
        const row = await storage.getByDid(did);
        if (!row) throw notFound();
        const ref = row.takedownRef ?? null;
        if (row.status !== "deleted") {
          const pds = await deps.pdsFor(row);
          await deps.pds.write(pds, did, ref);
          const observed = await deps.pds.read(pds, did);
          // No account on the PDS means nothing there to enforce.
          if (observed !== null && observed !== (ref !== null))
            throw new DomainError(
              "UpstreamUnavailable",
              503,
              "The PDS did not confirm the takedown",
            );
        }
        await storage.confirmTakedown(did, ref);
      },
      { kind: "account-takedown", request: {} },
    );
  }

  /** The takedown state goes with the account to the destination of a move, so a
   * PDS operator who does not hold that host waits for the move to end. */
  async function assertStaysInScope(
    did: string,
    currentHostIds: AdminAuthority["currentHostIds"] | null,
  ): Promise<void> {
    if (!currentHostIds) return;
    const target = await deps.unfinishedMoveTarget(did);
    if (target === null) return;
    if (!(await currentHostIds()).includes(target))
      throw new HttpError(
        409,
        "MigrationPending",
        "An unfinished move takes this account to a PDS you do not administer, and its takedown state goes with it. Nothing was changed. A fleet administrator can still change it",
      );
  }

  async function set(
    did: string,
    {
      applied,
      ref,
      ...authority
    }: AdminAuthority & {
      applied: boolean;
      ref?: string | undefined;
    },
  ): Promise<TakedownResult> {
    const change = applied ? "admin-takedown" : "admin-takedown-reversed";
    const { actor, hostScoped } = authority;
    const authorizeChange = hostCheckOf(authority, "authorizeChange");
    const currentHostIds = hostCheckOf(authority, "currentHostIds");
    await deps.db.transact(async () => {
      const row = await storage.getByDid(did);
      await authorizeChange?.(change, did, row?.pdsId);
      if (!row || row.status === "deleted") throw notFound();
      await assertStaysInScope(did, currentHostIds);
      const taken = isTakenDown(row);
      if (applied && row.status !== "active" && row.status !== "deactivated")
        throw new HttpError(
          409,
          "AccountUnavailable",
          "Only an active or deactivated account can be taken down",
        );
      const takedownRef = applied
        ? (row.takedownRef ?? ref ?? now().toISOString())
        : null;
      await storage.setTakedown(did, takedownRef, true);
      if (applied === taken) return;
      await deps.recordEvent(
        adminAuditEvent(change, did, actor, { ref: takedownRef }),
      );
      if (applied)
        await deps.revokeAccount(did, {
          preserveBrowserSessions: hostScoped === true,
        });
      else if (row.status === "active")
        await deps.onTakedownReversed?.(did, row.pdsId);
    });
    // A new state is a new intent: an earlier failure's pause no longer applies.
    retryAfter.delete(did);
    let failure: string | undefined;
    try {
      await sync(did);
    } catch (error) {
      failure = failureCode(error);
    }
    const row = await storage.getByDid(did);
    if (!row) throw notFound();
    const state = stateOf(row);
    return state.confirmed || failure === undefined
      ? state
      : { ...state, error: failure };
  }

  async function status(
    id: string,
    assertHost?: AssertHost,
  ): Promise<TakedownStatus> {
    const row = await deps.get(id);
    assertHost?.(row?.pdsId);
    if (!row) throw notFound();
    return {
      ...stateOf(row),
      handle: row.handle,
      hostId: row.pdsId,
      accountStatus: row.status,
    };
  }

  async function reconcile(): Promise<TakedownRepairItem[]> {
    const items: TakedownRepairItem[] = [];
    for (const did of await storage.listPendingTakedowns()) {
      if ((retryAfter.get(did) ?? 0) > Date.now()) continue;
      const id = `takedown:${did}`;
      try {
        await sync(did);
        retryAfter.delete(did);
        items.push({ id, status: "complete" });
      } catch (error) {
        const code = failureCode(error);
        if (!WAITING.has(code))
          retryAfter.set(did, Date.now() + RETRY_AFTER_MS);
        items.push({ id, status: "pending", error: code });
      }
    }
    return items;
  }

  return { set, sync, status, reconcile };
}

export type AccountTakedown = ReturnType<typeof createAccountTakedown>;

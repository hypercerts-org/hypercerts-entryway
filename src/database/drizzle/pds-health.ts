import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { PdsHealthIncidents } from "./pds-health-incidents.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import {
  parseSpacesMigrationHealthObject,
  type PdsHealthClaim,
  type PdsHealthStatus,
  type PdsHealthStore,
  type PdsSpacesMigrationHealth,
} from "../pds-health.port.js";

const FRESHNESS_MS = 45_000;
const FAILURE_THRESHOLD = 3;
const RECOVERY_THRESHOLD = 2;

function storedSpacesMigration(
  raw: string | null,
): PdsSpacesMigrationHealth | undefined {
  if (raw === null) return undefined;
  try {
    return parseSpacesMigrationHealthObject(JSON.parse(raw)) ?? undefined;
  } catch {
    return undefined;
  }
}

function unknownStale(result: PdsHealthStatus): PdsHealthStatus {
  const { spacesMigration: _stale, ...base } = result;
  return { ...base, state: "unknown", fresh: false };
}

function project(
  row: StoredRow<"pds_host_health">,
  now: number,
): PdsHealthStatus {
  if (
    row.state !== "unknown" &&
    row.state !== "healthy" &&
    row.state !== "unhealthy"
  )
    throw new Error("InvalidPdsHealthState");
  const spacesMigration = storedSpacesMigration(row.spaces_migration);
  return {
    revision: row.revision,
    state: row.state,
    fresh: row.observed_at !== null && row.observed_at + FRESHNESS_MS > now,
    split:
      row.public_ok !== null &&
      row.internal_ok !== null &&
      row.public_ok !== row.internal_ok,
    publicOk: row.public_ok,
    internalOk: row.internal_ok,
    failures: row.failures,
    successes: row.successes,
    observedAt: row.observed_at,
    completedAt: row.completed_at,
    ...(spacesMigration ? { spacesMigration } : {}),
  };
}
/** The completing claim is still the row's live claim under the same policy. */
function assertClaimHeld(
  row: StoredRow<"pds_host_health"> | undefined,
  policy: StoredRow<"pds_host_verifier_policies"> | undefined,
  claim: PdsHealthClaim,
  now: number,
): asserts row is StoredRow<"pds_host_health"> {
  if (
    row?.revision !== claim.revision ||
    row.claim_id !== claim.claimId ||
    row.generation !== claim.generation ||
    row.claim_started_at !== claim.observedAt ||
    row.policy_generation !== claim.policyGeneration ||
    row.policy_fingerprint !== claim.policyFingerprint ||
    policy?.revision !== claim.revision ||
    policy.generation !== claim.policyGeneration ||
    policy.fingerprint !== claim.policyFingerprint ||
    row.claim_expires_at === null ||
    row.claim_expires_at <= now
  )
    throw new Error("PdsHealthClaimConflict");
}

/** Counters carry over only from a fresh observation; thresholds flip the state. */
function nextCounters(
  passed: boolean,
  fresh: StoredRow<"pds_host_health"> | undefined,
  prior: PdsHealthStatus["state"],
) {
  const failures = passed
    ? 0
    : Math.min(FAILURE_THRESHOLD, (fresh?.failures ?? 0) + 1);
  const successes = passed
    ? Math.min(RECOVERY_THRESHOLD, (fresh?.successes ?? 0) + 1)
    : 0;
  let state = prior;
  if (failures >= FAILURE_THRESHOLD) state = "unhealthy";
  else if (successes >= RECOVERY_THRESHOLD) state = "healthy";
  return { failures, successes, state };
}
export function createPdsHealthStore(
  db: DatabaseExecutor,
  incidents?: PdsHealthIncidents,
): PdsHealthStore {
  const hosts = db.tables.pds_hosts,
    health = db.tables.pds_host_health,
    policies = db.tables.pds_host_verifier_policies;
  async function active(
    hostId: string,
    revision: number,
    allowRetired = false,
  ) {
    const [host] = await db.read("pds_hosts", { where: eq(hosts.id, hostId) });
    if (
      host?.association !== "associated" ||
      (!allowRetired && host.lifecycle === "retired") ||
      host.active_revision !== revision
    )
      throw new Error("PdsHealthRevisionConflict");
  }
  return {
    async claim(hostId, revision, leaseMs, intervalMs, policyFingerprint) {
      if (
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(leaseMs) ||
        leaseMs < 1 ||
        leaseMs > 30_000 ||
        !Number.isSafeInteger(intervalMs) ||
        intervalMs < 0 ||
        intervalMs > 600_000 ||
        typeof policyFingerprint !== "string" ||
        !policyFingerprint
      )
        throw new Error("InvalidPdsHealthClaim");
      return db.transact(async () => {
        await active(hostId, revision);
        const now = await db.databaseTime();
        const [policy] = await db.read("pds_host_verifier_policies", {
          where: eq(policies.host_id, hostId),
        });
        if (
          policy?.revision !== revision ||
          policy.fingerprint !== policyFingerprint
        )
          throw new Error("PdsHealthPolicyConflict");
        const [previous] = await db.read("pds_host_health", {
          where: eq(health.host_id, hostId),
        });
        if (
          previous?.claim_id &&
          previous.claim_expires_at !== null &&
          previous.claim_expires_at > now
        )
          throw new Error("PdsHealthPending");
        const samePolicy =
          previous?.revision === revision &&
          previous.policy_generation === policy.generation &&
          previous.policy_fingerprint === policy.fingerprint;
        if (
          samePolicy &&
          previous.next_sample_at !== null &&
          previous.next_sample_at > now
        )
          throw new Error("PdsHealthNotDue");
        const generation = (previous?.generation ?? 0) + 1;
        if (!Number.isSafeInteger(generation))
          throw new Error("InvalidPdsHealthState");
        const claimId = randomUUID();
        const reset = samePolicy
          ? {}
          : {
              observed_at: null,
              completed_at: null,
              public_ok: null,
              internal_ok: null,
              failures: 0,
              successes: 0,
              state: "unknown",
              spaces_migration: null,
            };
        const value = {
          ...reset,
          monitor_observed_at:
            previous?.revision === revision
              ? previous.monitor_observed_at
              : null,
          revision,
          generation,
          claim_id: claimId,
          claim_started_at: now,
          claim_expires_at: now + leaseMs,
          next_sample_at: now + intervalMs,
          policy_generation: policy.generation,
          policy_fingerprint: policy.fingerprint,
        };
        if (previous)
          await db.update("pds_host_health", value, eq(health.host_id, hostId));
        else
          await db.insert("pds_host_health", {
            host_id: hostId,
            revision,
            generation,
            claim_id: claimId,
            claim_started_at: now,
            claim_expires_at: now + leaseMs,
            next_sample_at: now + intervalMs,
            policy_generation: policy.generation,
            policy_fingerprint: policy.fingerprint,
            observed_at: null,
            monitor_observed_at: null,
            completed_at: null,
            public_ok: null,
            internal_ok: null,
            failures: 0,
            successes: 0,
            state: "unknown",
            spaces_migration: null,
          });
        return {
          hostId,
          revision,
          claimId,
          generation,
          observedAt: now,
          policyGeneration: policy.generation,
          policyFingerprint: policy.fingerprint,
        };
      });
    },
    async complete(claim: PdsHealthClaim, observation) {
      if (
        typeof observation.publicOk !== "boolean" ||
        typeof observation.internalOk !== "boolean"
      )
        throw new Error("InvalidPdsHealthObservation");
      let validatedMigration: PdsSpacesMigrationHealth | null | undefined;
      if (observation.spacesMigration !== undefined) {
        if (observation.spacesMigration === null) {
          validatedMigration = null;
        } else {
          const parsed = parseSpacesMigrationHealthObject(
            observation.spacesMigration,
          );
          if (!parsed) throw new Error("InvalidPdsHealthObservation");
          validatedMigration = parsed;
        }
      }
      return db.transact(async () => {
        await active(claim.hostId, claim.revision);
        const now = await db.databaseTime();
        const [row] = await db.read("pds_host_health", {
          where: eq(health.host_id, claim.hostId),
        });
        const [policy] = await db.read("pds_host_verifier_policies", {
          where: eq(policies.host_id, claim.hostId),
        });
        assertClaimHeld(row, policy, claim, now);
        const wasFresh =
          row.observed_at !== null && row.observed_at + FRESHNESS_MS > now;
        const prior = wasFresh ? project(row, now).state : "unknown";
        const passed = observation.publicOk && observation.internalOk;
        const { failures, successes, state } = nextCounters(
          passed,
          wasFresh ? row : undefined,
          prior,
        );
        let spacesMigrationJson: string | null;
        if (validatedMigration !== undefined) {
          spacesMigrationJson =
            validatedMigration === null
              ? null
              : JSON.stringify(validatedMigration);
        } else if (observation.publicOk || observation.internalOk) {
          spacesMigrationJson = null;
        } else {
          spacesMigrationJson = wasFresh ? row.spaces_migration : null;
        }
        const changed = await db.update(
          "pds_host_health",
          {
            claim_id: null,
            claim_expires_at: null,
            claim_started_at: null,
            observed_at: claim.observedAt,
            monitor_observed_at: claim.observedAt,
            completed_at: now,
            public_ok: observation.publicOk,
            internal_ok: observation.internalOk,
            failures,
            successes,
            state,
            spaces_migration: spacesMigrationJson,
          },
          and(
            eq(health.host_id, claim.hostId),
            eq(health.claim_id, claim.claimId),
            eq(health.generation, claim.generation),
          )!,
        );
        if (changed !== 1) throw new Error("PdsHealthClaimConflict");
        await incidents?.transition(
          claim.hostId,
          claim.revision,
          now,
          !passed,
          passed && successes >= RECOVERY_THRESHOLD,
        );
        const [saved] = await db.read("pds_host_health", {
          where: eq(health.host_id, claim.hostId),
        });
        if (!saved) throw new Error("InvalidPdsHealthState");
        return project(saved, now);
      });
    },
    async status(hostId) {
      return db.transact(async () => {
        const [row] = await db.read("pds_host_health", {
          where: eq(health.host_id, hostId),
        });
        if (!row) return null;
        const result = project(row, await db.databaseTime());
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        // A sample taken under a superseded revision says nothing about the
        // active one: report it as unknown rather than failing the reader.
        if (
          host?.association === "associated" &&
          host.active_revision !== null &&
          host.active_revision !== row.revision
        )
          return unknownStale(result);
        await active(hostId, row.revision, true);
        const [policy] = await db.read("pds_host_verifier_policies", {
          where: eq(policies.host_id, hostId),
        });
        if (
          policy?.revision !== row.revision ||
          policy.generation !== row.policy_generation ||
          policy.fingerprint !== row.policy_fingerprint
        )
          return unknownStale(result);
        return result;
      });
    },
  };
}

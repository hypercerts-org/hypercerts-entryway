import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type {
  SpacesKemGlobalState,
  SpacesKemMigrationRow,
  SpacesKemMigrationState,
  SpacesMigrationStore,
} from "../spaces-migration.port.js";

const INSERT_CHUNK = 500;
const DEFAULT_BACKOFF_BASE_MS = 30_000;
const DEFAULT_BACKOFF_CAP_MS = 3_600_000;
const CLEAR_LEASE = { lease_owner: null, lease_expires_at: null } as const;
const invalid = () => new Error("InvalidSpacesMigrationState");

function assertNonNegativeInt(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid();
}

function assertLabel(value: string): void {
  if (typeof value !== "string" || !value || value.length > 128)
    throw invalid();
}

const mapRow = (
  row: StoredRow<"spaces_kem_migrations">,
): SpacesKemMigrationRow => ({
  did: row.did,
  pdsId: row.pds_id,
  state: row.state as SpacesKemMigrationState,
  priority: row.priority === 1 ? 1 : 0,
  attempts: row.attempts,
  nextAttemptAt: row.next_attempt_at,
  leaseOwner: row.lease_owner,
  leaseExpiresAt: row.lease_expires_at,
  lastError: row.last_error,
  unpublishableReason: row.unpublishable_reason,
  updatedAt: row.updated_at,
});

const mapGlobal = (
  row: StoredRow<"spaces_kem_migration_state">,
): SpacesKemGlobalState => ({
  publishStartAt: row.publish_start_at,
  nextPublishAt: row.next_publish_at,
  backoffUntil: row.backoff_until,
  backoffMs: row.backoff_ms,
  updatedAt: row.updated_at,
});

export function createSpacesMigrationStore(
  db: DatabaseExecutor,
): SpacesMigrationStore {
  const m = db.tables.spaces_kem_migrations;
  const s = db.tables.spaces_kem_migration_state;
  const leased = (did: string, leaseOwner: string) =>
    and(eq(m.did, did), eq(m.state, "pending"), eq(m.lease_owner, leaseOwner))!;
  const ensureStateRow = async (now: number, publishStartAt: number | null) => {
    await db.insert(
      "spaces_kem_migration_state",
      {
        id: 1,
        publish_start_at: publishStartAt,
        next_publish_at: null,
        backoff_until: null,
        backoff_ms: 0,
        updated_at: now,
      },
      { ignoreConflict: true },
    );
    const [row] = await db.read("spaces_kem_migration_state", {
      where: eq(s.id, 1),
      limit: 1,
    });
    if (!row) throw invalid();
    return row;
  };
  const pendingRow = (
    did: string,
    pdsId: string,
    priority: 0 | 1,
    now: number,
  ) => ({
    did,
    pds_id: pdsId,
    state: "pending",
    priority,
    attempts: 0,
    next_attempt_at: now,
    ...CLEAR_LEASE,
    last_error: null,
    unpublishable_reason: null,
    updated_at: now,
  });
  const updateLeased = (
    did: string,
    leaseOwner: string,
    fields: (now: number) => Record<string, unknown>,
  ) =>
    db.transact(async () => {
      const now = await db.databaseTime();
      return (
        (await db.update(
          "spaces_kem_migrations",
          { ...fields(now), ...CLEAR_LEASE, updated_at: now },
          leased(did, leaseOwner),
        )) === 1
      );
    });

  return {
    async ensureGlobalState(jitterDelayMs) {
      assertNonNegativeInt(jitterDelayMs);
      return db.transact(async () => {
        const now = await db.databaseTime();
        const row = await ensureStateRow(now, now + jitterDelayMs);
        if (row.publish_start_at !== null) return mapGlobal(row);
        const startAt = now + jitterDelayMs;
        await db.update(
          "spaces_kem_migration_state",
          { publish_start_at: startAt, updated_at: now },
          eq(s.id, 1),
        );
        return mapGlobal({
          ...row,
          publish_start_at: startAt,
          updated_at: now,
        });
      });
    },

    async readGlobalState() {
      const [row] = await db.read("spaces_kem_migration_state", {
        where: eq(s.id, 1),
        limit: 1,
      });
      return row ? mapGlobal(row) : null;
    },

    async enqueue({ did, pdsId, priority = 0, reopenOnHostChange = false }) {
      await db.transact(async () => {
        const now = await db.databaseTime();
        await db.insert(
          "spaces_kem_migrations",
          pendingRow(did, pdsId, priority, now),
          { ignoreConflict: true },
        );
        const [existing] = await db.read("spaces_kem_migrations", {
          where: eq(m.did, did),
          limit: 1,
        });
        if (!existing || existing.pds_id === pdsId) return;
        if (reopenOnHostChange) {
          const prio = existing.priority === 1 || priority === 1 ? 1 : 0;
          await db.update(
            "spaces_kem_migrations",
            pendingRow(did, pdsId, prio, now),
            eq(m.did, did),
          );
        } else if (
          existing.state === "pending" ||
          existing.state === "parked"
        ) {
          await db.update(
            "spaces_kem_migrations",
            { pds_id: pdsId, updated_at: now },
            eq(m.did, did),
          );
        }
      });
    },

    async seedPending(entries) {
      if (entries.length === 0) return 0;
      return db.transact(async () => {
        const now = await db.databaseTime();
        const total = async () =>
          [
            ...(await db.countBy("spaces_kem_migrations", m.state)).values(),
          ].reduce((sum, count) => sum + count, 0);
        const before = await total();
        for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
          await db.insert(
            "spaces_kem_migrations",
            entries
              .slice(i, i + INSERT_CHUNK)
              .map(({ did, pdsId }) => pendingRow(did, pdsId, 0, now)),
            { ignoreConflict: true },
          );
        }
        return (await total()) - before;
      });
    },

    async bumpPriority(did, pdsId) {
      await db.transact(async () => {
        const now = await db.databaseTime();
        await db.insert(
          "spaces_kem_migrations",
          pendingRow(did, pdsId, 1, now),
          { ignoreConflict: true },
        );
        await db.update(
          "spaces_kem_migrations",
          { pds_id: pdsId, priority: 1, next_attempt_at: now, updated_at: now },
          and(eq(m.did, did), eq(m.state, "pending"))!,
        );
      });
    },

    async claimNext({ owner, leaseMs, publishIntervalMs, eligibleHostIds }) {
      assertLabel(owner);
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw invalid();
      assertNonNegativeInt(publishIntervalMs);
      if (eligibleHostIds.length === 0) return null;
      return db.transact(async () => {
        const now = await db.databaseTime();
        const state = await ensureStateRow(now, null);
        if (state.backoff_until !== null && state.backoff_until > now)
          return null;
        const normalAllowed =
          (state.publish_start_at === null || state.publish_start_at <= now) &&
          (state.next_publish_at === null || state.next_publish_at <= now);
        const [candidate] = await db.read("spaces_kem_migrations", {
          where: and(
            inArray(m.pds_id, [...eligibleHostIds]),
            eq(m.state, "pending"),
            or(isNull(m.next_attempt_at), lte(m.next_attempt_at, now)),
            or(isNull(m.lease_expires_at), lte(m.lease_expires_at, now)),
            ...(normalAllowed ? [] : [eq(m.priority, 1)]),
          ),
          orderBy: [desc(m.priority), asc(m.next_attempt_at), asc(m.did)],
          limit: 1,
        });
        if (!candidate) return null;
        const leaseExpiresAt = now + leaseMs;
        const changed = await db.update(
          "spaces_kem_migrations",
          {
            lease_owner: owner,
            lease_expires_at: leaseExpiresAt,
            updated_at: now,
          },
          and(
            eq(m.did, candidate.did),
            eq(m.state, "pending"),
            or(isNull(m.lease_expires_at), lte(m.lease_expires_at, now)),
          )!,
        );
        if (changed !== 1) return null;
        if (candidate.priority === 0 && publishIntervalMs > 0) {
          await db.update(
            "spaces_kem_migration_state",
            { next_publish_at: now + publishIntervalMs, updated_at: now },
            eq(s.id, 1),
          );
        }
        return {
          did: candidate.did,
          pdsId: candidate.pds_id,
          priority: candidate.priority === 1 ? 1 : 0,
          attempts: candidate.attempts,
          leaseOwner: owner,
          leaseExpiresAt,
        };
      });
    },

    async park(did, leaseOwner) {
      if (leaseOwner !== undefined) {
        return updateLeased(did, leaseOwner, () => ({
          state: "parked",
          next_attempt_at: null,
        }));
      }
      return db.transact(async () => {
        const now = await db.databaseTime();
        return (
          (await db.update(
            "spaces_kem_migrations",
            {
              state: "parked",
              next_attempt_at: null,
              ...CLEAR_LEASE,
              updated_at: now,
            },
            and(eq(m.did, did), eq(m.state, "pending"))!,
          )) === 1
        );
      });
    },

    async unpark(did, pdsId) {
      return db.transact(async () => {
        const now = await db.databaseTime();
        return (
          (await db.update(
            "spaces_kem_migrations",
            {
              state: "pending",
              ...(pdsId ? { pds_id: pdsId } : {}),
              next_attempt_at: now,
              ...CLEAR_LEASE,
              updated_at: now,
            },
            and(eq(m.did, did), eq(m.state, "parked"))!,
          )) === 1
        );
      });
    },

    recordPublished: (did, leaseOwner) =>
      updateLeased(did, leaseOwner, () => ({
        state: "published",
        next_attempt_at: null,
        last_error: null,
        unpublishable_reason: null,
      })),

    recordUnpublishable(did, leaseOwner, reason) {
      assertLabel(reason);
      return updateLeased(did, leaseOwner, () => ({
        state: "unpublishable",
        next_attempt_at: null,
        last_error: null,
        unpublishable_reason: reason,
      }));
    },

    recordRetryableFailure({ did, leaseOwner, errorCode, delayMs }) {
      assertLabel(errorCode);
      assertNonNegativeInt(delayMs);
      return updateLeased(did, leaseOwner, (now) => ({
        attempts: sql`${m.attempts} + 1`,
        last_error: errorCode,
        next_attempt_at: now + delayMs,
      }));
    },

    defer(did, leaseOwner, delayMs) {
      assertNonNegativeInt(delayMs);
      return updateLeased(did, leaseOwner, (now) => ({
        next_attempt_at: now + delayMs,
      }));
    },

    async recordGlobalBackoff(options) {
      const baseMs = options?.baseMs ?? DEFAULT_BACKOFF_BASE_MS;
      const capMs = options?.capMs ?? DEFAULT_BACKOFF_CAP_MS;
      if (options?.retryAfterMs !== undefined)
        assertNonNegativeInt(options.retryAfterMs);
      assertNonNegativeInt(baseMs);
      assertNonNegativeInt(capMs);
      return db.transact(async () => {
        const now = await db.databaseTime();
        const prev = await ensureStateRow(now, null);
        const nextMs =
          options?.retryAfterMs ??
          Math.min(capMs, prev.backoff_ms > 0 ? prev.backoff_ms * 2 : baseMs);
        const until = Math.max(prev.backoff_until ?? 0, now + nextMs);
        await db.update(
          "spaces_kem_migration_state",
          { backoff_until: until, backoff_ms: nextMs, updated_at: now },
          eq(s.id, 1),
        );
        return mapGlobal({
          ...prev,
          backoff_until: until,
          backoff_ms: nextMs,
          updated_at: now,
        });
      });
    },

    async clearGlobalBackoff() {
      await db.transact(async () => {
        await db.update(
          "spaces_kem_migration_state",
          {
            backoff_until: null,
            backoff_ms: 0,
            updated_at: await db.databaseTime(),
          },
          eq(s.id, 1),
        );
      });
    },

    remove: async (did) =>
      (await db.remove("spaces_kem_migrations", eq(m.did, did))) === 1,

    async read(did) {
      const [row] = await db.read("spaces_kem_migrations", {
        where: eq(m.did, did),
        limit: 1,
      });
      return row ? mapRow(row) : null;
    },

    async countByState(pdsId) {
      const grouped = await db.countBy(
        "spaces_kem_migrations",
        m.state,
        pdsId ? eq(m.pds_id, pdsId) : undefined,
      );
      return {
        pending: grouped.get("pending") ?? 0,
        published: grouped.get("published") ?? 0,
        unpublishable: grouped.get("unpublishable") ?? 0,
        parked: grouped.get("parked") ?? 0,
      };
    },
  };
}

import { and, asc, eq, inArray, isNotNull, lte } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import {
  decryptPdsCredential,
  encryptPdsCredential,
  type PdsRegistryKeyring,
} from "../pds-registry-crypto.js";
import type {
  KeyRotationItemState,
  PdsKeyRotationStatus,
  PdsKeyRotationStore,
} from "../pds-key-rotation.port.js";

const ENVELOPE_PURPOSE = "plc-rotation";
const INSERT_CHUNK = 500;
const MAX_EXCEPTIONS = 500;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 3_600_000;

const conflict = () => new Error("PdsKeyRotationConflict");

/**
 * Opens the rotation of an existing-stock host whose import is complete: one
 * `pending` item for each imported account. Idempotent, so it serves both the
 * import's completion and a key entered later for a host imported before this
 * feature existed.
 */
export async function openKeyRotation(
  db: DatabaseExecutor,
  hostId: string,
  now: number,
): Promise<void> {
  const t = db.tables;
  await db.insert(
    "pds_host_key_rotations",
    {
      host_id: hostId,
      state: "open",
      key_version: 0,
      created_at: now,
      updated_at: now,
    },
    { ignoreConflict: true },
  );
  const imports = await db.read("pds_host_imports", {
    where: and(
      eq(t.pds_host_imports.host_id, hostId),
      eq(t.pds_host_imports.state, "completed"),
    ),
  });
  for (const session of imports) {
    const dids = (
      await db.read("pds_host_import_items", {
        where: and(
          eq(t.pds_host_import_items.import_id, session.id),
          eq(t.pds_host_import_items.outcome, "imported"),
        ),
        orderBy: [asc(t.pds_host_import_items.did)],
      })
    ).map((item) => item.did);
    for (let start = 0; start < dids.length; start += INSERT_CHUNK) {
      await db.insert(
        "pds_host_key_rotation_items",
        dids.slice(start, start + INSERT_CHUNK).map((did) => ({
          host_id: hostId,
          did,
          state: "pending",
          attempts: 0,
          next_attempt_at: now,
          updated_at: now,
        })),
        { ignoreConflict: true },
      );
    }
  }
}

export function createPdsKeyRotationStore(
  db: DatabaseExecutor,
  keyring?: PdsRegistryKeyring,
): PdsKeyRotationStore {
  const t = db.tables;
  const rotations = t.pds_host_key_rotations;
  const items = t.pds_host_key_rotation_items;
  const readRotation = async (hostId: string) =>
    (
      await db.read("pds_host_key_rotations", {
        where: eq(rotations.host_id, hostId),
        limit: 1,
      })
    )[0];
  const requireKeyring = (): PdsRegistryKeyring => {
    if (!keyring) throw new Error("PdsRegistryKeyUnavailable");
    return keyring;
  };
  const open = (
    keys: PdsRegistryKeyring,
    row: StoredRow<"pds_host_key_rotations">,
  ): string | undefined =>
    row.key_id && row.nonce && row.ciphertext && row.tag
      ? decryptPdsCredential(
          keys,
          row.host_id,
          ENVELOPE_PURPOSE,
          row.key_version,
          {
            keyId: row.key_id,
            nonce: row.nonce,
            ciphertext: row.ciphertext,
            tag: row.tag,
          },
        )
      : undefined;
  const unsealed = {
    key_id: null,
    nonce: null,
    ciphertext: null,
    tag: null,
  };
  const status = async (
    row: StoredRow<"pds_host_key_rotations"> | undefined,
  ): Promise<PdsKeyRotationStatus | null> => {
    if (!row) return null;
    const grouped = await db.countBy(
      "pds_host_key_rotation_items",
      items.state,
      eq(items.host_id, row.host_id),
    );
    const counts: Record<KeyRotationItemState, number> = {
      pending: grouped.get("pending") ?? 0,
      verified: grouped.get("verified") ?? 0,
      excluded: grouped.get("excluded") ?? 0,
      blocked: grouped.get("blocked") ?? 0,
    };
    const unsettled = await db.read("pds_host_key_rotation_items", {
      where: and(
        eq(items.host_id, row.host_id),
        inArray(items.state, ["pending", "excluded", "blocked"]),
      ),
      orderBy: [asc(items.did)],
    });
    const exceptions = unsettled
      .filter((item) => item.reason !== null || item.last_error !== null)
      .slice(0, MAX_EXCEPTIONS)
      .map((item) => ({
        did: item.did,
        state: item.state as KeyRotationItemState,
        reason: item.reason,
        lastError: item.last_error,
      }));
    return {
      state: row.state as PdsKeyRotationStatus["state"],
      keyStored: row.key_id !== null,
      publicKey: row.public_key,
      counts,
      exceptions,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  };
  const currentStatus = async (hostId: string) => {
    const result = await status(await readRotation(hostId));
    if (!result) throw conflict();
    return result;
  };

  return {
    async status(hostId) {
      return db.snapshot(async () => status(await readRotation(hostId)));
    },

    async listUnverified(hostId) {
      const rows = await db.snapshot(() =>
        db.read("pds_host_key_rotation_items", {
          where: and(
            eq(items.host_id, hostId),
            inArray(items.state, ["pending", "excluded", "blocked"]),
          ),
          orderBy: [asc(items.did)],
        }),
      );
      return rows.map((item) => ({
        did: item.did,
        state: item.state as KeyRotationItemState,
        reason: item.reason,
        lastError: item.last_error,
      }));
    },

    async setKey(hostId, key, actorDid) {
      const keys = requireKeyring();
      return db.transact(async () => {
        const [host] = await db.read("pds_hosts", {
          where: eq(t.pds_hosts.id, hostId),
          limit: 1,
        });
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          host.onboarding_mode !== "existing-stock"
        )
          throw conflict();
        const now = await db.databaseTime();
        if (host.import_state === "complete")
          await openKeyRotation(db, hostId, now);
        const grouped = await db.countBy(
          "pds_host_key_rotation_items",
          items.state,
          eq(items.host_id, hostId),
        );
        const total = [...grouped.values()].reduce((a, b) => a + b, 0);
        // Nothing to rotate: no accounts were imported, or all are verified.
        if (host.import_state === "complete" && total === 0) throw conflict();
        if (total > 0 && total === (grouped.get("verified") ?? 0))
          throw conflict();
        const existing = await readRotation(hostId);
        const keyVersion = (existing?.key_version ?? 0) + 1;
        const sealed = encryptPdsCredential(
          keys,
          hostId,
          ENVELOPE_PURPOSE,
          keyVersion,
          key.privateKeyHex,
        );
        const fields = {
          state: "open",
          key_version: keyVersion,
          public_key: key.publicKey,
          key_id: sealed.keyId,
          nonce: sealed.nonce,
          ciphertext: sealed.ciphertext,
          tag: sealed.tag,
          updated_by_did: actorDid,
          updated_at: now,
          completed_at: null,
        };
        if (existing)
          await db.update(
            "pds_host_key_rotations",
            fields,
            eq(rotations.host_id, hostId),
          );
        else
          await db.insert("pds_host_key_rotations", {
            host_id: hostId,
            created_at: now,
            ...fields,
          });
        await db.update(
          "pds_host_key_rotation_items",
          {
            state: "pending",
            reason: null,
            last_error: null,
            signed_cid: null,
            attempts: 0,
            next_attempt_at: now,
            updated_at: now,
          },
          and(
            eq(items.host_id, hostId),
            inArray(items.state, ["pending", "excluded", "blocked"]),
          )!,
        );
        return currentStatus(hostId);
      });
    },

    async discard(hostId, actorDid) {
      return db.transact(async () => {
        const row = await readRotation(hostId);
        if (!row) throw conflict();
        if (row.state !== "open") return currentStatus(hostId);
        const now = await db.databaseTime();
        const grouped = await db.countBy(
          "pds_host_key_rotation_items",
          items.state,
          eq(items.host_id, hostId),
        );
        const hasItems = [...grouped.values()].some((count) => count > 0);
        await db.update(
          "pds_host_key_rotations",
          {
            ...unsealed,
            key_version: row.key_version + 1,
            updated_by_did: actorDid,
            updated_at: now,
            ...(hasItems ? { state: "discarded", completed_at: now } : {}),
          },
          eq(rotations.host_id, hostId),
        );
        if (hasItems)
          await db.update(
            "pds_host_key_rotation_items",
            {
              state: "blocked",
              reason: "rotation-discarded",
              updated_at: now,
            },
            and(eq(items.host_id, hostId), eq(items.state, "pending"))!,
          );
        return currentStatus(hostId);
      });
    },

    async listDue() {
      const now = await db.databaseTime();
      const open = await db.read("pds_host_key_rotations", {
        where: eq(rotations.state, "open"),
        orderBy: [asc(rotations.host_id)],
      });
      const due: { hostId: string; keyVersion: number }[] = [];
      for (const row of open) {
        const [item] = await db.read("pds_host_key_rotation_items", {
          where: and(
            eq(items.host_id, row.host_id),
            eq(items.state, "pending"),
            lte(items.next_attempt_at, now),
          ),
          limit: 1,
        });
        if (item)
          due.push({ hostId: row.host_id, keyVersion: row.key_version });
      }
      return due;
    },

    async dueAccounts(hostId, limit) {
      const now = await db.databaseTime();
      return (
        await db.read("pds_host_key_rotation_items", {
          where: and(
            eq(items.host_id, hostId),
            eq(items.state, "pending"),
            lte(items.next_attempt_at, now),
          ),
          orderBy: [asc(items.next_attempt_at), asc(items.did)],
          limit,
        })
      ).map((item) => item.did);
    },

    async readKey(hostId, keyVersion) {
      const row = await readRotation(hostId);
      if (row?.state !== "open" || row.key_version !== keyVersion)
        return undefined;
      return open(requireKeyring(), row);
    },

    async recordSigned(hostId, did, keyVersion, cid) {
      await db.transact(async () => {
        const row = await readRotation(hostId);
        if (row?.state !== "open" || row.key_version !== keyVersion)
          throw conflict();
        await db.update(
          "pds_host_key_rotation_items",
          { signed_cid: cid, updated_at: await db.databaseTime() },
          and(eq(items.host_id, hostId), eq(items.did, did))!,
        );
      });
    },

    async recordOutcome(hostId, did, keyVersion, outcome) {
      return db.transact(async () => {
        const row = await readRotation(hostId);
        if (row?.state !== "open" || row.key_version !== keyVersion)
          return false;
        const now = await db.databaseTime();
        const changed = await db.update(
          "pds_host_key_rotation_items",
          {
            state: outcome.state,
            reason: outcome.reason,
            last_error: null,
            updated_at: now,
          },
          and(
            eq(items.host_id, hostId),
            eq(items.did, did),
            eq(items.state, "pending"),
          )!,
        );
        if (changed !== 1) return false;
        const grouped = await db.countBy(
          "pds_host_key_rotation_items",
          items.state,
          eq(items.host_id, hostId),
        );
        if ((grouped.get("pending") ?? 0) + (grouped.get("blocked") ?? 0) === 0)
          await db.update(
            "pds_host_key_rotations",
            {
              state: "complete",
              completed_at: now,
              updated_at: now,
              ...unsealed,
            },
            and(eq(rotations.host_id, hostId), eq(rotations.state, "open"))!,
          );
        return true;
      });
    },

    async recordFailure(hostId, did, keyVersion, code) {
      await db.transact(async () => {
        const row = await readRotation(hostId);
        if (row?.state !== "open" || row.key_version !== keyVersion) return;
        const [item] = await db.read("pds_host_key_rotation_items", {
          where: and(
            eq(items.host_id, hostId),
            eq(items.did, did),
            eq(items.state, "pending"),
          ),
          limit: 1,
        });
        if (!item) return;
        const now = await db.databaseTime();
        await db.update(
          "pds_host_key_rotation_items",
          {
            attempts: item.attempts + 1,
            last_error: code,
            next_attempt_at:
              now +
              Math.min(BACKOFF_BASE_MS * 2 ** item.attempts, BACKOFF_CAP_MS),
            updated_at: now,
          },
          and(eq(items.host_id, hostId), eq(items.did, did))!,
        );
      });
    },

    async rewrap() {
      const counts = { rewrapped: 0, alreadyCurrent: 0, conflicts: 0 };
      const keys = requireKeyring();
      const stored = await db.read("pds_host_key_rotations", {
        where: isNotNull(rotations.key_id),
        orderBy: [asc(rotations.host_id)],
      });
      for (const { host_id: hostId } of stored) {
        // The write is conditional on the exact envelope read, so a key entered
        // concurrently is never overwritten with a stale re-wrapped one.
        const outcome = await db.transact(async () => {
          const row = await readRotation(hostId);
          if (!row?.key_id) return "none" as const;
          const plaintext = open(keys, row);
          if (plaintext === undefined) return "none" as const;
          if (row.key_id === keys.activeKeyId)
            return "already-current" as const;
          const next = encryptPdsCredential(
            keys,
            hostId,
            ENVELOPE_PURPOSE,
            row.key_version,
            plaintext,
          );
          const changed = await db.update(
            "pds_host_key_rotations",
            {
              key_id: next.keyId,
              nonce: next.nonce,
              ciphertext: next.ciphertext,
              tag: next.tag,
            },
            and(
              eq(rotations.host_id, hostId),
              eq(rotations.key_id, row.key_id),
              eq(rotations.nonce, row.nonce!),
              eq(rotations.ciphertext, row.ciphertext!),
              eq(rotations.tag, row.tag!),
            )!,
          );
          return changed ? ("rewrapped" as const) : ("conflict" as const);
        });
        if (outcome === "rewrapped") counts.rewrapped++;
        else if (outcome === "already-current") counts.alreadyCurrent++;
        else if (outcome === "conflict") counts.conflicts++;
      }
      return counts;
    },

    async referencedKeyIds() {
      const ids = new Set<string>();
      for (const row of await db.read("pds_host_key_rotations", {
        where: isNotNull(rotations.key_id),
      }))
        if (row.key_id) ids.add(row.key_id);
      return [...ids];
    },
  };
}

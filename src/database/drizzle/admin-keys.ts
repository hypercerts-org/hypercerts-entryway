import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { AdminActor } from "../../accounts/admin-audit.js";
import type { AdminKey, AdminKeyStore } from "../admin-keys.port.js";
import type { AdminScope } from "../admin-store.port.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { equalPdsDigest } from "../pds-registry-crypto.js";
import { readAdminScope } from "./admin-scope.js";

const USE_WINDOW_MS = 5 * 60_000;
const MAX_USABLE_KEYS = 100;
const NO_DIGEST = Buffer.alloc(32);

const toKey = (row: StoredRow<"delegated_admin_keys">): AdminKey => ({
  id: row.id,
  label: row.label,
  hostId: row.host_id,
  groupId: row.group_id,
  createdByDid: row.created_by_did,
  audienceDid: row.audience_did,
  capabilities: JSON.parse(row.capabilities) as string[],
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  lastUsedAt: row.last_used_at,
  revokedAt: row.revoked_at,
  revokedByDid: row.revoked_by_did,
});

/** Revokes the keys that `among` selects. Call it in the transaction of the
 * change that takes the right they act on. */
export async function revokeAdminKeys(
  db: DatabaseExecutor,
  among: SQL,
  actorDid: string | null,
): Promise<void> {
  await db.update(
    "delegated_admin_keys",
    { revoked_at: await db.databaseTime(), revoked_by_did: actorDid },
    and(among, isNull(db.tables.delegated_admin_keys.revoked_at))!,
  );
}

export function createAdminKeyStore(db: DatabaseExecutor): AdminKeyStore {
  const keys = db.tables.delegated_admin_keys;
  const members = db.tables.operator_group_members;
  const grants = db.tables.operator_group_pds_grants;

  const readRow = async (id: string) =>
    (
      await db.read("delegated_admin_keys", {
        where: eq(keys.id, id),
        limit: 1,
      })
    )[0];

  const isUsable = (row: StoredRow<"delegated_admin_keys">, now: number) =>
    row.revoked_at === null && row.expires_at > now;

  /** What the actor administers now, and never more than the role that it was
   * authenticated with. Null without a role. */
  const currentScopeOf = async ({ did, role }: AdminActor) => {
    const scope: AdminScope | null =
      did === null
        ? { role: "fleet-admin", allowedHostIds: "all" }
        : await readAdminScope(db, did);
    if (role !== "fleet-admin" && scope?.role !== "pds-operator")
      throw new Error("PdsNotAdministered");
    return scope;
  };

  /** The group that a key of the actor for the host belongs to: null for a fleet
   * administrator. */
  const groupFor = async (
    actor: AdminActor,
    hostId: string,
  ): Promise<string | null> => {
    const scope = await currentScopeOf(actor);
    if (scope?.role === "fleet-admin") return null;
    const [grant] = await db.read("operator_group_pds_grants", {
      where: and(
        eq(grants.host_id, hostId),
        sql`${grants.group_id} IN (SELECT ${members.group_id} FROM ${members} WHERE ${members.did} = ${actor.did})`,
      ),
      orderBy: [asc(grants.group_id)],
      limit: 1,
    });
    if (!grant) throw new Error("PdsNotAdministered");
    return grant.group_id;
  };

  const recordUse = async (
    { id, lastUsedAt }: Pick<AdminKey, "id" | "lastUsedAt">,
    now: number,
  ) => {
    if (lastUsedAt !== null && lastUsedAt > now - USE_WINDOW_MS) return;
    await db.transact(() =>
      db.update(
        "delegated_admin_keys",
        { last_used_at: now },
        and(
          eq(keys.id, id),
          isNull(keys.revoked_at),
          or(
            isNull(keys.last_used_at),
            lte(keys.last_used_at, now - USE_WINDOW_MS),
          ),
        )!,
      ),
    );
  };

  /** Stores the rows that `credentials` names for the group of the actor, in one
   * transaction with every check of the actor and the host. */
  const createRows = <Credential extends object>(
    {
      label,
      hostId,
      expiresAt,
    }: Pick<AdminKey, "label" | "hostId" | "expiresAt">,
    credentials: (groupId: string | null) => Promise<
      (Credential & {
        id: string;
        capabilities: string[];
        audience_did: string | null;
        secret_hash: string | null;
      })[]
    >,
    actor: AdminActor,
  ) =>
    db.transact(async () => {
      const groupId = await groupFor(actor, hostId);
      const [host] = await db.read("pds_hosts", {
        where: eq(db.tables.pds_hosts.id, hostId),
        limit: 1,
      });
      if (!host) throw new Error("NotFound");
      if (host.association !== "associated" || host.lifecycle === "retired")
        throw new Error("AdminKeyHostUnfit");
      const now = await db.databaseTime();
      const usable = await db.countBy(
        "delegated_admin_keys",
        keys.host_id,
        and(
          eq(keys.host_id, hostId),
          isNull(keys.revoked_at),
          gt(keys.expires_at, now),
        )!,
      );
      const created = await credentials(groupId);
      if ((usable.get(hostId) ?? 0) + created.length > MAX_USABLE_KEYS)
        throw new Error("AdminKeyLimitReached");
      const rows = created.map(
        ({ id, capabilities, audience_did, secret_hash }) => ({
          id,
          label,
          host_id: hostId,
          group_id: groupId,
          created_by_did: actor.did,
          audience_did,
          capabilities: JSON.stringify(capabilities),
          secret_hash,
          created_at: now,
          expires_at: expiresAt,
          last_used_at: null,
          revoked_at: null,
          revoked_by_did: null,
        }),
      );
      await db.insert("delegated_admin_keys", rows);
      return rows.map((row, index) => ({
        key: toKey(row),
        credential: created[index]!,
      }));
    });

  return {
    async create({ id, capabilities, secretDigest, ...input }, actor) {
      const secret_hash = secretDigest.toString("base64");
      const [created] = await createRows(
        input,
        async () => [{ id, capabilities, audience_did: null, secret_hash }],
        actor,
      );
      return created!.key;
    },

    async createGrant({ audienceDid, ...input }, sign, actor) {
      const created = await createRows(
        input,
        async (groupId) =>
          (await sign(groupId)).map((root) => ({
            root,
            id: root.cid,
            capabilities: [root.command],
            audience_did: audienceDid,
            secret_hash: null,
          })),
        actor,
      );
      return created.map(({ key, credential: { root } }) => ({ key, root }));
    },

    listForHost: async (hostId) =>
      (
        await db.read("delegated_admin_keys", {
          where: eq(keys.host_id, hostId),
          orderBy: [desc(keys.created_at), asc(keys.id)],
        })
      ).map(toKey),

    async authenticate(id, digest) {
      const row = await readRow(id);
      const stored = row?.secret_hash
        ? Buffer.from(row.secret_hash, "base64")
        : NO_DIGEST;
      if (!equalPdsDigest(stored, digest) || !row?.secret_hash) return null;
      const now = await db.databaseTime();
      if (!isUsable(row, now)) return null;
      const key = toKey(row);
      await recordUse(key, now);
      return key;
    },

    async readGrant(rootCid) {
      const row = await readRow(rootCid);
      if (!row?.audience_did || row.secret_hash !== null) return null;
      return isUsable(row, await db.databaseTime()) ? toKey(row) : null;
    },

    recordUse: async (key) => recordUse(key, await db.databaseTime()),

    async assertUsable(id) {
      const row = await readRow(id);
      if (!row || !isUsable(row, await db.databaseTime()))
        throw new Error("AdminKeyUnusable");
    },

    revoke: (id, actor) =>
      db.transact(async () => {
        const row = await readRow(id);
        const scope = await currentScopeOf(actor);
        // The same refusal for a key that does not exist.
        if (
          scope?.role !== "fleet-admin" &&
          !(row && scope?.allowedHostIds.has(row.host_id))
        )
          throw new Error("PdsNotAdministered");
        if (!row) throw new Error("AdminKeyNotFound");
        await revokeAdminKeys(db, eq(keys.id, id), actor.did);
        return toKey((await readRow(id))!);
      }),
  };
}

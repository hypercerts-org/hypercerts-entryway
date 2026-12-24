import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type {
  OperatorGroup,
  OperatorGroupDetail,
  OperatorGroupStore,
} from "../operator-groups.port.js";
import { revokeAdminKeys } from "./admin-keys.js";
import { endRolelessSessions, operatorHostIds } from "./admin-scope.js";

/** The kind of constraint a statement violated. Drizzle wraps the driver's
 * error, so the code can be on a cause. */
function violatedConstraint(error: unknown): "unique" | "foreignKey" | null {
  for (let current = error; current instanceof Error; current = current.cause) {
    switch ((current as { code?: unknown }).code) {
      case "SQLITE_CONSTRAINT_UNIQUE":
      case "SQLITE_CONSTRAINT_PRIMARYKEY":
      case "23505":
        return "unique";
      case "SQLITE_CONSTRAINT_FOREIGNKEY":
      case "23503":
        return "foreignKey";
    }
  }
  return null;
}

/** Runs a write whose constraint violations are refusals with these codes. */
async function refusing<T>(
  codes: { unique?: string; foreignKey?: string },
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    const violated = violatedConstraint(error);
    const code = violated && codes[violated];
    if (code) throw new Error(code, { cause: error });
    throw error;
  }
}

const toGroup = (row: StoredRow<"operator_groups">): OperatorGroup => ({
  id: row.id,
  name: row.name,
  description: row.description,
  createdByDid: row.created_by_did,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export function createOperatorGroupStore(
  db: DatabaseExecutor,
): OperatorGroupStore {
  const groups = db.tables.operator_groups;
  const members = db.tables.operator_group_members;
  const grants = db.tables.operator_group_pds_grants;
  const sessions = db.tables.admin_sessions;
  const keys = db.tables.delegated_admin_keys;

  const readRow = async (id: string) =>
    (
      await db.read("operator_groups", { where: eq(groups.id, id), limit: 1 })
    )[0];

  const requireGroup = async (id: string) => {
    const row = await readRow(id);
    if (!row) throw new Error("OperatorGroupNotFound");
    return row;
  };

  const readDetail = async (
    row: StoredRow<"operator_groups">,
  ): Promise<OperatorGroupDetail> => ({
    ...toGroup(row),
    members: (
      await db.read("operator_group_members", {
        where: eq(members.group_id, row.id),
        orderBy: [asc(members.created_at), asc(members.did)],
      })
    ).map((member) => ({
      did: member.did,
      addedByDid: member.added_by_did,
      createdAt: member.created_at,
    })),
    hosts: (
      await db.read("operator_group_pds_grants", {
        where: eq(grants.group_id, row.id),
        orderBy: [asc(grants.created_at), asc(grants.host_id)],
      })
    ).map((grant) => ({
      hostId: grant.host_id,
      grantedByDid: grant.granted_by_did,
      createdAt: grant.created_at,
    })),
  });

  return {
    list: () =>
      db.snapshot(async () => {
        const rows = await db.read("operator_groups", {
          orderBy: [asc(sql`lower(${groups.name})`), asc(groups.id)],
        });
        const memberCounts = await db.countBy(
          "operator_group_members",
          members.group_id,
        );
        const hostCounts = await db.countBy(
          "operator_group_pds_grants",
          grants.group_id,
        );
        return rows.map((row) => ({
          ...toGroup(row),
          members: memberCounts.get(row.id) ?? 0,
          hosts: hostCounts.get(row.id) ?? 0,
        }));
      }),

    read: (id) =>
      db.snapshot(async () => {
        const row = await readRow(id);
        return row ? readDetail(row) : null;
      }),

    create: ({ name, description }, actorDid) =>
      refusing({ unique: "OperatorGroupNameTaken" }, () =>
        db.transact(async () => {
          const now = await db.databaseTime();
          const row = {
            id: randomUUID(),
            name,
            description,
            created_by_did: actorDid,
            created_at: now,
            updated_at: now,
          };
          await db.insert("operator_groups", row);
          return { ...toGroup(row), members: [], hosts: [] };
        }),
      ),

    update: (id, { name, description }) =>
      refusing({ unique: "OperatorGroupNameTaken" }, () =>
        db.transact(async () => {
          await db.update(
            "operator_groups",
            { name, description, updated_at: await db.databaseTime() },
            eq(groups.id, id),
          );
          return readDetail(await requireGroup(id));
        }),
      ),

    remove: (id, actorDid) =>
      db.transact(async () => {
        if (!(await db.remove("operator_groups", eq(groups.id, id))))
          throw new Error("OperatorGroupNotFound");
        await revokeAdminKeys(db, eq(keys.group_id, id), actorDid);
      }),

    addMember: (id, did, actorDid) =>
      refusing(
        {
          unique: "OperatorGroupMemberExists",
          foreignKey: "OperatorGroupNotFound",
        },
        () =>
          db.transact(async () => {
            await endRolelessSessions(db, eq(sessions.did, did));
            await db.insert("operator_group_members", {
              group_id: id,
              did,
              added_by_did: actorDid,
              created_at: await db.databaseTime(),
            });
          }),
      ),

    removeMember: (id, did, actorDid) =>
      db.transact(async () => {
        const removed = await db.remove(
          "operator_group_members",
          and(eq(members.group_id, id), eq(members.did, did))!,
        );
        if (!removed) {
          await requireGroup(id);
          throw new Error("OperatorGroupMemberNotFound");
        }
        await revokeAdminKeys(
          db,
          and(eq(keys.group_id, id), eq(keys.created_by_did, did))!,
          actorDid,
        );
      }),

    grantHost: (id, hostId, actorDid) =>
      refusing({ unique: "OperatorGroupGrantExists" }, () =>
        db.transact(async () => {
          // SQLite does not say which of the two foreign keys a row violates.
          await requireGroup(id);
          const [host] = await db.read("pds_hosts", {
            where: eq(db.tables.pds_hosts.id, hostId),
            limit: 1,
          });
          if (!host) throw new Error("NotFound");
          await endRolelessSessions(
            db,
            sql`${sessions.did} IN (SELECT ${members.did} FROM ${members} WHERE ${members.group_id} = ${id})`,
          );
          await db.insert("operator_group_pds_grants", {
            group_id: id,
            host_id: hostId,
            granted_by_did: actorDid,
            created_at: await db.databaseTime(),
          });
        }),
      ),

    revokeHost: (id, hostId, actorDid) =>
      db.transact(async () => {
        const removed = await db.remove(
          "operator_group_pds_grants",
          and(eq(grants.group_id, id), eq(grants.host_id, hostId))!,
        );
        if (!removed) {
          await requireGroup(id);
          throw new Error("OperatorGroupGrantNotFound");
        }
        await revokeAdminKeys(
          db,
          and(eq(keys.group_id, id), eq(keys.host_id, hostId))!,
          actorDid,
        );
      }),

    resolveOperatorHostIds: (did) => operatorHostIds(db, did),
  };
}

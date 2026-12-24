import { and, eq, sql, type SQL } from "drizzle-orm";
import { isValidDid } from "@atproto/syntax";
import type { AdminRole } from "../../accounts/admin-audit.js";
import type { AdminScope } from "../admin-store.port.js";
import type { DatabaseExecutor } from "../executor.js";

/** The distinct hosts granted to the DID through any group. One statement, so a
 * caller without a transaction also sees one state. */
export async function operatorHostIds(
  db: DatabaseExecutor,
  did: string,
): Promise<string[]> {
  const members = db.tables.operator_group_members;
  const grants = db.tables.operator_group_pds_grants;
  const granted = await db.countBy(
    "operator_group_pds_grants",
    grants.host_id,
    sql`${grants.group_id} IN (SELECT ${members.group_id} FROM ${members} WHERE ${members.did} = ${did})`,
  );
  return [...granted.keys()] as string[];
}

export async function readAdminScope(
  db: DatabaseExecutor,
  did: string,
): Promise<AdminScope | null> {
  if (typeof did !== "string" || !isValidDid(did)) return null;
  const [admin] = await db.read("admins", {
    where: eq(db.tables.admins.did, did),
    limit: 1,
  });
  if (admin) return { role: "fleet-admin", allowedHostIds: "all" };
  const hostIds = await operatorHostIds(db, did);
  return hostIds.length
    ? { role: "pds-operator", allowedHostIds: new Set(hostIds) }
    : null;
}

/** The role that the DID has or is about to get. A member of a group without a
 * PDS counts as an operator, because the grant of one gives the role at once. */
export async function readConsoleRole(
  db: DatabaseExecutor,
  did: string,
): Promise<AdminRole | null> {
  const scope = await readAdminScope(db, did);
  if (scope) return scope.role;
  const [member] = await db.read("operator_group_members", {
    where: eq(db.tables.operator_group_members.did, did),
    limit: 1,
  });
  return member ? "pds-operator" : null;
}

/** Deletes the sessions, of those `among` selects, whose DID has no role. Call
 * it before a change that can give such a DID a role, in its transaction: a
 * session that no request has used since the role was lost is still stored, and
 * the new role would open it again. */
export async function endRolelessSessions(
  db: DatabaseExecutor,
  among: SQL,
): Promise<void> {
  const { did } = db.tables.admin_sessions;
  const { admins } = db.tables;
  const members = db.tables.operator_group_members;
  const grants = db.tables.operator_group_pds_grants;
  await db.remove(
    "admin_sessions",
    and(
      among,
      sql`${did} NOT IN (SELECT ${admins.did} FROM ${admins})`,
      sql`${did} NOT IN (SELECT ${members.did} FROM ${members}
        INNER JOIN ${grants} ON ${grants.group_id} = ${members.group_id})`,
    )!,
  );
}

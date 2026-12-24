import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  ACCOUNT_ATTENTION,
  type AccountAttention,
  type AccountDirectory,
  type AccountDirectoryItem,
  type AccountSearch,
} from "../account-directory.port.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";

const SHARED_EMAIL_LIMIT = 50;

// An operation on an account is admitted under its DID, or under this prefix
// and its DID while the account is an incoming arrival.
const ARRIVAL_PREFIX = "arrival:";
const admissionResources = (did: string) => [did, `${ARRIVAL_PREFIX}${did}`];

/** The only payload fields that leave this adapter. */
function payloadFields(row: StoredRow<"accounts">) {
  const payload = JSON.parse(row.data) as Record<string, unknown>;
  return {
    emailConfirmed: payload.emailVerified !== false,
    deleteAfter:
      typeof payload.deleteAfter === "string" ? payload.deleteAfter : null,
  };
}

export function createAccountDirectory(db: DatabaseExecutor): AccountDirectory {
  const {
    accounts,
    account_bindings: bindings,
    account_departure_holds: holds,
    active_did_transfers: transfers,
    backup_emails: backups,
    operation_admissions: admissions,
    session,
  } = db.tables;

  // Written as the expression indexes define them, so both planners match.
  const emailKey = sql`lower(${accounts.email})`;
  const handleKey = sql`lower(${accounts.handle})`;

  // The DID an admission is for: the inverse of `admissionResources`. Computed on
  // the admission, so `did IN (…)` stays one pass over that small table.
  const arrivalPattern = `${ARRIVAL_PREFIX}%`;
  const admittedDid = sql`CASE WHEN ${admissions.resource} LIKE ${arrivalPattern}
    THEN substr(${admissions.resource}, ${sql.raw(String(ARRIVAL_PREFIX.length + 1))})
    ELSE ${admissions.resource} END`;

  // Exact and case-sensitive in both dialects, with no wildcard: SQLite's LIKE
  // ignores ASCII case, and an address may hold `%` and `_`. Both dialects count
  // characters, not UTF-16 units.
  const startsWith = (value: SQL, prefix: string): SQL =>
    sql`substr(${value}, 1, ${sql.raw(String([...prefix].length))}) = ${prefix}`;
  const handleStartsWith = (prefix: string): SQL => {
    const pattern = `${prefix}%`;
    return sql`${handleKey} LIKE ${pattern}`;
  };

  const matches = (search: AccountSearch): SQL => {
    switch (search.by) {
      case "did":
        return eq(accounts.did, search.did);
      case "dids":
        return inArray(accounts.did, [...search.dids]);
      case "didPrefix":
        return startsWith(sql`${accounts.did}`, search.prefix);
      case "email":
        return eq(emailKey, search.email);
      case "emailPrefix":
        return startsWith(emailKey, search.prefix);
      case "handle":
        return handleStartsWith(search.prefix);
      case "handleOrEmail":
        return or(
          handleStartsWith(search.prefix),
          startsWith(emailKey, search.prefix),
        )!;
    }
  };

  // An account whose payload lacks the field counts as confirmed, as in
  // `payloadFields`.
  const emailIsConfirmed = (confirmed: boolean): SQL => {
    if (db.backend === "sqlite") {
      const verified = sql`json_extract(${accounts.data}, '$.emailVerified')`;
      return confirmed ? sql`${verified} IS NOT 0` : sql`${verified} = 0`;
    }
    const verified = sql`(${accounts.data}::jsonb ->> 'emailVerified')`;
    return confirmed
      ? sql`${verified} IS DISTINCT FROM 'false'`
      : sql`${verified} = 'false'`;
  };

  const transferOf = (kind: "managed" | "incoming") =>
    sql`${accounts.did} IN (SELECT ${transfers.did} FROM ${transfers}
      WHERE ${transfers.transfer_kind} = ${kind})`;

  const needs = (attention: AccountAttention): SQL => {
    switch (attention) {
      case "takenDown":
        return isNotNull(accounts.takedown_ref);
      case "takedownPending":
        return eq(accounts.takedown_sync_pending, true);
      case "departureHold":
        return sql`EXISTS (SELECT 1 FROM ${holds}
          WHERE ${holds.did} = ${accounts.did}
          AND ${holds.hosting_generation} = ${accounts.hosting_generation})`;
      case "transfer":
        return transferOf("managed");
      case "arrival":
        return transferOf("incoming");
      case "operation":
        return sql`${accounts.did} IN (SELECT ${admittedDid} FROM ${admissions})`;
    }
  };

  /** The states that hold for each of `rows`, in the declared order. */
  const attentionOf = async (rows: StoredRow<"accounts">[]) => {
    const dids = rows.map((row) => row.did);
    const kinds = new Map(
      (
        await db.read("active_did_transfers", {
          where: inArray(transfers.did, dids),
        })
      ).map((row) => [row.did, row.transfer_kind]),
    );
    const held = new Set(
      (
        await db.read("account_departure_holds", {
          where: inArray(holds.did, dids),
        })
      ).map((row) => `${row.hosting_generation} ${row.did}`),
    );
    const admitted = new Set(
      (
        await db.read("operation_admissions", {
          where: inArray(admissions.resource, dids.flatMap(admissionResources)),
        })
      ).map((row) => row.resource),
    );
    return (row: StoredRow<"accounts">): AccountAttention[] => {
      const holdsFor: Record<AccountAttention, boolean> = {
        takenDown: row.takedown_ref !== null,
        takedownPending: row.takedown_sync_pending,
        departureHold: held.has(`${row.hosting_generation} ${row.did}`),
        transfer: kinds.get(row.did) === "managed",
        arrival: kinds.get(row.did) === "incoming",
        operation: admissionResources(row.did).some((resource) =>
          admitted.has(resource),
        ),
      };
      return ACCOUNT_ATTENTION.filter((state) => holdsFor[state]);
    };
  };

  // Written out for an empty list, which must match nothing.
  const onHosts = (hostIds: readonly string[] | undefined): SQL | undefined => {
    if (hostIds === undefined) return undefined;
    return hostIds.length ? inArray(accounts.pds_id, [...hostIds]) : sql`1 = 0`;
  };

  return {
    list: ({
      limit,
      before,
      beforeDid,
      hostId,
      hostIds,
      status,
      attention,
      emailConfirmed,
      search,
    }) =>
      db.snapshot(async () => {
        if (hostIds?.length === 0) return { accounts: [], next: null };
        let position = before;
        if (beforeDid !== undefined) {
          const [last] = await db.read("accounts", {
            where: and(eq(accounts.did, beforeDid), onHosts(hostIds)),
            limit: 1,
          });
          if (!last) throw new Error("AccountCursorNotFound");
          position = last.sequence;
        }
        const rows = await db.read("accounts", {
          where: and(
            position === undefined
              ? undefined
              : lt(accounts.sequence, position),
            onHosts(hostIds),
            hostId === undefined ? undefined : eq(accounts.pds_id, hostId),
            status === undefined ? undefined : eq(accounts.status, status),
            attention === undefined ? undefined : needs(attention),
            emailConfirmed === undefined
              ? undefined
              : emailIsConfirmed(emailConfirmed),
            search === undefined ? undefined : matches(search),
          ),
          orderBy: [desc(accounts.sequence)],
          limit: limit + 1,
        });
        const shown = rows.slice(0, limit);
        const last = shown.at(-1);
        if (!last) return { accounts: [], next: null };
        const attentionFor = await attentionOf(shown);
        return {
          accounts: shown.map((row): AccountDirectoryItem => ({
            did: row.did,
            handle: row.handle,
            email: row.email,
            emailConfirmed: payloadFields(row).emailConfirmed,
            hostId: row.pds_id,
            status: row.status,
            attention: attentionFor(row),
          })),
          next: rows.length > limit ? last.sequence : null,
        };
      }),

    read: (did, { hostIds } = {}) =>
      db.snapshot(async () => {
        const [row] = await db.read("accounts", {
          where: and(eq(accounts.did, did), onHosts(hostIds)),
          limit: 1,
        });
        if (!row) return null;
        const [binding] = await db.read("account_bindings", {
          where: eq(bindings.did, did),
          limit: 1,
        });
        const siblings = await db.read("accounts", {
          where: and(
            sql`${emailKey} = lower(${row.email})`,
            ne(accounts.did, did),
            onHosts(hostIds),
          ),
          orderBy: [asc(accounts.sequence)],
          limit: SHARED_EMAIL_LIMIT + 1,
        });
        const backupRows = await db.read("backup_emails", {
          where: eq(backups.did, did),
          orderBy: [asc(backups.email)],
        });
        const [transfer] = await db.read("active_did_transfers", {
          where: eq(transfers.did, did),
          limit: 1,
        });
        const [hold] = await db.read("account_departure_holds", {
          where: and(
            eq(holds.did, did),
            eq(holds.hosting_generation, row.hosting_generation),
          ),
          limit: 1,
        });
        const [admission] = await db.read("operation_admissions", {
          where: inArray(admissions.resource, admissionResources(did)),
          limit: 1,
        });
        // Counted in the database so that no session token is loaded.
        const sessions = binding
          ? await db.countBy(
              "session",
              session.userId,
              and(
                eq(session.userId, binding.user_id),
                gt(session.expiresAt, new Date()),
              ),
            )
          : null;
        const { emailConfirmed, deleteAfter } = payloadFields(row);
        return {
          did: row.did,
          handle: row.handle,
          email: row.email,
          emailConfirmed,
          signInBound: binding !== undefined,
          hostId: row.pds_id,
          status: row.status,
          takedown: {
            applied: row.takedown_ref !== null,
            ref: row.takedown_ref,
            confirmed: !row.takedown_sync_pending,
          },
          deleteAfter,
          backupEmails: backupRows.map((backup) => backup.email),
          sharedEmailAccounts: siblings
            .slice(0, SHARED_EMAIL_LIMIT)
            .map((sibling) => ({
              did: sibling.did,
              handle: sibling.handle,
              hostId: sibling.pds_id,
              status: sibling.status,
            })),
          sharedEmailMore: siblings.length > SHARED_EMAIL_LIMIT,
          transfer: transfer
            ? {
                kind:
                  transfer.transfer_kind === "incoming"
                    ? "incoming"
                    : "managed",
              }
            : null,
          departureHold: hold
            ? {
                sourceHostId: hold.source_host_id,
                reason: hold.reason,
                createdAt: hold.created_at_ms,
              }
            : null,
          operationPending: admission !== undefined,
          browserSessions:
            binding && sessions ? (sessions.get(binding.user_id) ?? 0) : 0,
        };
      }),
  };
}

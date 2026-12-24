import { randomBytes } from "node:crypto";
import { and, asc, eq, isNull, lte } from "drizzle-orm";
import { isValidDid } from "@atproto/syntax";
import type { DatabaseExecutor } from "../executor.js";
import type {
  AdminOAuthKvStore,
  AdminRecord,
  AdminScope,
  AdminSession,
  AdminStore,
} from "../admin-store.port.js";
import { revokeAdminKeys } from "./admin-keys.js";
import { readAdminScope, readConsoleRole } from "./admin-scope.js";
import { holdsAccount, mustSignInHere } from "./admin-sign-in.js";

const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60_000;
const DEFAULT_OAUTH_STATE_TTL_MS = 15 * 60_000;
const DEFAULT_OAUTH_SESSION_TTL_MS = 24 * 60 * 60_000;

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function assertDid(did: unknown): string {
  if (typeof did !== "string" || !isValidDid(did))
    throw new Error("InvalidAdminDid");
  return did;
}

export function createAdminStore(db: DatabaseExecutor): AdminStore {
  const adminsTable = db.tables.admins;
  const seedTable = db.tables.admin_seed_state;
  const sessionsTable = db.tables.admin_sessions;
  const oauthTable = db.tables.admin_oauth_store;
  const keysTable = db.tables.delegated_admin_keys;

  const toAdminRecord = (row: {
    did: string;
    added_by_did: string | null;
    created_at: number;
  }): AdminRecord => ({
    did: row.did,
    addedByDid: row.added_by_did,
    createdAt: row.created_at,
  });

  const toAdminSession = (
    row: {
      id: string;
      did: string;
      handle: string | null;
      csrf: string;
      created_at: number;
      expires_at: number;
    },
    scope: AdminScope,
  ): AdminSession => ({
    id: row.id,
    did: row.did,
    handle: row.handle,
    csrf: row.csrf,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    scope,
  });

  /** Inserts the administrator. No earlier session of the DID gets the role:
   * neither one that outlived a removal nor one of an operator. */
  const promote = async (row: {
    did: string;
    added_by_did: string | null;
    created_at: number;
  }) => {
    await db.remove("admin_sessions", eq(sessionsTable.did, row.did));
    await db.insert("admins", row);
  };

  function makeOAuthStore<T>(
    kind: "state" | "session",
    ttlMs: number,
  ): AdminOAuthKvStore<T> {
    return {
      async get(key: string): Promise<T | undefined> {
        return db.transact(async () => {
          const now = await db.databaseTime();
          const [row] = await db.read("admin_oauth_store", {
            where: and(eq(oauthTable.kind, kind), eq(oauthTable.key, key)),
          });
          if (!row) return undefined;
          if (row.expires_at <= now) {
            await db.remove(
              "admin_oauth_store",
              and(eq(oauthTable.kind, kind), eq(oauthTable.key, key))!,
            );
            return undefined;
          }
          return JSON.parse(row.value) as T;
        });
      },
      async set(key: string, value: T): Promise<void> {
        const serialized = JSON.stringify(value);
        await db.transact(async () => {
          const now = await db.databaseTime();
          await db.remove(
            "admin_oauth_store",
            and(eq(oauthTable.kind, kind), lte(oauthTable.expires_at, now))!,
          );
          await db.remove(
            "admin_oauth_store",
            and(eq(oauthTable.kind, kind), eq(oauthTable.key, key))!,
          );
          await db.insert("admin_oauth_store", {
            kind,
            key,
            value: serialized,
            expires_at: now + ttlMs,
          });
        });
      },
      async del(key: string): Promise<void> {
        await db.transact(async () => {
          await db.remove(
            "admin_oauth_store",
            and(eq(oauthTable.kind, kind), eq(oauthTable.key, key))!,
          );
        });
      },
    };
  }

  return {
    async seedInitialAdmin(did: string): Promise<{ seeded: boolean }> {
      const normalized = assertDid(did);
      return db.transact(async () => {
        const [seeded] = await db.read("admin_seed_state", {
          where: eq(seedTable.id, 1),
        });
        if (seeded) return { seeded: false };
        const existing = await db.read("admins");
        const now = await db.databaseTime();
        let didSeed = false;
        if (existing.length === 0) {
          await promote({
            did: normalized,
            added_by_did: null,
            created_at: now,
          });
          didSeed = true;
        }
        await db.insert("admin_seed_state", {
          id: 1,
          seed_did: normalized,
          seeded_at: now,
        });
        return { seeded: didSeed };
      });
    },

    async listAdmins(): Promise<AdminRecord[]> {
      const rows = await db.read("admins", {
        orderBy: [asc(adminsTable.created_at), asc(adminsTable.did)],
      });
      return rows.map(toAdminRecord);
    },

    scopeOf: (did) => readAdminScope(db, did),

    consoleRoleOf: (did) => readConsoleRole(db, did),

    async addAdmin(
      did: string,
      addedByDid: string | null,
    ): Promise<AdminRecord> {
      const normalized = assertDid(did);
      const actor = addedByDid === null ? null : assertDid(addedByDid);
      return db.transact(async () => {
        const [existing] = await db.read("admins", {
          where: eq(adminsTable.did, normalized),
        });
        if (existing) throw new Error("AdminAlreadyExists");
        const now = await db.databaseTime();
        const row = {
          did: normalized,
          added_by_did: actor,
          created_at: now,
        };
        await promote(row);
        return toAdminRecord(row);
      });
    },

    async removeAdmin(
      did: string,
      actorDid: string | null,
    ): Promise<{ removed: boolean; remaining: number }> {
      const normalized = assertDid(did);
      return db.transact(async () => {
        const rows = await db.read("admins");
        if (!rows.some((row) => row.did === normalized))
          throw new Error("AdminNotFound");
        if (rows.length <= 1) throw new Error("LastAdminCannotBeRemoved");
        await db.remove("admins", eq(adminsTable.did, normalized));
        await revokeAdminKeys(
          db,
          and(
            isNull(keysTable.group_id),
            eq(keysTable.created_by_did, normalized),
          )!,
          actorDid,
        );
        return { removed: true, remaining: rows.length - 1 };
      });
    },

    holdsAccount: (did: string) => holdsAccount(db, did),

    async createSession(input: {
      did: string;
      handle?: string | null;
      ttlMs?: number;
      byEntryway: boolean;
      pdsUrl: string;
    }): Promise<AdminSession> {
      const normalized = assertDid(input.did);
      const ttlMs = input.ttlMs ?? DEFAULT_SESSION_TTL_MS;
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000)
        throw new Error("InvalidAdminSessionTtl");
      return db.transact(async () => {
        const scope = await readAdminScope(db, normalized);
        if (!scope) throw new Error("AdminNotAuthorized");
        if (
          !input.byEntryway &&
          (await mustSignInHere(db, normalized, input.pdsUrl))
        )
          throw new Error("AdminSignInElsewhere");
        const now = await db.databaseTime();
        await db.remove("admin_sessions", lte(sessionsTable.expires_at, now));
        const row = {
          id: randomToken(),
          did: normalized,
          handle:
            typeof input.handle === "string" && input.handle.trim()
              ? input.handle.trim()
              : null,
          csrf: randomToken(),
          created_at: now,
          expires_at: now + ttlMs,
        };
        await db.insert("admin_sessions", row);
        return toAdminSession(row, scope);
      });
    },

    async readSession(
      sessionId: string,
    ): Promise<AdminSession | "no-role" | null> {
      if (
        typeof sessionId !== "string" ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(sessionId)
      )
        return null;
      return db.transact(async () => {
        const [row] = await db.read("admin_sessions", {
          where: eq(sessionsTable.id, sessionId),
        });
        if (!row) return null;
        const now = await db.databaseTime();
        if (row.expires_at <= now) {
          await db.remove("admin_sessions", eq(sessionsTable.id, sessionId));
          return null;
        }
        const scope = await readAdminScope(db, row.did);
        if (!scope) {
          await db.remove("admin_sessions", eq(sessionsTable.id, sessionId));
          return "no-role";
        }
        return toAdminSession(row, scope);
      });
    },

    async deleteSession(sessionId: string): Promise<void> {
      if (typeof sessionId !== "string" || !sessionId) return;
      await db.transact(async () => {
        await db.remove("admin_sessions", eq(sessionsTable.id, sessionId));
      });
    },

    oauthStateStore<T = unknown>(ttlMs = DEFAULT_OAUTH_STATE_TTL_MS) {
      return makeOAuthStore<T>("state", ttlMs);
    },

    oauthSessionStore<T = unknown>(ttlMs = DEFAULT_OAUTH_SESSION_TTL_MS) {
      return makeOAuthStore<T>("session", ttlMs);
    },
  };
}

import type { AdminRole } from "../accounts/admin-audit.js";

export interface AdminRecord {
  did: string;
  addedByDid: string | null;
  createdAt: number;
}

/** What a signed-in DID may reach. A PDS operator reaches only the hosts
 * granted to its groups, and has at least one. */
export type AdminScope =
  | { role: "fleet-admin"; allowedHostIds: "all" }
  | { role: "pds-operator"; allowedHostIds: ReadonlySet<string> };

export interface AdminSession {
  id: string;
  did: string;
  handle: string | null;
  csrf: string;
  createdAt: number;
  expiresAt: number;
  /** Resolved when the session was read; never stored with it. */
  scope: AdminScope;
}

export interface AdminOAuthKvStore<T = unknown> {
  get(key: string): Promise<T | undefined>;
  set(key: string, value: T): Promise<void>;
  del(key: string): Promise<void>;
}

export interface AdminStore {
  seedInitialAdmin(did: string): Promise<{ seeded: boolean }>;
  listAdmins(): Promise<AdminRecord[]>;
  /** The DID's current role, or null without one. An administrator who is also
   * in an operator group is an administrator. Joins the caller's transaction. */
  scopeOf(did: string): Promise<AdminScope | null>;
  /** The role that protects the DID's account from operators, or null. Unlike
   * `scopeOf` it also counts a member of a group without a PDS, who may not sign
   * in yet. It decides nothing else. Joins the caller's transaction. */
  consoleRoleOf(did: string): Promise<AdminRole | null>;
  /** Ends every session of the DID, so the role needs a new sign-in. */
  addAdmin(did: string, addedByDid: string | null): Promise<AdminRecord>;
  /** Keeps the DID's sessions: the next read of one finds the role that is
   * left, or ends it. Revokes the admin keys that the DID made as an
   * administrator. */
  removeAdmin(
    did: string,
    actorDid: string | null,
  ): Promise<{ removed: boolean; remaining: number }>;
  /** Whether Entryway holds the account of the DID, so that only Entryway may
   * sign it in. An arrival and an account that left do not count: only their DID
   * documents tell. */
  holdsAccount(did: string): Promise<boolean>;
  /** Refuses a DID without a role with `AdminNotAuthorized`, and with
   * `AdminSignInElsewhere` one that belongs to a PDS of this Entryway when
   * another server authenticated it. Both are read in the transaction that
   * stores the session. */
  createSession(input: {
    did: string;
    handle?: string | null;
    ttlMs?: number;
    /** Whether Entryway's own authorization server authenticated the DID. */
    byEntryway: boolean;
    /** The PDS that the DID document named at that time. */
    pdsUrl: string;
  }): Promise<AdminSession>;
  /** Resolves the scope anew. A session whose DID has no role left is deleted
   * by the read that finds it, which answers `no-role`. */
  readSession(sessionId: string): Promise<AdminSession | "no-role" | null>;
  deleteSession(sessionId: string): Promise<void>;
  oauthStateStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
  oauthSessionStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
}

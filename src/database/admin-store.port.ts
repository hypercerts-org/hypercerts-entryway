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
  /** Ends every session of the DID, so the role needs a new sign-in. */
  addAdmin(did: string, addedByDid: string | null): Promise<AdminRecord>;
  /** Keeps the DID's sessions: the next read of one finds the role that is
   * left, or ends it. Revokes the admin keys that the DID made as an
   * administrator. */
  removeAdmin(
    did: string,
    actorDid: string | null,
  ): Promise<{ removed: boolean; remaining: number }>;
  /** Refuses a DID without a role with `AdminNotAuthorized`. */
  createSession(input: {
    did: string;
    handle?: string | null;
    ttlMs?: number;
  }): Promise<AdminSession>;
  /** Resolves the scope anew. A session whose DID has no role left is deleted
   * by the read that finds it, which answers `no-role`. */
  readSession(sessionId: string): Promise<AdminSession | "no-role" | null>;
  deleteSession(sessionId: string): Promise<void>;
  oauthStateStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
  oauthSessionStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
}

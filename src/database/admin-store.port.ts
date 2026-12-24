export interface AdminRecord {
  did: string;
  addedByDid: string | null;
  createdAt: number;
}

export interface AdminSession {
  id: string;
  did: string;
  handle: string | null;
  csrf: string;
  createdAt: number;
  expiresAt: number;
}

export interface AdminOAuthKvStore<T = unknown> {
  get(key: string): Promise<T | undefined>;
  set(key: string, value: T): Promise<void>;
  del(key: string): Promise<void>;
}

export interface AdminStore {
  seedInitialAdmin(did: string): Promise<{ seeded: boolean }>;
  listAdmins(): Promise<AdminRecord[]>;
  isAdmin(did: string): Promise<boolean>;
  addAdmin(did: string, addedByDid: string | null): Promise<AdminRecord>;
  removeAdmin(did: string): Promise<{ removed: boolean; remaining: number }>;
  /** Whether Entryway holds the account of the DID, so that only Entryway may
   * sign it in. An arrival and an account that left do not count: only their DID
   * documents tell. */
  holdsAccount(did: string): Promise<boolean>;
  /** Refuses a DID that is no administrator with `AdminNotAuthorized`, and with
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
  readSession(sessionId: string): Promise<AdminSession | null>;
  deleteSession(sessionId: string): Promise<void>;
  oauthStateStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
  oauthSessionStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
}

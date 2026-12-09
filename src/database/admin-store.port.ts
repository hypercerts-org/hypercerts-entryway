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
  createSession(input: {
    did: string;
    handle?: string | null;
    ttlMs?: number;
  }): Promise<AdminSession>;
  readSession(sessionId: string): Promise<AdminSession | null>;
  deleteSession(sessionId: string): Promise<void>;
  oauthStateStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
  oauthSessionStore<T = unknown>(ttlMs?: number): AdminOAuthKvStore<T>;
}

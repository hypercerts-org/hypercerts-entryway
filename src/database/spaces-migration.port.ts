export type SpacesKemMigrationState =
  "pending" | "published" | "unpublishable" | "parked";

export interface SpacesKemMigrationRow {
  did: string;
  pdsId: string;
  state: SpacesKemMigrationState;
  priority: 0 | 1;
  attempts: number;
  nextAttemptAt: number | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  lastError: string | null;
  unpublishableReason: string | null;
  updatedAt: number;
}

export interface SpacesKemMigrationLease {
  did: string;
  pdsId: string;
  priority: 0 | 1;
  attempts: number;
  leaseOwner: string;
  leaseExpiresAt: number;
}

export interface SpacesKemGlobalState {
  publishStartAt: number | null;
  nextPublishAt: number | null;
  backoffUntil: number | null;
  backoffMs: number;
  updatedAt: number;
}

export interface SpacesMigrationStore {
  ensureGlobalState(jitterDelayMs: number): Promise<SpacesKemGlobalState>;
  readGlobalState(): Promise<SpacesKemGlobalState | null>;
  enqueue(input: {
    did: string;
    pdsId: string;
    priority?: 0 | 1;
    reopenOnHostChange?: boolean;
  }): Promise<void>;
  seedPending(
    entries: readonly { did: string; pdsId: string }[],
  ): Promise<number>;
  bumpPriority(did: string, pdsId: string): Promise<void>;
  claimNext(input: {
    owner: string;
    leaseMs: number;
    publishIntervalMs: number;
    eligibleHostIds: readonly string[];
  }): Promise<SpacesKemMigrationLease | null>;
  park(did: string, leaseOwner?: string): Promise<boolean>;
  unpark(did: string, pdsId?: string): Promise<boolean>;
  recordPublished(did: string, leaseOwner: string): Promise<boolean>;
  recordUnpublishable(
    did: string,
    leaseOwner: string,
    reason: string,
  ): Promise<boolean>;
  recordRetryableFailure(input: {
    did: string;
    leaseOwner: string;
    errorCode: string;
    delayMs: number;
  }): Promise<boolean>;
  defer(did: string, leaseOwner: string, delayMs: number): Promise<boolean>;
  recordGlobalBackoff(options?: {
    retryAfterMs?: number;
    baseMs?: number;
    capMs?: number;
  }): Promise<SpacesKemGlobalState>;
  clearGlobalBackoff(): Promise<void>;
  remove(did: string): Promise<boolean>;
  read(did: string): Promise<SpacesKemMigrationRow | null>;
  countByState(
    pdsId?: string,
  ): Promise<Record<SpacesKemMigrationState, number>>;
}

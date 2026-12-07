export type PdsDrainState = "active" | "cancelled" | "complete";
export type PdsDrainItemState =
  | "pending"
  | "admitted"
  | "complete"
  | "cancelled"
  | "abandoned";
/** States a worker may record for an item it still owns. */
export type PdsDrainOutcomeState = "pending" | "admitted" | "complete";

export interface PdsDrainStartRequest {
  revision: number;
  expectedLifecycleVersion: number;
  /** Named destination. Optional at the store; the caller decides whether to require it. */
  targetHostId?: string;
  /**
   * Identifies this start for replay; scoped to the host. On an `enabled`
   * host the start also performs the lifecycle `drain` transition under this
   * key. A different lifecycle command that later reuses it is refused as
   * `PdsLifecycleConflict`. An identical `drain` replays that transition. A
   * start on a host already `draining` records the key on the run only.
   * Lifecycle commands and starts are otherwise separate commands, each
   * idempotent in its own journal.
   */
  commandKey: string;
}

export interface PdsDrain {
  id: string;
  hostId: string;
  targetHostId: string | null;
  state: PdsDrainState;
  version: number;
  createdAt: number;
  updatedAt: number;
  endedAt: number | null;
  /** Number of items in every state, including states with none. */
  counts: Record<PdsDrainItemState, number>;
}

export interface PdsDrainItem {
  did: string;
  state: PdsDrainItemState;
  transferId: string | null;
  lastErrorCode: string | null;
}

export interface PdsDrainReport extends PdsDrain {
  /** At most 50 items that carry an error code, ordered by DID. */
  errors: { did: string; errorCode: string }[];
}

/** Internal storage only. Callers must authenticate the operator separately. */
export interface PdsDrainStore {
  /**
   * A replay (same host, same key, same request) returns that run as it is
   * now: its current state, counts and completion, not the first response.
   */
  start(hostId: string, request: PdsDrainStartRequest): Promise<PdsDrain>;
  /** Adds a pending item for each account now on the host that has none. Returns how many. */
  topUp(drainId: string): Promise<number>;
  /** The latest run of the host, or null. */
  read(hostId: string): Promise<PdsDrainReport | null>;
  listPending(drainId: string, limit: number): Promise<PdsDrainItem[]>;
  /**
   * Moves a `pending` item to `admitted` under `transferId` and clears the
   * error code left by the transfer that held it before, so `read` does not
   * list a newly admitted item as blocked on a superseded transfer's error.
   * Repeating the call for an item already admitted by the same transfer
   * changes nothing.
   */
  recordAdmitted(
    drainId: string,
    did: string,
    transferId: string,
  ): Promise<void>;
  /**
   * Compare-and-set from `pending` or `admitted`, fenced by `transferId`: only
   * the transfer that holds the item may record its outcome, so a delayed
   * outcome from a superseded transfer is `PdsDrainConflict`. Replaying an
   * outcome the item already has is a no-op.
   */
  recordOutcome(
    drainId: string,
    did: string,
    transferId: string,
    outcome: { state: PdsDrainOutcomeState; errorCode: string | null },
  ): Promise<void>;
  /** Refused with `PdsDrainConflict` while an item is open or a live account on
   * the host has no item; that refusal writes nothing. */
  complete(drainId: string, expectedVersion: number): Promise<PdsDrain>;
}

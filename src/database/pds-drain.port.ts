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

/** An item still open: waiting to be started, or admitted under a move that
 * has not finished. */
export interface PdsDrainOpenItem {
  did: string;
  state: "pending" | "admitted";
  /** The id saved before the item's move was last called. Spent once that move was refused. */
  transferId: string | null;
  lastErrorCode: string | null;
  updatedAt: number;
}

export interface PdsDrainReport extends PdsDrain {
  /** At most 50 items that carry an error code, ordered by DID. */
  errors: { did: string; errorCode: string }[];
}

/** Internal storage only. Callers must authenticate the operator separately. */
export interface PdsDrainStore {
  start(hostId: string, request: PdsDrainStartRequest): Promise<PdsDrain>;
  /** Adds a pending item for each account now on the host that has none. Returns how many. */
  topUp(drainId: string): Promise<number>;
  /** The latest run of the host, or null. */
  read(hostId: string): Promise<PdsDrainReport | null>;
  listPending(drainId: string, limit: number): Promise<PdsDrainItem[]>;
  /** Open items, least recently updated first: a just-tried item comes last. */
  listOpen(drainId: string, limit: number): Promise<PdsDrainOpenItem[]>;
  /**
   * Admits an item under `transferId`, before its move is started. A run has
   * one progressing move at a time, across the deployment: the call is
   * `PdsDrainConflict` while another item of the run is `admitted` with no
   * error code, as that item's move is progressing. An item that carries an
   * error code does not hold its run.
   *
   * A pending item becomes `admitted`. Calling again for an item already
   * `admitted` under the same id is a no-op while it has no error code and
   * no other move of the run is progressing (it is the progressing move
   * itself), and restarts it when it has one: the code is cleared and the
   * move is called again under the saved id.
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
  /**
   * Closes the item of an account that is no longer a live account on the
   * run's host (deleted, or placed on another host): the item becomes
   * `cancelled` with no error code and the call returns true. Nothing changes
   * and it returns false while a live account is on the host, and while the
   * move journal (`migration:history`) holds a row for `transferId`: a move
   * that exists is never released, as it may be carrying the account away.
   * Only for an active run, and fenced by `transferId` as `recordOutcome` is.
   * Releasing again an item a release already closed is a no-op that returns
   * true.
   */
  releaseDeparted(
    drainId: string,
    did: string,
    transferId: string,
  ): Promise<boolean>;
  complete(drainId: string, expectedVersion: number): Promise<PdsDrain>;
}

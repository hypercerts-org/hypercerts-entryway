export type PdsDrainState = "active" | "cancelled" | "complete";
export type PdsDrainItemState =
  | "pending"
  | "admitted"
  | "complete"
  | "cancelled"
  | "abandoned";
/** States a worker may record for an item it still owns. */
export type PdsDrainOutcomeState =
  | "pending"
  | "admitted"
  | "complete"
  | "abandoned";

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
  /** 0 unless the run is cancelled: then its admitted items, the moves that
   * started and have not finished. Every run answer carries it. */
  finishing: number;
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
  /**
   * A replay (same host, same key, same request) returns that run as it is
   * now: its current state, counts and completion, not the first response.
   */
  start(hostId: string, request: PdsDrainStartRequest): Promise<PdsDrain>;
  /** Adds a pending item for each live, unheld account now on the host (excluding deleted, departed, and departure-held rows) that has none, and releases unstarted items for newly held accounts. Returns how many items were added. */
  topUp(drainId: string): Promise<number>;
  /** The host's current run, or null: its active run, else the latest one. */
  read(hostId: string): Promise<PdsDrainReport | null>;
  listPending(drainId: string, limit: number): Promise<PdsDrainItem[]>;
  /** Open items, least recently updated first: a just-tried item comes last. */
  listOpen(drainId: string, limit: number): Promise<PdsDrainOpenItem[]>;
  /**
   * Admits an item under `transferId`, before its move is started. An id
   * that another item holds is `PdsDrainConflict`, whatever the item's
   * state. A run has one progressing move at a time, across the deployment:
   * the call is `PdsDrainConflict` while another item of the run is
   * `admitted` with no error code, as that item's move is progressing. An
   * item that carries an error code does not hold its run.
   *
   * A `pending` item passes that check and becomes `admitted`, the id saved
   * and the error code cleared, so `read` does not list a newly admitted
   * item as blocked on the error of the transfer it replaces. Calling again
   * for an item already `admitted` under the same id is a no-op while it
   * has no error code and no other move of the run is progressing (it is
   * the progressing move itself), and restarts it when it has one: the
   * check runs, then the code is cleared and the move is called again under
   * the saved id. Both leave the item with no error code. An `admitted`
   * item under another id, and an item that is neither `pending` nor
   * `admitted`, are `PdsDrainConflict`.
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
   * On a run that is no longer active nothing is started again: a `pending`
   * outcome is stored as `cancelled`. An `abandoned` outcome, the move a
   * cancel gave up, is stored only on a run that is not active; on an active
   * run it is `PdsDrainConflict` and changes nothing.
   */
  recordOutcome(
    drainId: string,
    did: string,
    transferId: string,
    outcome: { state: PdsDrainOutcomeState; errorCode: string | null },
  ): Promise<void>;
  /**
   * Closes the item of an account that is no longer an eligible live account on
   * the run's host (deleted, departed, placed on another host, or carrying an
   * active departure hold): the item becomes `cancelled` with no error code and
   * the call returns true. Nothing changes and it returns false while a live,
   * unheld account is on the host, and while the move journal
   * (`migration:history`) holds a row for `transferId`: a move that exists is
   * never released, as it may be carrying the account away.
   * Only for an active run, and fenced by `transferId` as `recordOutcome` is.
   * Releasing again an item a release already closed is a no-op that returns
   * true.
   */
  releaseDeparted(
    drainId: string,
    did: string,
    transferId: string,
  ): Promise<boolean>;
  /** Refused with `PdsDrainConflict` while an item is open or a live account on
   * the host has no item; that refusal writes nothing. */
  complete(drainId: string, expectedVersion: number): Promise<PdsDrain>;
  /**
   * The one authorization of a new drain move. Called inside the transaction
   * that first writes that move's journal row, so that a cancel is either
   * before it and refuses the move, or after it and leaves the move to finish.
   * Throws `PdsDrainConflict` unless the run is `active` and the item is
   * `admitted` under `transferId`.
   */
  assertAdmitted(
    drainId: string,
    did: string,
    transferId: string,
  ): Promise<void>;
  /**
   * Cancels the run `drainId` names, which must belong to `hostId` and be
   * `active` at `expectedVersion`: the run becomes `cancelled` one version
   * on, every `pending` item becomes `cancelled` with no error code, and so
   * does every `admitted` item whose move has not started, read as
   * `releaseDeparted` reads it. An `admitted` item whose move exists is left
   * to finish. The same cancel sent again answers the cancelled run, and can
   * never reach another run. Anything else is `PdsDrainConflict`.
   */
  cancel(
    hostId: string,
    drainId: string,
    expectedVersion: number,
  ): Promise<PdsDrain>;
  /**
   * The cancelled runs of `hostId` that still have an `admitted` item, oldest
   * first: what the worker settles once it is done with the host's current
   * run. A cancelled run with no `admitted` item is left out, and so is a run
   * that is not cancelled.
   */
  cancelledWithAdmitted(hostId: string): Promise<PdsDrain[]>;
}

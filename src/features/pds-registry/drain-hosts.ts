import { randomUUID } from "node:crypto";
import type {
  PdsDrain,
  PdsDrainOpenItem,
  PdsDrainStore,
} from "../../database/pds-drain.port.js";

/** The move a drain run starts for one account of its host. */
interface DrainMoveInput {
  did: string;
  sourcePdsId: string;
  targetPdsId: string;
  transferId: string;
  drainId: string;
}

/** What the worker asks about a move: its saved phase, the code of its last
 * failure, and whether it was given up. */
interface DrainMoveStatus {
  phase: string;
  lastError: string | null;
  abandoned: boolean;
}

export interface HostDrainerDeps {
  /** Every host of the registry. Only those with an active or a cancelled
   * run are worked. */
  hosts(): Promise<{ hostId: string }[]>;
  drains: PdsDrainStore;
  move(input: DrainMoveInput): Promise<unknown>;
  transferStatus(transferId: string): Promise<DrainMoveStatus | null>;
  /** Gives up the move under that id when it has not started. Called for a
   * cancelled run only; what it answers is not read. */
  abandon(transferId: string): Promise<unknown>;
  /** Whether a move may read from this host now. */
  sourceReadable(hostId: string): Promise<boolean>;
  /** Whether a move may be placed on this host now. */
  destinationEligible(hostId: string): Promise<boolean>;
  /** Optional bounded departure pre-check run before starting an unstarted
   * drain move, letting silently departed accounts settle or persist a hold
   * before a drain tries to move them. */
  observeDeparture?(
    did: string,
    options?: { deferTransientHolds?: boolean },
  ): Promise<unknown>;
  /** Optional safe error logger for transient pre-check failures. */
  onPrecheckError?(info: {
    runId: string;
    hostId: string;
    did: string;
    errorCode: string;
  }): void;
  newTransferId?(): string;
  /** Moves started per pass and run. One at a time by default. The store
   * also keeps a run to one progressing move across the deployment: it
   * refuses a second admission, and the worker drops that refusal. */
  limit?: number;
  /** Open items read per pass and run. */
  window?: number;
}

/** One pass over every host with an active or a cancelled run. It rejects
 * once the pass is over if a store failed, after every host was tried. */
export type HostDrainPass = () => Promise<void>;

const identifier = /^[A-Za-z][A-Za-z0-9]{0,127}$/;

/** The code a failed call is shown under on its item. The item's next step
 * never depends on it: that comes from the move's saved state. */
function failureCode(error: unknown): string {
  const thrown = error as { error?: unknown; code?: unknown } | null;
  const code = thrown?.error ?? thrown?.code;
  return typeof code === "string" && identifier.test(code)
    ? code
    : "DrainMoveFailed";
}

/** Keeps one failure from stopping the rest of the pass. A write the store
 * refused because its row had changed since it was read is dropped: another
 * node or an operator wrote first, and nothing is left to do for that row. */
function collect(failures: unknown[], error: unknown): void {
  if (!(error instanceof Error && error.message === "PdsDrainConflict"))
    failures.push(error);
}

/**
 * The host drain worker. Each pass moves the accounts of every host that has
 * an active drain run to that run's destination, without further command.
 *
 * The worker only starts moves. Every move it starts is resumed to its end by
 * migration reconciliation; the worker reads its state and records the
 * outcome. An item keeps its transfer id while its move is `null` or
 * unfinished, and takes a new one only after the move was refused, so one id
 * always names one move.
 *
 * A run has one progressing move at a time across the deployment. The store
 * refuses the admission of a second item while one is under a move that has
 * not failed, and the pass goes on without counting it. An item whose move
 * failed and waits for reconciliation or an operator does not hold the
 * others back.
 *
 * A call that leaves no move may belong to an account that is no longer a
 * live account on the host, because it was deleted, departed or placed
 * elsewhere. The store closes that item as `cancelled`. The worker asks for
 * that only when no move exists under the id, so a move that exists is left to
 * reconciliation.
 *
 * A cancelled run gives up the moves that have not started and is otherwise
 * only settled. An item whose move had started ends `complete` or `cancelled`
 * with that move; nothing is added or started for the run.
 * Every cancelled run of a host is settled this way on each pass, also one a
 * new run has pushed out of the host's current run.
 */
export function createHostDrainer(deps: HostDrainerDeps): HostDrainPass {
  const { drains } = deps;
  const limit = deps.limit ?? 1;
  const window = deps.window ?? 200;
  const newTransferId = deps.newTransferId ?? randomUUID;

  const NON_RETRYABLE_DRAIN_BLOCKERS = new Set([
    "SpacesMigrationUnsupported",
    "SpacesMigrationLimitExceeded",
    "SpacesRetainedDivergence",
  ]);

  function isNonRetryableDrainBlocker(
    code: string | null | undefined,
  ): boolean {
    return typeof code === "string" && NON_RETRYABLE_DRAIN_BLOCKERS.has(code);
  }

  /** Settles an item's open move and writes what its saved state means for
   * the item, under the id that move was called with or asked about. `thrown`
   * is the code of a call that has just failed; without it the item is only
   * asked what became of its move, which then exists. Returns `progressing`
   * when the item is left `admitted` under an unfinished move with no error
   * code. */
  async function settle(
    run: PdsDrain,
    item: PdsDrainOpenItem,
    transferId: string,
    status: DrainMoveStatus | null,
    thrown: string | null,
  ): Promise<"complete" | "open" | "progressing"> {
    if (status?.phase === "complete") {
      await drains.recordOutcome(run.id, item.did, transferId, {
        state: "complete",
        errorCode: null,
      });
      return "complete";
    }
    if (status?.phase === "refused") {
      if (status.abandoned) {
        // Given up by a cancel. The move ended cleanly, so the item carries
        // no error.
        await drains.recordOutcome(run.id, item.did, transferId, {
          state: "abandoned",
          errorCode: null,
        });
        return "complete";
      }
      if (isNonRetryableDrainBlocker(status.lastError)) {
        await drains.recordOutcome(run.id, item.did, transferId, {
          state: "admitted",
          errorCode: status.lastError,
        });
        return "open";
      }
      // The id is spent. The item takes a new one when it is started again.
      await drains.recordOutcome(run.id, item.did, transferId, {
        state: "pending",
        errorCode: status.lastError ?? "PdsLifecycleIneligible",
      });
    } else {
      // No move was left, or one that reconciliation owns: the item keeps its
      // id and shows the latest code.
      const code = thrown ?? status?.lastError ?? null;
      if (thrown !== null || code !== item.lastErrorCode)
        await drains.recordOutcome(run.id, item.did, transferId, {
          state: "admitted",
          errorCode: code,
        });
      return code === null ? "progressing" : "open";
    }
    return "open";
  }

  /** Asks one open item what became of its move and records that. `start` is
   * returned for a pending item, and for one whose move does not exist yet. */
  async function inspect(
    run: PdsDrain,
    item: PdsDrainOpenItem,
    failures: unknown[],
  ): Promise<"start" | "complete" | "open" | "progressing"> {
    const { transferId } = item;
    if (item.state === "pending" || transferId === null) return "start";
    try {
      const status = await deps.transferStatus(transferId);
      if (status === null) {
        if (!isNonRetryableDrainBlocker(item.lastErrorCode)) return "start";
        return (await drains.releaseDeparted(run.id, item.did, transferId))
          ? "complete"
          : "open";
      }
      return await settle(run, item, transferId, status, null);
    } catch (error) {
      collect(failures, error);
      return "open";
    }
  }

  /** Settles the open items of a run. Returns those that may be started, how
   * many are still open afterwards, and whether a move of the run is
   * progressing once they are settled: an item left `admitted` under an
   * unfinished move with no error code. */
  async function settleOpen(
    run: PdsDrain,
    open: PdsDrainOpenItem[],
    failures: unknown[],
  ): Promise<{
    candidates: PdsDrainOpenItem[];
    openLeft: number;
    progressing: boolean;
  }> {
    const candidates: PdsDrainOpenItem[] = [];
    let openLeft = open.length;
    let progressing = false;
    for (const item of open) {
      const found = await inspect(run, item, failures);
      if (found === "start") candidates.push(item);
      else {
        if (found === "complete") openLeft--;
        else if (found === "progressing") progressing = true;
      }
    }
    return { candidates, openLeft, progressing };
  }

  /** Starts an item's move and records what the call left. Returns whether
   * the item is closed now. `called` runs when the move is called, whatever
   * happens to it next. */
  async function start(
    run: PdsDrain,
    hostId: string,
    targetHostId: string,
    item: PdsDrainOpenItem,
    called: () => void,
  ): Promise<boolean> {
    // A pending item takes a new id, saved here before the call. An item whose
    // move does not exist yet keeps the id it saved. Both are admitted first:
    // the store refuses while another move of the run is progressing, and
    // the refusal is dropped without counting as a start.
    const savedId = item.state === "admitted" ? item.transferId : null;
    const transferId = savedId ?? newTransferId();
    await drains.recordAdmitted(run.id, item.did, transferId);
    let thrown: string | null = null;
    if (deps.observeDeparture) {
      let observation: unknown;
      try {
        observation = await deps.observeDeparture(item.did, {
          deferTransientHolds: true,
        });
      } catch (error) {
        // Transient PLC or PDS outages during the departure pre-check must not
        // block the drain worker from proceeding or retrying normally.
        const errorCode = failureCode(error);
        if (deps.onPrecheckError) {
          deps.onPrecheckError({
            runId: run.id,
            hostId,
            did: item.did,
            errorCode,
          });
        } else {
          console.warn(
            JSON.stringify({
              event: "drain.precheck.failed",
              runId: run.id,
              hostId,
              did: item.did,
              code: errorCode,
            }),
          );
        }
      }
      if (await drains.releaseDeparted(run.id, item.did, transferId))
        return true;
      if (
        typeof observation === "object" &&
        observation !== null &&
        "kind" in observation &&
        (observation as { kind: unknown }).kind === "deferred"
      ) {
        // An in-flight departure (e.g., PLC moved while source PDS is still
        // deactivating) must not be turned into a terminal hold or raced by a
        // drain move; leave the item open for the next pass.
        await drains.recordOutcome(run.id, item.did, transferId, {
          state: "admitted",
          errorCode: "DepartureInProgress",
        });
        return false;
      }
    }
    called();
    try {
      await deps.move({
        did: item.did,
        sourcePdsId: hostId,
        targetPdsId: targetHostId,
        transferId,
        drainId: run.id,
      });
    } catch (error) {
      thrown = failureCode(error);
    }
    if (thrown === null) {
      await drains.recordOutcome(run.id, item.did, transferId, {
        state: "complete",
        errorCode: null,
      });
      return true;
    }
    // The code is for display only. What happens to the item comes from the
    // move's saved state.
    const status = await deps.transferStatus(transferId);
    // No move was left. The account may have left the host since the item was
    // made; the store closes the item when it has.
    if (
      status === null &&
      (await drains.releaseDeparted(run.id, item.did, transferId))
    )
      return true;
    return (await settle(run, item, transferId, status, thrown)) === "complete";
  }

  /** Starts the candidates' moves in order, at most `limit` of them, and
   * returns how many items are closed now. */
  async function startMoves(
    run: PdsDrain,
    hostId: string,
    targetHostId: string,
    candidates: PdsDrainOpenItem[],
    failures: unknown[],
  ): Promise<number> {
    let started = 0;
    let closed = 0;
    for (const item of candidates) {
      if (started === limit) break;
      try {
        const isClosed = await start(run, hostId, targetHostId, item, () => {
          started++;
        });
        if (isClosed) closed++;
      } catch (error) {
        collect(failures, error);
      }
    }
    return closed;
  }

  /** One pass over one host's active run. No transaction is held across a
   * move: every store call is its own. */
  async function drain(
    failures: unknown[],
    hostId: string,
    run: PdsDrain,
  ): Promise<void> {
    await drains.topUp(run.id);
    const { candidates, openLeft, progressing } = await settleOpen(
      run,
      await drains.listOpen(run.id, window),
      failures,
    );
    let leftOpen = openLeft;
    const { targetHostId } = run;
    // Nothing is started while a move of the run is progressing: the store
    // would refuse the admission. A move starts only while the source is
    // readable and the destination is eligible. Nothing is written to the
    // items for a closed gate.
    if (
      !progressing &&
      targetHostId !== null &&
      (await deps.sourceReadable(hostId)) &&
      (await deps.destinationEligible(targetHostId))
    )
      leftOpen -= await startMoves(
        run,
        hostId,
        targetHostId,
        candidates,
        failures,
      );
    // Nothing is left to move and nothing new landed on the host: the run is
    // complete. The store refuses while another node finished it or an item
    // arrived meanwhile; that refusal is a lost race.
    if (leftOpen === 0 && (await drains.topUp(run.id)) === 0)
      await drains.complete(run.id, run.version);
  }

  /** Asks the move to give up each admitted item whose move exists and is
   * unfinished. What the move answers is not read: the item is settled from
   * the move's saved state afterwards, as every item is. A move that cannot
   * be given up is left as it is. */
  async function abandonUnstarted(
    items: PdsDrainOpenItem[],
    failures: unknown[],
  ): Promise<void> {
    for (const { transferId } of items) {
      if (transferId === null) continue;
      try {
        const status = await deps.transferStatus(transferId);
        // A move is unfinished while it has ended neither `complete` nor
        // `refused`.
        if (status !== null && !["complete", "refused"].includes(status.phase))
          await deps.abandon(transferId);
      } catch (error) {
        collect(failures, error);
      }
    }
  }

  /** One pass over one host's cancelled run. A move that has not started is
   * given up first. Every other move its items started is left to
   * reconciliation: the worker only reads each move's saved state and records
   * how the item ended with it. Nothing else is added, started or ended. */
  async function settleCancelled(
    failures: unknown[],
    run: PdsDrain,
  ): Promise<void> {
    const admitted = (await drains.listOpen(run.id, window)).filter(
      (item) => item.state === "admitted",
    );
    await abandonUnstarted(admitted, failures);
    await settleOpen(run, admitted, failures);
  }

  /** One pass over one host: the pass of its active run if it has one, then
   * the settling of each of its cancelled runs that still holds an `admitted`
   * item. The run the host made last and older ones are settled alike, so a
   * new run never leaves an older run's moves behind. */
  async function workHost(failures: unknown[], hostId: string): Promise<void> {
    const run = await drains.read(hostId);
    if (run?.state === "active") await drain(failures, hostId, run);
    for (const cancelled of await drains.cancelledWithAdmitted(hostId))
      await settleCancelled(failures, cancelled);
  }

  return async function drainHosts(): Promise<void> {
    const failures: unknown[] = [];
    // Hosts are worked in id order, whatever order the registry lists them.
    const hosts = [...(await deps.hosts())].sort(
      (a, b) => Number(a.hostId > b.hostId) - Number(a.hostId < b.hostId),
    );
    for (const { hostId } of hosts) {
      try {
        await workHost(failures, hostId);
      } catch (error) {
        collect(failures, error);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "DrainPassFailed");
  };
}

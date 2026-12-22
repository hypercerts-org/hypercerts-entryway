import { DomainError } from "./accounts/errors.js";
import { IN_FLIGHT_MOVE_DEFER_MS } from "./plc/departure-key-policy.js";

export function createAccountReconciler({
  db,
  ownership,
  reconcileRegistrations,
  list,
  get,
  reconcileRegistration,
  updateHandle,
  setStatus,
  deleteAccount,
  deleteScheduledAccount,
  refreshCustodyObservation,
  observeDeparture,
  listCooperativeDepartureCandidates,
}) {
  const noLongerPending = () =>
    new DomainError(
      "OperationNoLongerPending",
      409,
      "The nominated operation is no longer pending",
    );
  const requestFor = (op, row, pdsSelection) => {
    switch (op.kind) {
      case "create":
        return {
          email: row.email,
          handle: row.handle,
          pdsId: row.pdsId,
          ...(pdsSelection ? { pdsSelection } : {}),
          recoveryKey: row.recoveryKey ?? null,
          ...(op.registrationIdentity
            ? { registrationIdentity: op.registrationIdentity }
            : {}),
        };
      case "handle":
        return { handle: op.handle };
      case "status":
        return { status: op.status, deleteAfter: op.deleteAfter ?? null };
      default:
        return {};
    }
  };
  async function reconcileScheduled(row) {
    if (
      row.status !== "deactivated" ||
      !row.deleteAfter ||
      !(Date.parse(row.deleteAfter) <= Date.now())
    )
      return null;
    try {
      await deleteScheduledAccount(row.did, row.deleteAfter);
      return { id: `scheduled-delete:${row.did}`, status: "complete" };
    } catch (error) {
      if (error.code === "OperationNoLongerEligible") return null;
      return {
        id: `scheduled-delete:${row.did}`,
        status: "pending",
        error: error.error ?? error.name,
      };
    }
  }
  // A signup's request records how its host was chosen, which neither the
  // account row nor the journal keeps: find the form that matches the pending
  // operation.
  async function savedPdsSelection(nomination, row, operationId) {
    for (const pdsSelection of ["implicit", "explicit"])
      if (
        (await ownership.pendingIntentId(`email:${row.email}`, {
          kind: "create",
          request: requestFor(nomination, row, pdsSelection),
        })) === operationId
      )
        return pdsSelection;
  }
  async function resumeCurrent(nomination, operationId, pdsSelection) {
    // Called only inside the exact admission's fence, never from the stale scan.
    const op = await db.get("operations", nomination.id);
    if (
      !op ||
      op.authorityOperationId !== operationId ||
      op.kind !== nomination.kind ||
      op.did !== nomination.did
    )
      throw noLongerPending();
    switch (op.kind) {
      case "create": {
        const current = await get(op.did);
        if (!current) throw noLongerPending();
        await reconcileRegistration(
          {
            email: current.email,
            handle: current.handle,
            pdsId: current.pdsId,
            ...(pdsSelection ? { pdsSelection } : {}),
            recoveryKey: current.recoveryKey,
            ...(op.registrationIdentity
              ? { registrationIdentity: op.registrationIdentity }
              : {}),
          },
          operationId,
        );
        break;
      }
      case "handle":
        await updateHandle(op.did, op.handle);
        break;
      case "status":
        await setStatus(op.did, op.status, { deleteAfter: op.deleteAfter });
        break;
      default:
        await deleteAccount(op.did);
    }
  }
  async function reconcileOperation(nomination) {
    const operationId = nomination.authorityOperationId;
    if (
      typeof operationId !== "string" ||
      !["create", "handle", "status", "delete"].includes(nomination.kind)
    )
      return null;
    const row = nomination.kind === "create" ? await get(nomination.did) : null;
    if (nomination.kind === "create" && !row) return null;
    const resource = row ? `email:${row.email}` : nomination.did;
    try {
      const pdsSelection = row
        ? await savedPdsSelection(nomination, row, operationId)
        : undefined;
      const intent = {
        kind: nomination.kind,
        completeOnReturn: true,
        request: requestFor(nomination, row, pdsSelection),
      };
      const resume =
        nomination.phase === "complete"
          ? ownership.resumeAcknowledged
          : ownership.resumePending;
      await resume(resource, operationId, intent, () =>
        resumeCurrent(nomination, operationId, pdsSelection),
      );
      return { id: nomination.id, status: "complete" };
    } catch (error) {
      if (error.code === "OperationNoLongerPending") return null;
      return {
        id: nomination.id,
        status: "pending",
        error: error.error ?? error.name,
      };
    }
  }
  async function reconcileDeparture(did) {
    try {
      // Every cooperative move passes through "PLC moved, source not yet
      // deactivated" between the tool's PLC submission and its source
      // deactivation. While the move is recent, that state stays nominated
      // for the next pass; afterwards, and for other partial moves, the
      // account is held for the operator.
      const outcome = await observeDeparture(did, {
        deferInFlightMoveForMs: IN_FLIGHT_MOVE_DEFER_MS,
      });
      if (outcome.kind === "deferred")
        return {
          id: `departure:${did}`,
          status: "deferred",
          reason: outcome.reason,
        };
      const status =
        outcome.kind === "unqualified" || outcome.kind === "held"
          ? outcome.kind
          : "complete";
      return {
        id: `departure:${did}`,
        status,
      };
    } catch (error) {
      return {
        id: `departure:${did}`,
        status: "pending",
        error: error?.code ?? error?.error ?? error?.name ?? "UnknownError",
      };
    }
  }
  async function reconcileDepartures() {
    if (!observeDeparture || !listCooperativeDepartureCandidates) return [];
    const results = [];
    for (const did of await listCooperativeDepartureCandidates()) {
      results.push(await reconcileDeparture(did));
    }
    return results;
  }
  return async () => {
    const results = await reconcileRegistrations();
    for (const row of await list()) {
      const result = await reconcileScheduled(row);
      if (result) results.push(result);
    }
    for (const { value: nomination } of await db.list("operations")) {
      const result = await reconcileOperation(nomination);
      if (result) results.push(result);
    }
    // Nominate only durable ancillary refresh work, never a new fleet scan.
    // Existing custody admission excludes conflicting and uncertain mutations.
    for (const { key: did } of await db.list("custody:refresh-pending")) {
      try {
        await refreshCustodyObservation(did);
        results.push({ id: `custody-refresh:${did}`, status: "complete" });
      } catch (error) {
        results.push({
          id: `custody-refresh:${did}`,
          status: "pending",
          error: error.code ?? error.error ?? error.name,
        });
      }
    }
    results.push(...(await reconcileDepartures()));
    return results;
  };
}

/**
 * Row writers the retirement report contracts share: the authority operation,
 * the claimed arrival and the placement reservation a host's report counts.
 * `next(prefix)` gives a unique id, `nextArrivalDid()` the DID of the next
 * arrival, and `urlFor` / `internalUrlFor` the addresses a host records.
 */
export function retirementFixtureRows({
  db,
  now,
  next,
  nextArrivalDid,
  urlFor,
  internalUrlFor,
}) {
  /** An authority operation of a fixture row, in the state named: running,
   * pending or complete. */
  const operationRow = (id, kind, operation) => ({
    id,
    kind,
    request_digest: "d".repeat(64),
    state: operation === "complete" ? "complete" : "running",
    worker_id: null,
    attempt_id: null,
    fence: 1,
    attempt_count: 1,
    lease_expires_at: null,
    pending: operation === "pending",
    phase: operation === "complete" ? "complete" : "admitted",
    created_at: now,
    updated_at: now,
  });
  return {
    operationRow,
    /** A claimed arrival on a host that has neither completed nor cancelled. */
    async claimedArrival(hostId) {
      const id = next("arrival");
      const did = nextArrivalDid();
      await db.insert("arrivals", {
        operation_id: id,
        did,
        did_root: did,
        claim_operation_id: next("claim"),
        active: 1,
        user_id: `user-${id}`,
        email: `${id}@example.test`,
        handle: `${id}.example.test`,
        pds_id: hostId,
        pds_revision: 1,
        staged_incoming_migration: false,
        endpoint: urlFor(hostId),
        plc_endpoint: null,
        source_plc_head: "head",
        source_endpoint: null,
        source_predecessor: "{}",
        source_facts: "{}",
        approved_rotation_keys: "[]",
        version: 1,
        generation: 1,
        created_at: now,
        updated_at: now,
      });
    },
    /** A placement reservation on the host; `operation` is the state of its
     * authority operation: missing, running, pending or complete. Returns the
     * id of that operation. */
    async reservation(purpose, state, operation, hostId) {
      const operationId = next("operation");
      if (operation !== "missing")
        await db.insert(
          "authority_operations",
          operationRow(operationId, purpose, operation),
        );
      await db.insert("pds_placement_reservations", {
        id: next("reservation"),
        operation_id: operationId,
        purpose,
        intent: "d".repeat(64),
        requested_host_id: null,
        host_id: hostId,
        revision: 1,
        target: internalUrlFor(hostId),
        public_target: urlFor(hostId),
        target_steps: "[]",
        state,
        created_at: now,
      });
      return operationId;
    },
  };
}

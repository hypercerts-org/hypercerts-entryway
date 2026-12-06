// Read-only evidence for operators exercising the isolated managed-return restart test.
import assert from "node:assert/strict";

export function readManagedReturnProjection(db, did) {
  assert.match(did, /^did:plc:[a-z2-7]{24}$/);
  const row = db
    .prepare(
      "SELECT value FROM key_value_state WHERE namespace = ? AND key = ?",
    )
    .get("migration:operations", `migrate:${did}`);
  assert.ok(row, "ManagedReturnOperationMissing");
  const operation = JSON.parse(row.value);
  assert.equal(operation.did, did);
  assert.equal(typeof operation.id, "string");
  assert.equal(typeof operation.authorityOperationId, "string");
  assert.equal(typeof operation.plcOpCid, "string");
  assert.equal(typeof operation.plcOp?.prev, "string");
  const authority = db
    .prepare(
      "SELECT id, state, pending, phase, attempt_id FROM authority_operations WHERE id = ?",
    )
    .get(operation.authorityOperationId);
  const transfer = db
    .prepare(
      "SELECT did, operation_id, transfer_kind FROM active_did_transfers WHERE did = ?",
    )
    .get(did);
  const placement = db
    .prepare(
      "SELECT id, operation_id, host_id, revision, target, state FROM pds_placement_reservations WHERE operation_id = ?",
    )
    .get(operation.authorityOperationId);
  const account = db
    .prepare("SELECT pds_id, status FROM accounts WHERE did = ?")
    .get(did);
  const attempts = db
    .prepare(
      "SELECT id, operation_id, execution_attempt_id, step, target, method, state FROM external_operation_attempts WHERE operation_id = ? AND step = ? ORDER BY created_at, id",
    )
    .all(
      operation.authorityOperationId,
      `publish-retained-return:${operation.plcOpCid}`,
    );
  assert.ok(authority && placement && account, "ManagedReturnEvidenceMissing");
  assert.equal(authority.id, operation.authorityOperationId);
  assert.equal(placement.operation_id, authority.id);
  if (transfer) {
    assert.equal(transfer.operation_id, operation.id);
    assert.equal(transfer.transfer_kind, "managed");
  }
  return {
    operation: {
      id: operation.id,
      did,
      authorityOperationId: operation.authorityOperationId,
      phase: operation.phase,
      sourcePdsId: operation.sourcePdsId,
      targetPdsId: operation.targetPdsId,
      plcOpCid: operation.plcOpCid,
      predecessor: operation.plcOp.prev,
    },
    authority: { ...authority },
    transfer: transfer ? { ...transfer } : null,
    placement: { ...placement },
    account: { ...account },
    attempts: attempts.map((attempt) => ({ ...attempt })),
    attemptCount: attempts.length,
  };
}

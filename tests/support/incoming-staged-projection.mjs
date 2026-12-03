// Read-only evidence for maintainers exercising the owned staged-restart journeys.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeTarget = (value) => {
  const url = new URL(value);
  assert.ok(
    ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash,
    "UnsafeAttemptTarget",
  );
  return value;
};

export function readStagedArrivalProjection(db, operationId, did) {
  assert.ok(typeof operationId === "string" && operationId.length > 0);
  assert.match(did, /^did:plc:[a-z2-7]{24}$/);
  const arrival = db
    .prepare(
      "SELECT operation_id, did, claim_operation_id, pds_id, pds_revision, staged_incoming_migration, endpoint, plc_endpoint, source_plc_head, approved_rotation_keys, recovery_key, canonical_handoff_cid, active, deactivated_at, bound_at, activation_at, completed_at FROM arrivals WHERE operation_id = ? AND did = ?",
    )
    .get(operationId, did);
  assert.ok(
    arrival?.claim_operation_id &&
      arrival.pds_revision !== null &&
      arrival.staged_incoming_migration === 1,
    "StagedArrivalOwnerMissing",
  );
  const admission = db
    .prepare("SELECT operation_id FROM operation_admissions WHERE resource = ?")
    .get(`arrival:${did}`);
  assert.ok(
    admission && admission.operation_id === arrival.claim_operation_id,
    "StagedArrivalAdmissionMismatch",
  );
  const authority = db
    .prepare("SELECT id FROM authority_operations WHERE id = ?")
    .get(arrival.claim_operation_id);
  const placement = db
    .prepare(
      "SELECT id, operation_id, host_id, revision, public_target FROM pds_placement_reservations WHERE operation_id = ?",
    )
    .get(arrival.claim_operation_id);
  const reservation = db
    .prepare(
      "SELECT signing_key FROM arrival_reservations WHERE operation_id = ?",
    )
    .get(operationId);
  const claim = db
    .prepare(
      "SELECT did, operation_id, transfer_kind FROM active_did_transfers WHERE did = ?",
    )
    .get(did);
  assert.ok(
    claim &&
      claim.operation_id === operationId &&
      claim.transfer_kind === "incoming",
    "StagedArrivalClaimMissing",
  );
  assert.ok(
    authority && placement && reservation?.signing_key,
    "StagedArrivalEvidenceMissing",
  );
  assert.equal(placement.operation_id, authority.id);
  assert.equal(placement.host_id, arrival.pds_id);
  assert.equal(placement.revision, arrival.pds_revision);
  const custody = JSON.parse(arrival.approved_rotation_keys);
  assert.equal(custody.mode, "staged");
  assert.equal(custody.version, 1);
  assert.ok(
    Array.isArray(custody.approvedRotationKeys) &&
      custody.approvedRotationKeys.length > 0,
  );
  const approved = arrival.recovery_key
    ? [
        arrival.recovery_key,
        ...custody.approvedRotationKeys.filter(
          (key) => key !== arrival.recovery_key,
        ),
      ]
    : custody.approvedRotationKeys;
  const attempts = db
    .prepare(
      "SELECT id, execution_attempt_id, step, target, method, state FROM external_operation_attempts WHERE operation_id = ? ORDER BY created_at, id",
    )
    .all(authority.id)
    .map((attempt) => ({ ...attempt, target: safeTarget(attempt.target) }));
  const signed = db
    .prepare(
      "SELECT cid FROM arrival_signed_operations WHERE operation_id = ? AND kind = ?",
    )
    .get(operationId, "destination-move");
  return {
    tuple: {
      operationId,
      did,
      claim: {
        did: claim.did,
        operationId: claim.operation_id,
        transferKind: claim.transfer_kind,
      },
      authorityOperationId: authority.id,
      placementId: placement.id,
      pdsId: arrival.pds_id,
      revision: arrival.pds_revision,
      endpoint: safeTarget(arrival.endpoint),
      plcEndpoint: arrival.plc_endpoint
        ? safeTarget(arrival.plc_endpoint)
        : null,
      staged: true,
      sourcePlcHead: arrival.source_plc_head,
      repositoryKeyDigest: digest(reservation.signing_key),
      approvedRotationKeysDigest: digest(approved),
    },
    pending: {
      active: arrival.active,
      deactivatedAt: arrival.deactivated_at,
      boundAt: arrival.bound_at,
      activationAt: arrival.activation_at,
      completedAt: arrival.completed_at,
      canonicalHandoffCid: arrival.canonical_handoff_cid,
    },
    signedCid: signed?.cid ?? null,
    attempts,
    attemptCount: attempts.length,
  };
}

export function assertStagedCutoverAdded(before, after, signedCid) {
  assert.deepEqual(after.tuple, before.tuple);
  assert.equal(before.signedCid, null);
  assert.equal(after.signedCid, signedCid);
  assert.equal(
    before.attempts.filter((attempt) => attempt.step === "incoming-cutover")
      .length,
    0,
  );
  assert.equal(after.attemptCount, before.attemptCount + 1);
  assert.deepEqual(after.attempts.slice(0, -1), before.attempts);
  const finalAttempt = after.attempts.at(-1);
  assert.equal(finalAttempt.step, "incoming-cutover");
  assert.equal(finalAttempt.method, "com.atproto.identity.submitPlcOperation");
  assert.equal(finalAttempt.state, "acknowledged");
}

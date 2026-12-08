/**
 * The joins a departure receipt references, and the receipt itself, for a
 * synthetic settled departure of `did` from `source`. The rows exercise the
 * schema only: they are not verified custody, an inactive PDS observation, a
 * settlement or a return. Returns the receipt for the caller to insert, or to
 * alter first. One call per database: the join rows have fixed ids.
 */
export async function departureReceipt(db, { did, source, now }) {
  const at = new Date(now).toISOString();
  for (const kind of ["registration", "signing", "settlement"])
    await db.insert("authority_operations", {
      id: kind,
      kind,
      request_digest: "fixture",
      state: "complete",
      fence: 1,
      attempt_count: 1,
      pending: false,
      phase: "complete",
      created_at: now,
      updated_at: now,
    });
  for (const id of ["pre-sign", "departure"])
    await db.insert("custody_observations", {
      id,
      did,
      directory: "https://plc.example/",
      value: "{}",
    });
  for (const cid of ["genesis", "predecessor", "move"])
    await db.insert("custody_operations", { did, cid, operation: "{}" });
  await db.insert("custody_history", {
    id: "signed",
    did,
    cid: "move",
    kind: "signed",
    provenance: "fixture",
    at,
  });
  return {
    did,
    hosting_generation: 1,
    source_host_id: source.id,
    source_saved_revision: 1,
    source_effective_revision: 1,
    source_service_did: source.did,
    source_plc_endpoint: source.url,
    inactive_request_origin: new URL(source.url).origin,
    verifier_policy_generation: 1,
    verifier_policy_fingerprint: "fixture",
    inactive_deactivated_at: at,
    placement_anchor_cid: "genesis",
    predecessor_cid: "predecessor",
    move_cid: "move",
    registration_operation_id: "registration",
    signing_operation_id: "signing",
    settlement_operation_id: "settlement",
    signing_event_id: "signed",
    pre_sign_observation_id: "pre-sign",
    observation_id: "departure",
    head_before_cid: "move",
    head_after_cid: "move",
    before_read_at_ms: now,
    inactive_read_at_ms: now,
    after_read_at_ms: now,
    cutoff_at_ms: now,
    settlement_attempt_id: "fixture-attempt",
    settlement_fence: 1,
    proof_version: 1,
  };
}

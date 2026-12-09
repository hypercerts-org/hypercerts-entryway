/**
 * The joins a departure receipt references, and the receipt itself, for a
 * synthetic settled departure of `did` from `source`. The rows exercise the
 * schema only: they are not verified custody, an inactive PDS observation, a
 * settlement or a return. Returns the receipt for the caller to insert, or to
 * alter first. Pass a distinct `idPrefix` when seeding more than one receipt
 * in the same database.
 */
export async function departureReceipt(
  db,
  {
    did,
    source,
    now,
    idPrefix = "",
    custodyKind = "cooperative-plc-sign",
    signerKey = null,
  },
) {
  const at = new Date(now).toISOString();
  const prefixed = (id) => (idPrefix ? `${idPrefix}:${id}` : id);
  const cooperative = custodyKind === "cooperative-plc-sign";
  await Promise.all([
    ...["registration", ...(cooperative ? ["signing"] : []), "settlement"].map(
      (kind) =>
        db.insert("authority_operations", {
          id: prefixed(kind),
          kind,
          request_digest: "fixture",
          state: "complete",
          fence: 1,
          attempt_count: 1,
          pending: false,
          phase: "complete",
          created_at: now,
          updated_at: now,
        }),
    ),
    ...[...(cooperative ? ["pre-sign"] : []), "departure"].map((id) =>
      db.insert("custody_observations", {
        id: prefixed(id),
        did,
        directory: "https://plc.example/",
        value: "{}",
      }),
    ),
    ...["genesis", "predecessor", "move"].map((cid) =>
      db.insert("custody_operations", { did, cid, operation: "{}" }),
    ),
  ]);
  if (cooperative) {
    await db.insert("custody_history", {
      id: prefixed("signed"),
      did,
      cid: "move",
      kind: "signed",
      provenance: "fixture",
      at,
    });
  }
  return {
    did,
    hosting_generation: 1,
    custody_kind: custodyKind,
    signer_key: cooperative ? null : signerKey,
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
    registration_operation_id: prefixed("registration"),
    signing_operation_id: cooperative ? prefixed("signing") : null,
    settlement_operation_id: prefixed("settlement"),
    signing_event_id: cooperative ? prefixed("signed") : null,
    pre_sign_observation_id: cooperative ? prefixed("pre-sign") : null,
    observation_id: prefixed("departure"),
    head_before_cid: "move",
    head_after_cid: "move",
    before_read_at_ms: now,
    inactive_read_at_ms: now,
    after_read_at_ms: now,
    cutoff_at_ms: now,
    settlement_attempt_id: prefixed("fixture-attempt"),
    settlement_fence: 1,
    proof_version: 1,
  };
}

/**
 * The completed `account-departure` operation row and hold payload for a
 * synthetic D-8 departure hold of `did` on `source`. Returns the hold row for
 * the caller to insert, or to alter first. Pass a distinct `idPrefix` when
 * seeding more than one hold in the same database.
 */
export async function departureHold(
  db,
  {
    did,
    source,
    now,
    hostingGeneration = 1,
    sourceRevision = 1,
    reason = "source-pds-not-deactivated",
    observedHeadCid = null,
    idPrefix = "",
  },
) {
  const operationId = idPrefix ? `${idPrefix}:hold` : `hold:${did}`;
  await db.insert("authority_operations", {
    id: operationId,
    kind: "account-departure",
    request_digest: "fixture-hold",
    state: "complete",
    fence: 1,
    attempt_count: 1,
    pending: false,
    phase: "complete",
    created_at: now,
    updated_at: now,
  });
  return {
    did,
    hosting_generation: hostingGeneration,
    source_host_id: typeof source === "string" ? source : source.id,
    source_revision: sourceRevision,
    operation_id: operationId,
    reason,
    observed_head_cid: observedHeadCid,
    created_at_ms: now,
    updated_at_ms: now,
  };
}

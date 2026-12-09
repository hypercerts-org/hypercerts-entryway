import type { StoredRow } from "../executor.js";
import { validateCustodyObservation } from "../../plc/custody-observation.js";
import {
  publicRotationKey,
  registryPlcEndpoint,
  validateHistoryOperation,
  validateUnsignedOperation,
} from "../../plc/policy.js";
import {
  assertLeadsToGenesis,
  assertObservation,
  assertOneAccount,
  entriesOf,
} from "./pds-custody-proof.js";
import {
  custodyKey,
  departureSettlementKind,
  object,
  revisionKey,
  unmapped,
  type HostReference,
  type ObservationEntry,
  type OperationGroup,
  type ProofContext,
  type UnreservedDecoder,
} from "./pds-reference-proof.js";

/** These operations call no host, keep no journal and reserve nothing: both
 * read the directory and local storage only. */
function assertNoHostWork(group: OperationGroup): void {
  if (
    group.attempts.length ||
    group.journals.length ||
    group.hostReferences.length ||
    group.moveHistory.length ||
    group.moveOperations.length
  )
    unmapped();
}

/**
 * The update Entryway signed for an account: authorized by Entryway, with no
 * observation behind it, equal to a valid unsigned `plc_operation` stored in
 * the account's custody records, and following an entry in the pre-sign
 * observation's surviving chain that leads back to the genesis.
 */
function assertSignedRelease(
  group: OperationGroup,
  context: ProofContext,
  event: StoredRow<"custody_history">,
  observation: ObservationEntry,
): void {
  const stored = context.custodyByKey.get(custodyKey(event.did, event.cid));
  const released = stored && object(stored.operation);
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    event.operation_id !== group.id ||
    !released
  )
    unmapped();
  let validated: ReturnType<typeof validateUnsignedOperation>;
  try {
    validated = validateUnsignedOperation(released);
  } catch {
    unmapped();
  }
  if (
    typeof validated.prev !== "string" ||
    !observation.observation.snapshot.chain.includes(validated.prev)
  )
    unmapped();
  const previous = context.custodyByKey.get(
    custodyKey(event.did, validated.prev),
  );
  if (!previous) unmapped();
  assertLeadsToGenesis(context, event.did, previous);
}

/**
 * The source identity and endpoints recorded on a departure receipt agree
 * with the effective host revision it names, canonicalized.
 */
function assertSourceMatchesRevision(
  receipt: StoredRow<"account_departures">,
  effective: StoredRow<"pds_host_revisions">,
  context: ProofContext,
): void {
  try {
    const expectedPlcEndpoint = registryPlcEndpoint(
      effective.public_url,
      effective.staged_incoming_migration,
    );
    const expectedRequestOrigin = new URL(effective.internal_url).origin;
    if (
      context.canonicalDid(receipt.source_service_did) !==
        context.canonicalDid(effective.service_did) ||
      context.canonicalEndpoint(receipt.source_plc_endpoint) !==
        context.canonicalEndpoint(expectedPlcEndpoint) ||
      context.canonicalEndpoint(receipt.inactive_request_origin) !==
        context.canonicalEndpoint(expectedRequestOrigin)
    )
      unmapped();
  } catch {
    unmapped();
  }
}

/**
 * A signature for an account's holder. Entryway first observes the account's
 * custody (which may contain prior nullified entries); when the request then
 * succeeds, it signs one update. A refused or abandoned request has at most
 * the observation and no signed update. Nothing is sent to a host, so the
 * operation names none: the account's own row is what names its host.
 */
const plcSign: UnreservedDecoder = {
  references: ({ operation }): HostReference[] => {
    if (
      operation?.kind !== "plc-sign" ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    return [];
  },
  evidence: async (group, context) => {
    assertNoHostWork(group);
    if (group.refreshPending.length) unmapped();
    assertOneAccount(group);
    if (group.observations.length > 1) unmapped();
    const signed = group.history.filter((event) => event.kind === "signed");
    if (signed.length > 1) unmapped();
    // A signature is never given without the custody observed before it.
    if (signed.length && group.observations.length !== 1) unmapped();
    const [observation] = group.observations;
    if (observation)
      assertObservation(group, context, observation, { nullified: "read" });
    for (const event of signed)
      assertSignedRelease(group, context, event, observation!);
    // History is the signed update, if any, plus one event per observed entry.
    if (group.history.length !== signed.length + entriesOf(group)) unmapped();
  },
};

function holdReferences(
  hold: StoredRow<"account_departure_holds">,
  context: ProofContext,
): HostReference[] {
  const revisionLookup = revisionKey(hold.source_host_id, hold.source_revision);
  const sourceRevision = context.revisionsByKey.get(revisionLookup);
  if (!sourceRevision || !context.associated.has(revisionLookup))
    return unmapped();
  return [
    {
      kind: "placement",
      hostId: hold.source_host_id,
      revision: sourceRevision,
    },
  ];
}

function receiptReferences(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
): HostReference[] {
  if (receipt.source_saved_revision > receipt.source_effective_revision)
    return unmapped();
  const effectiveKey = revisionKey(
    receipt.source_host_id,
    receipt.source_effective_revision,
  );
  const savedKey = revisionKey(
    receipt.source_host_id,
    receipt.source_saved_revision,
  );
  const effective = context.revisionsByKey.get(effectiveKey);
  const saved = context.revisionsByKey.get(savedKey);
  if (
    !effective ||
    !saved ||
    !context.associated.has(effectiveKey) ||
    !context.associated.has(savedKey)
  )
    return unmapped();
  const revisions =
    receipt.source_saved_revision === receipt.source_effective_revision
      ? [effective]
      : [effective, saved];
  return revisions.map((revision) => ({
    kind: "retention" as const,
    hostId: receipt.source_host_id,
    revision,
  }));
}

function assertHoldEvidence(
  group: OperationGroup,
  context: ProofContext,
): void {
  const [hold] = group.departureHolds;
  if (
    !hold ||
    group.observations.length > 0 ||
    group.history.length > 0 ||
    group.custody.length > 0 ||
    group.inventories.length > 0 ||
    hold.reason.trim().length === 0 ||
    hold.observed_head_cid === "" ||
    hold.created_at_ms > hold.updated_at_ms
  )
    unmapped();
  const revisionLookup = revisionKey(hold.source_host_id, hold.source_revision);
  if (
    !context.revisionsByKey.has(revisionLookup) ||
    !context.associated.has(revisionLookup)
  )
    unmapped();
  const account = context.accountsByDid.get(hold.did);
  const accountData = account && object(account.data);
  const validStatus =
    account?.status === "active" || account?.status === "deactivated";
  if (
    !account ||
    !accountData ||
    !validStatus ||
    account.pds_id !== hold.source_host_id ||
    account.hosting_generation !== hold.hosting_generation ||
    accountData.status !== account.status ||
    accountData.pdsId !== hold.source_host_id ||
    accountData.pdsRevision !== hold.source_revision
  )
    unmapped();
}

function assertCooperativeProvenance(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
  snapshotChain: readonly string[],
  moveIndex: number,
): void {
  const { did } = receipt;
  if (
    receipt.signing_operation_id === null ||
    receipt.signing_event_id === null ||
    receipt.pre_sign_observation_id === null ||
    receipt.signer_key !== null
  )
    unmapped();
  const signing = context.operationsById.get(receipt.signing_operation_id);
  const release = context.historyById.get(receipt.signing_event_id);
  if (
    signing?.kind !== "plc-sign" ||
    signing.state !== "complete" ||
    signing.pending ||
    release?.kind !== "signed" ||
    release.did !== did ||
    release.cid !== receipt.move_cid ||
    release.operation_id !== signing.id
  )
    unmapped();
  const preSignRow = context.observationsById.get(
    receipt.pre_sign_observation_id,
  );
  if (!preSignRow || preSignRow.did !== did) unmapped();
  let preSign: ReturnType<typeof validateCustodyObservation>;
  try {
    preSign = validateCustodyObservation(object(preSignRow.value));
  } catch {
    unmapped();
  }
  if (
    preSign.id !== preSignRow.id ||
    preSign.did !== did ||
    preSign.operationId !== signing.id ||
    preSign.snapshot.tombstone ||
    preSign.snapshot.headCid !== receipt.predecessor_cid ||
    preSign.snapshot.chain.length !== moveIndex ||
    !preSign.snapshot.chain.every((cid, index) => cid === snapshotChain[index])
  )
    unmapped();
}

function parseCustodyOperation(
  context: ProofContext,
  did: string,
  cid: string,
) {
  const row = context.custodyByKey.get(custodyKey(did, cid));
  if (!row) unmapped();
  try {
    return validateHistoryOperation(object(row.operation));
  } catch {
    unmapped();
  }
}

function assertUserKeySignedProvenance(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
): void {
  if (
    receipt.signing_operation_id !== null ||
    receipt.signing_event_id !== null ||
    receipt.pre_sign_observation_id !== null ||
    typeof receipt.signer_key !== "string" ||
    receipt.signer_key.length === 0
  )
    unmapped();
  try {
    publicRotationKey(receipt.signer_key);
  } catch {
    unmapped();
  }
  const anchorOp = parseCustodyOperation(
    context,
    receipt.did,
    receipt.placement_anchor_cid,
  );
  const predecessorOp = parseCustodyOperation(
    context,
    receipt.did,
    receipt.predecessor_cid,
  );
  const moveOp = parseCustodyOperation(context, receipt.did, receipt.move_cid);
  const genesisManaged = anchorOp.rotationKeys.slice(-2);
  if (
    moveOp.prev !== receipt.predecessor_cid ||
    !predecessorOp.rotationKeys.includes(receipt.signer_key) ||
    genesisManaged.includes(receipt.signer_key) ||
    Object.values(predecessorOp.verificationMethods).includes(
      receipt.signer_key,
    )
  )
    unmapped();
}

function assertReceiptProvenance(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
  snapshotChain: readonly string[],
  moveIndex: number,
): void {
  const { did } = receipt;
  const registration = context.operationsById.get(
    receipt.registration_operation_id,
  );
  const registrationPlacement = context.reservationsByOperation.get(
    receipt.registration_operation_id,
  );
  const anchorSigned = context.signedByKey.get(
    custodyKey(did, receipt.placement_anchor_cid),
  );
  if (
    registration?.kind !== "create" ||
    registration.state !== "complete" ||
    registration.phase !== "complete" ||
    registration.pending ||
    registrationPlacement?.purpose !== "registration" ||
    registrationPlacement.state !== "dispatched" ||
    registrationPlacement.host_id !== receipt.source_host_id ||
    anchorSigned?.operation_id !== registration.id
  )
    unmapped();
  if (receipt.custody_kind === "cooperative-plc-sign") {
    assertCooperativeProvenance(receipt, context, snapshotChain, moveIndex);
    return;
  }
  if (receipt.custody_kind === "user-key-signed") {
    assertUserKeySignedProvenance(receipt, context);
    return;
  }
  unmapped();
}

function assertReceiptEvidence(
  group: OperationGroup,
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
): void {
  assertOneAccount(group);
  const { did } = receipt;
  const effective = context.revisionsByKey.get(
    revisionKey(receipt.source_host_id, receipt.source_effective_revision),
  );
  if (!effective) unmapped();
  assertSourceMatchesRevision(receipt, effective, context);
  const account = context.accountsByDid.get(did);
  const accountData = account && object(account.data);
  if (
    !account ||
    !accountData ||
    account.pds_id !== receipt.source_host_id ||
    account.status !== "departed" ||
    accountData.status !== "departed" ||
    accountData.pdsRevision !== receipt.source_saved_revision ||
    account.hosting_generation !== receipt.hosting_generation
  )
    unmapped();
  const [entry] = group.observations;
  if (group.observations.length !== 1 || !entry) unmapped();
  // A departure is settled on the entries the directory did not nullify, so
  // its observation may hold a superseded branch.
  assertObservation(group, context, entry, { nullified: "read" });
  // History is one observed or nullified event per entry of the observation.
  if (group.history.length !== entriesOf(group)) unmapped();
  const { snapshot } = entry.observation;
  const moveIndex = snapshot.chain.indexOf(receipt.move_cid);
  if (
    entry.row.did !== did ||
    receipt.observation_id !== entry.row.id ||
    receipt.head_before_cid !== snapshot.headCid ||
    receipt.head_after_cid !== snapshot.headCid ||
    moveIndex <= 0 ||
    snapshot.chain[0] !== receipt.placement_anchor_cid ||
    snapshot.chain[moveIndex - 1] !== receipt.predecessor_cid
  )
    unmapped();
  assertReceiptProvenance(receipt, context, snapshot.chain, moveIndex);
}

/**
 * A settled public departure or a persisted D-8 departure hold.
 * - A settled departure receipt names the source host, which keeps the
 *   account's inactive copy: a `retention` reference. Its observation is the
 *   lineage the departure was settled on, and its move is the update a
 *   signature operation of the same account released.
 * - A persisted departure hold names the source host as a `placement`
 *   reference (unreleasable by retention release) and records no observation
 *   or custody history.
 * Both call no host and keep no journal; an attempt that neither settled nor
 * held wrote nothing and names no host.
 */
const departureSettlement: UnreservedDecoder = {
  references: (group, context): HostReference[] => {
    const { operation } = group;
    if (
      operation?.kind !== departureSettlementKind ||
      operation.state !== "complete" ||
      operation.pending
    )
      return unmapped();
    const [hold] = group.departureHolds;
    if (
      group.departureHolds.length === 1 &&
      group.departures.length === 0 &&
      hold
    )
      return holdReferences(hold, context);
    const [receipt] = group.departures;
    if (
      group.departures.length !== 1 ||
      group.departureHolds.length !== 0 ||
      !receipt
    )
      return unmapped();
    return receiptReferences(receipt, context);
  },
  evidence: async (group, context) => {
    assertNoHostWork(group);
    if (group.refreshPending.length) unmapped();
    if (group.departureHolds.length === 1 && group.departures.length === 0) {
      assertHoldEvidence(group, context);
      return;
    }
    const [receipt] = group.departures;
    if (
      group.departures.length !== 1 ||
      group.departureHolds.length !== 0 ||
      !receipt
    )
      unmapped();
    assertReceiptEvidence(group, receipt, context);
  },
};

/** A signature for an account's holder and a settled public departure, by
 * operation kind. */
export const departureOperationDecoders: ReadonlyMap<
  string,
  UnreservedDecoder
> = new Map([
  ["plc-sign", plcSign],
  [departureSettlementKind, departureSettlement],
]);

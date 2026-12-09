import type { StoredRow } from "../executor.js";
import { validateCustodyInventory } from "../../plc/custody.js";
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
  hostRole,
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
  const kind = hostRole(context, receipt.did, receipt.source_host_id);
  return revisions.map((revision) => ({
    kind,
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
  if (
    !account ||
    !accountData ||
    accountData.status !== account.status ||
    hold.hosting_generation < 1 ||
    hold.hosting_generation > account.hosting_generation
  )
    unmapped();
  if (hold.hosting_generation === account.hosting_generation) {
    // Current-generation hold: active, deactivated, or later deleted on the
    // held host. Settled departure and hold cannot coexist on one generation.
    const validCurrentStatus =
      account.status === "active" ||
      account.status === "deactivated" ||
      account.status === "deleted";
    if (
      !validCurrentStatus ||
      account.pds_id !== hold.source_host_id ||
      accountData.pdsId !== hold.source_host_id ||
      accountData.pdsRevision !== hold.source_revision
    )
      unmapped();
    return;
  }
  // Historical hold superseded by a newer hosting generation (for example, an
  // owner-authorized migration): preserve the source-host placement reference
  // without failing unrelated hosts.
  const validHistoricalStatus =
    account.status === "active" ||
    account.status === "deactivated" ||
    account.status === "deleted" ||
    account.status === "departed" ||
    account.status === "provisioning";
  if (!validHistoricalStatus) unmapped();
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

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    unmapped();
  }
}

function canonicalEndpointOrUnmapped(
  context: ProofContext,
  endpoint: string,
): string {
  try {
    return context.canonicalEndpoint(endpoint);
  } catch {
    unmapped();
  }
}

function isManagedInventoryItem(item: {
  purpose: string;
  custodian: string;
}): boolean {
  return (
    item.purpose === "entryway-plc" ||
    item.purpose === "operator-offline" ||
    item.custodian === "entryway" ||
    item.custodian === "operator"
  );
}

function addAccountManagedGenesisKeys(
  target: Set<string>,
  accountData: Record<string, unknown>,
): void {
  if (!Array.isArray(accountData.genesisRotationKeys)) return;
  const keys = accountData.genesisRotationKeys.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  for (const key of keys.slice(-2)) target.add(key);
  const userKey =
    typeof accountData.recoveryKey === "string" &&
    accountData.recoveryKey.length > 0
      ? accountData.recoveryKey
      : null;
  for (const key of keys) {
    if (key !== userKey) target.add(key);
  }
}

function addInventoryManagedKeys(
  target: Set<string>,
  context: ProofContext,
  did: string,
): void {
  for (const row of context.inventories) {
    if (row.did !== did) continue;
    let inventory: ReturnType<typeof validateCustodyInventory>;
    try {
      inventory = validateCustodyInventory(object(row.value));
    } catch {
      unmapped();
    }
    for (const item of inventory.keys) {
      if (isManagedInventoryItem(item)) target.add(item.keyReference);
    }
  }
}

function associatedFleetOrigins(
  context: ProofContext,
  sourcePlcEndpoint: string,
): Set<string> {
  const origins = new Set<string>([originOf(sourcePlcEndpoint)]);
  for (const revision of context.revisions) {
    if (
      !context.associated.has(revisionKey(revision.host_id, revision.revision))
    )
      continue;
    origins.add(originOf(revision.public_url));
    origins.add(originOf(revision.internal_url));
  }
  return origins;
}

function assertPreMoveSourceEndpoint(
  op: ReturnType<typeof parseCustodyOperation>,
  canonicalSource: string,
  context: ProofContext,
): void {
  const service = op.services.atproto_pds;
  if (
    service?.type !== "AtprotoPersonalDataServer" ||
    canonicalEndpointOrUnmapped(context, service.endpoint) !== canonicalSource
  )
    unmapped();
}

function assertPostMoveEndpoint(
  op: ReturnType<typeof parseCustodyOperation>,
  canonicalSource: string,
  managedOrigins: ReadonlySet<string>,
  context: ProofContext,
): void {
  const service = op.services.atproto_pds;
  if (
    service?.type !== "AtprotoPersonalDataServer" ||
    !URL.canParse(service.endpoint)
  )
    unmapped();
  const endpoint = new URL(service.endpoint);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search ||
    managedOrigins.has(endpoint.origin) ||
    canonicalEndpointOrUnmapped(context, service.endpoint) === canonicalSource
  )
    unmapped();
}

function assertPostMoveKeys(
  op: ReturnType<typeof parseCustodyOperation>,
  forbiddenRotationKeys: ReadonlySet<string>,
  forbiddenVerificationKeys: ReadonlySet<string>,
): void {
  if (
    !op.verificationMethods.atproto ||
    Object.values(op.verificationMethods).some((key) =>
      forbiddenVerificationKeys.has(key),
    ) ||
    new Set(op.rotationKeys).size !== op.rotationKeys.length ||
    op.rotationKeys.some((key) => forbiddenRotationKeys.has(key))
  )
    unmapped();
}

function assertUserKeySignedProvenance(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
  snapshotChain: readonly string[],
  moveIndex: number,
  accountData: Record<string, unknown>,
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
  const preMoveOps = snapshotChain
    .slice(0, moveIndex)
    .map((cid) => parseCustodyOperation(context, receipt.did, cid));
  const postMoveOps = snapshotChain
    .slice(moveIndex)
    .map((cid) => parseCustodyOperation(context, receipt.did, cid));
  const anchorOp = preMoveOps[0];
  const predecessorOp = preMoveOps[moveIndex - 1];
  const moveOp = postMoveOps[0];
  if (
    !anchorOp ||
    !predecessorOp ||
    !moveOp ||
    anchorOp.rotationKeys.length < 2 ||
    moveOp.prev !== receipt.predecessor_cid
  )
    unmapped();

  const managedKeys = new Set<string>(anchorOp.rotationKeys.slice(-2));
  addAccountManagedGenesisKeys(managedKeys, accountData);
  addInventoryManagedKeys(managedKeys, context, receipt.did);

  const preMoveVerificationKeys = new Set<string>(
    preMoveOps.flatMap((op) => Object.values(op.verificationMethods)),
  );
  const preMoveRotationKeys = new Set<string>(
    preMoveOps.flatMap((op) => op.rotationKeys),
  );
  if (
    !predecessorOp.rotationKeys.includes(receipt.signer_key) ||
    managedKeys.has(receipt.signer_key) ||
    preMoveVerificationKeys.has(receipt.signer_key)
  )
    unmapped();

  const canonicalSource = canonicalEndpointOrUnmapped(
    context,
    receipt.source_plc_endpoint,
  );
  for (const op of preMoveOps)
    assertPreMoveSourceEndpoint(op, canonicalSource, context);

  const managedOrigins = associatedFleetOrigins(
    context,
    receipt.source_plc_endpoint,
  );
  const keptUserRotationKeys = new Set<string>(
    predecessorOp.rotationKeys.filter(
      (key) => !managedKeys.has(key) && !preMoveVerificationKeys.has(key),
    ),
  );
  const forbiddenRotationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...[...preMoveRotationKeys].filter((key) => !keptUserRotationKeys.has(key)),
  ]);
  const forbiddenVerificationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...preMoveRotationKeys,
  ]);
  for (const op of postMoveOps) {
    assertPostMoveEndpoint(op, canonicalSource, managedOrigins, context);
    assertPostMoveKeys(op, forbiddenRotationKeys, forbiddenVerificationKeys);
  }
}

function assertReceiptProvenance(
  receipt: StoredRow<"account_departures">,
  context: ProofContext,
  snapshotChain: readonly string[],
  moveIndex: number,
  accountData: Record<string, unknown>,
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
    assertUserKeySignedProvenance(
      receipt,
      context,
      snapshotChain,
      moveIndex,
      accountData,
    );
    return;
  }
  unmapped();
}

function assertReceiptAccountState(
  receipt: StoredRow<"account_departures">,
  account: StoredRow<"accounts"> | undefined,
  accountData: Record<string, unknown> | undefined,
): asserts accountData is Record<string, unknown> {
  if (!account || !accountData) unmapped();
  if (account.hosting_generation < receipt.hosting_generation) unmapped();
  if (account.hosting_generation === receipt.hosting_generation) {
    if (
      account.pds_id !== receipt.source_host_id ||
      account.status !== "departed" ||
      accountData.status !== "departed" ||
      accountData.pdsRevision !== receipt.source_saved_revision
    )
      unmapped();
    return;
  }
  if (accountData.status !== account.status) unmapped();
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
  assertReceiptAccountState(receipt, account, accountData);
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
  assertReceiptProvenance(
    receipt,
    context,
    snapshot.chain,
    moveIndex,
    accountData,
  );
}

/**
 * A settled public departure or a persisted departure hold.
 * - A settled departure receipt names its `source_host_id`: `receiptReferences`
 *   emits `placement` when a returning account is re-placed on `source_host_id`
 *   (reclaiming its retained copy) and `retention` otherwise. Its observation
 *   is the lineage the departure was settled on, and its move is either an
 *   update released by a `plc-sign` operation of the same account
 *   (`cooperative-plc-sign`) or an external move signed by an attributed user
 *   rotation key (`user-key-signed`) that leaves the managed fleet and retires
 *   all managed and pre-move verification keys.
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

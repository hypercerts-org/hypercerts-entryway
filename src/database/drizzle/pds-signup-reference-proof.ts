import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { registryProtectedResource } from "../../pds/registry-resource.js";
import { canonicalJson } from "../../plc/canonical.js";
import {
  assertOperationsDecoded,
  custodyKey,
  encodedDate,
  isRecord,
  object,
  only,
  revisionKey,
  unmapped,
  type DecoderRegistry,
  type HostReference,
  type ObservationEntry,
  type OperationDecoder,
  type ProofContext,
  type Reservation,
  type ReservedGroup,
} from "./pds-reference-proof.js";
import { accountOperationDecoders } from "./pds-account-operation-proof.js";

type CustodyEvent = StoredRow<"custody_history">;

const attemptMethods = new Map([
  ["reserve-signing-key", "com.atproto.server.reserveSigningKey"],
  ["create-account", "com.atproto.server.createAccount"],
]);

/** The reservation's host revision is an associated, non-staged stock revision. */
function associatedRevision(context: ProofContext, reservation: Reservation) {
  const { canonicalEndpoint } = context;
  const key = revisionKey(reservation.host_id, reservation.revision);
  const revision = context.revisionsByKey.get(key);
  if (
    !revision ||
    !context.associated.has(key) ||
    revision.staged_incoming_migration ||
    canonicalEndpoint(revision.public_url) !==
      canonicalEndpoint(reservation.public_target) ||
    canonicalEndpoint(revision.internal_url) !==
      canonicalEndpoint(reservation.target)
  )
    unmapped();
  return revision;
}

/** A registration reservation, dispatched, on an associated stock revision. */
function signupPlacement(
  { reservation }: ReservedGroup,
  context: ProofContext,
): HostReference[] {
  if (
    reservation.purpose !== "registration" ||
    reservation.state !== "dispatched"
  )
    unmapped();
  return [
    {
      kind: "placement",
      hostId: reservation.host_id,
      revision: associatedRevision(context, reservation),
    },
  ];
}

function assertTargetSteps(reservation: Reservation): void {
  let steps: unknown;
  try {
    steps = JSON.parse(reservation.target_steps);
  } catch {
    unmapped();
  }
  if (
    !Array.isArray(steps) ||
    steps.length !== 2 ||
    !steps.includes("create-account") ||
    !steps.includes("reserve-signing-key")
  )
    unmapped();
}

function assertCompletedOperation(group: ReservedGroup): void {
  const { operation, reservation } = group;
  if (
    !operation ||
    operation.kind !== "create" ||
    operation.state !== "complete" ||
    operation.phase !== "complete" ||
    operation.pending
  )
    unmapped();
  const linked = group.attempts;
  if (
    !linked.some((attempt) => attempt.step === "reserve-signing-key") ||
    !linked.some((attempt) => attempt.step === "create-account") ||
    !linked.some((attempt) => attempt.id === reservation.first_attempt_id)
  )
    unmapped();
  for (const attempt of linked) {
    const expectedMethod = attemptMethods.get(attempt.step);
    if (
      !expectedMethod ||
      attempt.method !== expectedMethod ||
      attempt.state !== "acknowledged" ||
      ![reservation.target, reservation.public_target].includes(attempt.target)
    )
      unmapped();
  }
}

function assertSignupOperation(group: ReservedGroup): void {
  assertTargetSteps(group.reservation);
  assertCompletedOperation(group);
}

function assertRegistrationIdentity(identity: unknown): void {
  if (!isRecord(identity)) unmapped();
  if (
    !only(identity, ["kind", "userId", "email"]) ||
    identity.kind !== "better-auth" ||
    typeof identity.userId !== "string" ||
    typeof identity.email !== "string"
  )
    unmapped();
}

/** The one completed create journal of the operation; returns its account. */
function assertJournal(group: ReservedGroup, context: ProofContext): string {
  const [entry] = group.journals;
  if (group.journals.length !== 1 || !entry) return unmapped();
  const { row, value } = entry;
  if (
    !only(value, [
      "id",
      "did",
      "kind",
      "phase",
      "at",
      "registrationIdentity",
      "authorityOperationId",
    ]) ||
    value.kind !== "create" ||
    value.phase !== "complete" ||
    !encodedDate(value.at) ||
    typeof value.did !== "string" ||
    row.key !== `create:${value.did}` ||
    value.id !== row.key ||
    typeof value.authorityOperationId !== "string" ||
    !context.accountsByDid.has(value.did)
  )
    return unmapped();
  if (value.registrationIdentity !== undefined)
    assertRegistrationIdentity(value.registrationIdentity);
  return value.did;
}

function assertReferenceMatches(
  reference: Record<string, unknown>,
  operationId: string,
  did: string,
  reservation: Reservation,
  account: StoredRow<"accounts">,
): Record<string, unknown> {
  const data = object(account.data);
  if (
    !only(reference, [
      "operationId",
      "did",
      "hostId",
      "revision",
      "publicTarget",
      "internalTarget",
      "signedGenesis",
    ]) ||
    reference.operationId !== operationId ||
    reference.did !== did ||
    reference.hostId !== reservation.host_id ||
    reference.revision !== reservation.revision ||
    reference.publicTarget !== reservation.public_target ||
    reference.internalTarget !== reservation.target ||
    account.pds_id !== reservation.host_id ||
    data.did !== did ||
    data.pdsId !== reservation.host_id ||
    data.pdsRevision !== reservation.revision ||
    data.pdsUrl !== reservation.public_target
  )
    unmapped();
  return data;
}

async function parseSignedGenesis(signedGenesis: unknown, did: string) {
  try {
    const genesis = plc.def.operation.parse(signedGenesis);
    await plc.assureValidOp(genesis);
    if ((await plc.didForCreateOp(genesis)) !== did) unmapped();
    await plc.assureValidSig(genesis.rotationKeys, genesis);
    return genesis;
  } catch {
    return unmapped();
  }
}

async function assertHostReference(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
): Promise<void> {
  const [entry] = group.hostReferences;
  const account = context.accountsByDid.get(did);
  if (
    group.hostReferences.length !== 1 ||
    !entry ||
    !account ||
    entry.row.key !== did
  )
    return unmapped();
  const reference = entry.value;
  const data = assertReferenceMatches(
    reference,
    group.id,
    did,
    group.reservation,
    account,
  );
  const genesis = await parseSignedGenesis(reference.signedGenesis, did);
  const cid = String(await cidForCbor(genesis));
  const hasSignedEvent = group.history.some(
    (event) =>
      event.kind === "signed" && event.did === did && event.cid === cid,
  );
  const stored = context.custodyByKey.get(custodyKey(did, cid));
  const { sig: _signature, ...facts } = genesis;
  if (
    !hasSignedEvent ||
    !stored ||
    canonicalJson(facts) !== stored.operation ||
    (data.op !== undefined && canonicalJson(data.op) !== canonicalJson(genesis))
  )
    unmapped();
}

function assertSignedEvent(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
  event: CustodyEvent,
): void {
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    !event.operation_id ||
    did !== event.did
  )
    unmapped();
  const record = context.custodyByKey.get(custodyKey(event.did, event.cid));
  if (!record) unmapped();
  const facts = object(record.operation);
  if (facts.prev !== null || !isRecord(facts.services)) unmapped();
  const pds = facts.services.atproto_pds;
  if (
    !isRecord(pds) ||
    pds.endpoint !==
      registryProtectedResource(group.reservation.public_target, false)
  )
    unmapped();
}

/** Exactly one signed genesis, and its custody record is the operation's only one. */
function assertSignedHistory(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
): CustodyEvent[] {
  const signed = group.history.filter((event) => event.kind === "signed");
  for (const event of signed) assertSignedEvent(group, context, did, event);
  if (signed.length !== 1 || group.custody.length !== signed.length) unmapped();
  return signed;
}

function assertObservation(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
  signed: CustodyEvent[],
  { row, observation }: ObservationEntry,
): void {
  const [entry] = observation.entries;
  if (
    observation.id !== row.id ||
    observation.did !== row.did ||
    observation.directory !== row.directory ||
    !observation.operationId ||
    did !== row.did ||
    observation.entries.length !== 1 ||
    !entry ||
    entry.nullified ||
    observation.snapshot.tombstone
  )
    unmapped();
  const hasSignedEvent = signed.some(
    (event) =>
      event.did === row.did &&
      event.cid === entry.cid &&
      event.operation_id === observation.operationId,
  );
  const record = context.custodyByKey.get(custodyKey(row.did, entry.cid));
  if (
    !hasSignedEvent ||
    !record ||
    canonicalJson(entry.operation) !== record.operation
  )
    unmapped();
  const observed = group.history.filter(
    (event) => event.supporting_observation_id === row.id,
  );
  if (
    observed.length !== 1 ||
    observed[0]?.kind !== "observed" ||
    observed[0].provenance !== "directory-observed-publication" ||
    observed[0].did !== row.did ||
    observed[0].cid !== entry.cid ||
    observed[0].operation_id !== observation.operationId
  )
    unmapped();
}

async function assertSignupEvidence(
  group: ReservedGroup,
  context: ProofContext,
): Promise<void> {
  const did = assertJournal(group, context);
  await assertHostReference(group, context, did);
  const signed = assertSignedHistory(group, context, did);
  for (const entry of group.observations)
    assertObservation(group, context, did, signed, entry);
  // History is the signed genesis plus one observed event per observation.
  if (group.history.length !== signed.length + group.observations.length)
    unmapped();
  for (const { row, value } of group.refreshPending)
    if (
      !only(value, ["error", "operationId"]) ||
      value.error !== "CustodyEvidenceUnavailable" ||
      row.key !== did
    )
      unmapped();
}

const signupDecoder: OperationDecoder = {
  placement: signupPlacement,
  operation: assertSignupOperation,
  evidence: assertSignupEvidence,
};

/**
 * A completed registration is decoded by its reservation. Status changes and
 * deletions reserve nothing, so they are decoded by their kind.
 */
const decoders: DecoderRegistry = {
  byKind: new Map([["create", signupDecoder]]),
  unreservedByKind: accountOperationDecoders,
  undecoded: {
    placement: signupPlacement,
    operation: unmapped,
    evidence: unmapped,
  },
};

/** Decode only the completed registration shape; everything else remains blocked. */
export async function assertCompletedSignupReferences(
  db: DatabaseExecutor,
  candidateId: string,
  candidateDids: Set<string>,
  candidateEndpoints: Set<string>,
  canonicalDid: (value: string) => string,
  canonicalEndpoint: (value: string) => string,
): Promise<void> {
  await assertOperationsDecoded(
    db,
    {
      id: candidateId,
      dids: candidateDids,
      endpoints: candidateEndpoints,
      canonicalDid,
      canonicalEndpoint,
    },
    decoders,
  );
}

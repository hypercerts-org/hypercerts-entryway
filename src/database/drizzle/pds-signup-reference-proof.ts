import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { registryProtectedResource } from "../../pds/registry-resource.js";
import { canonicalJson } from "../../plc/canonical.js";
import {
  assertOperationsDecoded,
  associatedRevision,
  custodyKey,
  encodedDate,
  isRecord,
  managedMoveKind,
  object,
  only,
  unmapped,
  type DecoderRegistry,
  type HostReference,
  type ObservationEntry,
  type OperationDecoder,
  type ProofContext,
  type ReferenceKind,
  type Reservation,
  type ReservedGroup,
} from "./pds-reference-proof.js";
import { accountOperationDecoders } from "./pds-account-operation-proof.js";
import { moveDecoder, refusedMove } from "./pds-move-reference-proof.js";
import { standaloneKeyDecoder } from "./pds-standalone-key-proof.js";
import {
  assertAccountPlaced,
  assertObservation,
  assertRefreshPending,
  custodyOperationDecoders,
  hostRole,
} from "./pds-custody-proof.js";
import { departureOperationDecoders } from "./pds-departure-proof.js";

type CustodyEvent = StoredRow<"custody_history">;

const attemptMethods = new Map([
  ["reserve-signing-key", "com.atproto.server.reserveSigningKey"],
  ["reserve-kem-key", "com.atproto.server.reserveKemKey"],
  ["create-account", "com.atproto.server.createAccount"],
]);

/** A registration reservation on an associated stock revision: dispatched,
 * or released by a refusal that sent nothing to the host. */
function signupPlacement(
  { reservation, journals }: ReservedGroup,
  context: ProofContext,
): HostReference[] {
  if (reservation.purpose !== "registration") unmapped();
  if (reservation.state === "released")
    return [
      {
        kind: "history" as const,
        hostId: reservation.host_id,
        revision: associatedRevision(context, reservation),
      },
    ];
  if (reservation.state !== "dispatched") unmapped();
  return [
    {
      kind: hostRole(context, journals[0]?.value.did, reservation.host_id),
      hostId: reservation.host_id,
      revision: associatedRevision(context, reservation),
    },
  ];
}

function assertTargetSteps(reservation: Reservation): boolean {
  let steps: unknown;
  try {
    steps = JSON.parse(reservation.target_steps);
  } catch {
    return unmapped();
  }
  if (!Array.isArray(steps) || !steps.every((step) => typeof step === "string"))
    return unmapped();
  const unique = new Set(steps);
  if (
    unique.size !== steps.length ||
    !unique.has("create-account") ||
    !unique.has("reserve-signing-key")
  )
    return unmapped();
  if (steps.length === 2) return false;
  if (steps.length === 3 && unique.has("reserve-kem-key")) return true;
  return unmapped();
}

function assertCompletedOperation(
  group: ReservedGroup,
  expectsKemKey: boolean,
): void {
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
  const hasKemAttempt = linked.some(
    (attempt) => attempt.step === "reserve-kem-key",
  );
  if (
    !linked.some((attempt) => attempt.step === "reserve-signing-key") ||
    !linked.some((attempt) => attempt.step === "create-account") ||
    !linked.some((attempt) => attempt.id === reservation.first_attempt_id) ||
    hasKemAttempt !== expectsKemKey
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

/** The operation of a signup refused at its first dispatch: complete, with
 * no attempt and no first attempt on the reservation. */
function assertRefusedOperation({
  operation,
  reservation,
  attempts,
}: ReservedGroup): void {
  if (
    !operation ||
    operation.kind !== "create" ||
    operation.state !== "complete" ||
    operation.phase !== "placement-refused" ||
    operation.pending ||
    attempts.length !== 0 ||
    reservation.first_attempt_id !== null
  )
    unmapped();
}

/** The refusal wrote nothing: no journal, host reference or custody row. */
function assertRefusalLeftNothing(group: ReservedGroup): void {
  if (
    [
      group.journals,
      group.hostReferences,
      group.history,
      group.custody,
      group.observations,
      group.inventories,
      group.refreshPending,
    ].some((rows) => rows.length !== 0)
  )
    unmapped();
}

function assertSignupOperation(group: ReservedGroup): void {
  const expectsKemKey = assertTargetSteps(group.reservation);
  if (group.reservation.state === "released") assertRefusedOperation(group);
  else assertCompletedOperation(group, expectsKemKey);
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
): void {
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
    reference.internalTarget !== reservation.target
  )
    unmapped();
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

function parseKemAttemptResult(raw: string | null): string | null {
  if (typeof raw !== "string") return unmapped();
  const parsed = object(raw);
  if (
    !only(parsed, ["kemKey"]) ||
    (parsed.kemKey !== null && typeof parsed.kemKey !== "string")
  )
    return unmapped();
  return parsed.kemKey;
}

function assertRetiredKemAttempt(raw: string | null): void {
  if (typeof raw !== "string") unmapped();
  const parsed = object(raw);
  if (!only(parsed, ["recovery"]) || parsed.recovery !== "replay-safe")
    unmapped();
}

function assertKemAttemptMatchesGenesis(
  group: ReservedGroup,
  genesis: plc.Operation,
): void {
  if (!assertTargetSteps(group.reservation)) return;
  const kemAttempts = group.attempts
    .filter((attempt) => attempt.step === "reserve-kem-key")
    .sort(
      (a, b) =>
        a.created_at - b.created_at ||
        Number(a.id > b.id) - Number(a.id < b.id),
    );
  const finalAttempt = kemAttempts.at(-1);
  if (!finalAttempt) unmapped();
  for (const prior of kemAttempts.slice(0, -1))
    assertRetiredKemAttempt(prior.result);
  if (
    (genesis.verificationMethods.atproto_kem ?? null) !==
    parseKemAttemptResult(finalAttempt.result)
  )
    unmapped();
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
  assertReferenceMatches(reference, group.id, did, group.reservation);
  assertAccountPlaced(context, did);
  const data = object(account.data);
  const genesis = await parseSignedGenesis(reference.signedGenesis, did);
  assertKemAttemptMatchesGenesis(group, genesis);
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

/**
 * The signup's observation: the shared observation check, and one entry only,
 * which is the signed genesis.
 */
function assertGenesisObservation(
  group: ReservedGroup,
  context: ProofContext,
  did: string,
  signed: CustodyEvent[],
  entry: ObservationEntry,
): void {
  assertObservation(group, context, entry);
  const [first] = entry.observation.entries;
  if (
    did !== entry.row.did ||
    entry.observation.entries.length !== 1 ||
    !first ||
    !signed.some(
      (event) =>
        event.did === entry.row.did &&
        event.cid === first.cid &&
        event.operation_id === entry.observation.operationId,
    )
  )
    unmapped();
}

async function assertSignupEvidence(
  group: ReservedGroup,
  context: ProofContext,
): Promise<void> {
  if (group.reservation.state === "released")
    return assertRefusalLeftNothing(group);
  const did = assertJournal(group, context);
  await assertHostReference(group, context, did);
  const signed = assertSignedHistory(group, context, did);
  for (const entry of group.observations)
    assertGenesisObservation(group, context, did, signed, entry);
  // History is the signed genesis plus one observed event per observation.
  if (group.history.length !== signed.length + group.observations.length)
    unmapped();
  for (const entry of group.refreshPending) {
    if (entry.row.key !== did) unmapped();
    assertRefreshPending(entry);
  }
}

export const signupDecoder: OperationDecoder = {
  placement: signupPlacement,
  operation: assertSignupOperation,
  evidence: assertSignupEvidence,
};

/**
 * A completed registration or managed move is decoded by its reservation. A
 * move the destination refused at admission, status changes, deletions, handle
 * changes, custody refreshes, signatures for an account's holder and settled
 * public departures reserve nothing, so they are decoded by their kind.
 */
const decoders: DecoderRegistry = {
  byKind: new Map([
    ["create", signupDecoder],
    [managedMoveKind, moveDecoder],
    ["unbound-key", standaloneKeyDecoder],
  ]),
  unreservedByKind: new Map([
    ...accountOperationDecoders,
    ...custodyOperationDecoders,
    ...departureOperationDecoders,
    [managedMoveKind, refusedMove],
  ]),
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
  refusing?: ReadonlySet<ReferenceKind>,
): Promise<void> {
  await assertOperationsDecoded(
    db,
    {
      id: candidateId,
      dids: candidateDids,
      endpoints: candidateEndpoints,
      canonicalDid,
      canonicalEndpoint,
      refusing,
    },
    decoders,
  );
}

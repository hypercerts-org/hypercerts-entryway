import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { registryProtectedResource } from "../../pds/registry-resource.js";
import { validateCustodyObservation } from "../../plc/custody-observation.js";
import { validateCustodyInventory } from "../../plc/custody.js";
import { canonicalJson } from "../../plc/canonical.js";

type Rows<K extends Parameters<DatabaseExecutor["read"]>[0]> = StoredRow<K>[];
type Reservation = StoredRow<"pds_placement_reservations">;
type Candidate = {
  id: string;
  dids: Set<string>;
  endpoints: Set<string>;
  canonicalDid: (value: string) => string;
  canonicalEndpoint: (value: string) => string;
};
type Evidence = {
  reservations: Rows<"pds_placement_reservations">;
  operations: Rows<"authority_operations">;
  attempts: Rows<"external_operation_attempts">;
  admissions: Rows<"operation_admissions">;
  history: Rows<"custody_history">;
  custody: Rows<"custody_operations">;
  observations: Rows<"custody_observations">;
  inventories: Rows<"migration_custody_inventory">;
  states: Rows<"key_value_state">;
  accounts: Rows<"accounts">;
  revisions: Rows<"pds_host_revisions">;
  associations: Rows<"pds_host_enrollment_events">;
};
type Indexes = {
  revisionsByKey: Map<string, StoredRow<"pds_host_revisions">>;
  associated: Set<string>;
  accountsByDid: Map<string, StoredRow<"accounts">>;
  operationsById: Map<string, StoredRow<"authority_operations">>;
  attemptsByOperation: Map<string, Rows<"external_operation_attempts">>;
  custodyByKey: Map<string, StoredRow<"custody_operations">>;
  byOperation: Map<string, Reservation>;
};
type ProofContext = Evidence & Indexes;

const revisionKey = (host: string, revision: number) =>
  JSON.stringify([host, revision]);
const custodyKey = (did: string, cid: string) => JSON.stringify([did, cid]);
const attemptMethods = new Map([
  ["reserve-signing-key", "com.atproto.server.reserveSigningKey"],
  ["create-account", "com.atproto.server.createAccount"],
]);

function unmapped(): never {
  throw new Error("PdsEnrollmentReferencesUnmapped");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function object(value: string): Record<string, unknown> {
  try {
    const result: unknown = JSON.parse(value);
    if (isRecord(result)) return result;
  } catch {
    /* Invalid records are not evidence. */
  }
  return unmapped();
}
function only(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}
function encodedDate(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    only(value, ["$date"]) &&
    typeof value.$date === "string" &&
    Number.isFinite(Date.parse(value.$date))
  );
}

async function readEvidence(db: DatabaseExecutor): Promise<Evidence> {
  // Sequential on purpose: the proof reads one transaction snapshot in a fixed order.
  const reservations = await db.read("pds_placement_reservations");
  const operations = await db.read("authority_operations");
  const attempts = await db.read("external_operation_attempts");
  const admissions = await db.read("operation_admissions");
  const history = await db.read("custody_history");
  const custody = await db.read("custody_operations");
  const observations = await db.read("custody_observations");
  const inventories = await db.read("migration_custody_inventory");
  const states = await db.read("key_value_state");
  const accounts = await db.read("accounts");
  const revisions = await db.read("pds_host_revisions");
  const associations = await db.read("pds_host_enrollment_events");
  return {
    reservations,
    operations,
    attempts,
    admissions,
    history,
    custody,
    observations,
    inventories,
    states,
    accounts,
    revisions,
    associations,
  };
}

function indexEvidence(evidence: Evidence): Indexes {
  const attemptsByOperation = new Map<string, Evidence["attempts"]>();
  for (const attempt of evidence.attempts) {
    const list = attemptsByOperation.get(attempt.operation_id) ?? [];
    list.push(attempt);
    attemptsByOperation.set(attempt.operation_id, list);
  }
  return {
    revisionsByKey: new Map(
      evidence.revisions.map((row) => [
        revisionKey(row.host_id, row.revision),
        row,
      ]),
    ),
    associated: new Set(
      evidence.associations
        .filter((row) => row.kind === "associate" || row.kind === "promote")
        .map((row) => revisionKey(row.host_id, row.revision)),
    ),
    accountsByDid: new Map(evidence.accounts.map((row) => [row.did, row])),
    operationsById: new Map(evidence.operations.map((row) => [row.id, row])),
    attemptsByOperation,
    custodyByKey: new Map(
      evidence.custody.map((row) => [custodyKey(row.did, row.cid), row]),
    ),
    byOperation: new Map(
      evidence.reservations.map((row) => [row.operation_id, row]),
    ),
  };
}

/** The reservation's host revision is an associated, non-staged stock revision. */
function associatedRevision(
  context: ProofContext,
  reservation: Reservation,
  candidate: Candidate,
) {
  const key = revisionKey(reservation.host_id, reservation.revision);
  const revision = context.revisionsByKey.get(key);
  if (
    !revision ||
    !context.associated.has(key) ||
    revision.staged_incoming_migration ||
    candidate.canonicalEndpoint(revision.public_url) !==
      candidate.canonicalEndpoint(reservation.public_target) ||
    candidate.canonicalEndpoint(revision.internal_url) !==
      candidate.canonicalEndpoint(reservation.target)
  )
    unmapped();
  return revision;
}

function referencesCandidate(
  reservation: Reservation,
  revision: StoredRow<"pds_host_revisions">,
  candidate: Candidate,
): boolean {
  return (
    reservation.host_id === candidate.id ||
    candidate.dids.has(candidate.canonicalDid(revision.service_did)) ||
    candidate.endpoints.has(candidate.canonicalEndpoint(revision.public_url)) ||
    candidate.endpoints.has(candidate.canonicalEndpoint(revision.internal_url))
  );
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

function assertCompletedOperation(
  context: ProofContext,
  reservation: Reservation,
): void {
  const operation = context.operationsById.get(reservation.operation_id);
  if (
    !operation ||
    operation.kind !== "create" ||
    operation.state !== "complete" ||
    operation.phase !== "complete" ||
    operation.pending
  )
    unmapped();
  const linked = context.attemptsByOperation.get(operation.id) ?? [];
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

function assertReservations(context: ProofContext, candidate: Candidate): void {
  const { reservations, operations, byOperation } = context;
  if (
    byOperation.size !== reservations.length ||
    operations.length !== reservations.length
  )
    unmapped();
  for (const reservation of reservations) {
    if (
      reservation.purpose !== "registration" ||
      reservation.state !== "dispatched"
    )
      unmapped();
    const revision = associatedRevision(context, reservation, candidate);
    if (referencesCandidate(reservation, revision, candidate))
      throw new Error("PdsEnrollmentReferencesExist");
    assertTargetSteps(reservation);
    assertCompletedOperation(context, reservation);
  }
  if (
    context.attempts.some(
      (attempt) => !byOperation.has(attempt.operation_id),
    ) ||
    context.admissions.length !== 0
  )
    unmapped();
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

/** One completed create journal per reservation, keyed by authority operation. */
function mapJournals(context: ProofContext): Map<string, string> {
  const journals = new Map<string, string>();
  for (const row of context.states.filter(
    (entry) => entry.namespace === "operations",
  )) {
    const value = object(row.value);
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
      !context.byOperation.has(value.authorityOperationId) ||
      !context.accountsByDid.has(value.did) ||
      journals.has(value.authorityOperationId)
    )
      unmapped();
    if (value.registrationIdentity !== undefined)
      assertRegistrationIdentity(value.registrationIdentity);
    journals.set(value.authorityOperationId, value.did);
  }
  if (journals.size !== context.reservations.length) unmapped();
  return journals;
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

async function assertHostReferences(
  context: ProofContext,
  journals: Map<string, string>,
): Promise<void> {
  const references = context.states.filter(
    (entry) => entry.namespace === "registration:host-references",
  );
  if (references.length !== context.reservations.length) unmapped();
  const referencesByDid = new Map(
    references.map((entry) => [entry.key, entry]),
  );
  for (const [operationId, did] of journals) {
    const reservation = context.byOperation.get(operationId);
    const account = context.accountsByDid.get(did);
    const row = referencesByDid.get(did);
    if (!reservation || !account || !row) unmapped();
    const reference = object(row.value);
    const data = assertReferenceMatches(
      reference,
      operationId,
      did,
      reservation,
      account,
    );
    const genesis = await parseSignedGenesis(reference.signedGenesis, did);
    const cid = String(await cidForCbor(genesis));
    const hasSignedEvent = context.history.some(
      (event) =>
        event.operation_id === operationId &&
        event.kind === "signed" &&
        event.did === did &&
        event.cid === cid,
    );
    const stored = context.custodyByKey.get(custodyKey(did, cid));
    const { sig: _signature, ...facts } = genesis;
    if (
      !hasSignedEvent ||
      !stored ||
      canonicalJson(facts) !== stored.operation ||
      (data.op !== undefined &&
        canonicalJson(data.op) !== canonicalJson(genesis))
    )
      unmapped();
  }
}

function assertSignedEvent(
  context: ProofContext,
  journals: Map<string, string>,
  event: StoredRow<"custody_history">,
): void {
  if (
    event.provenance !== "entryway-authorized" ||
    event.supporting_observation_id !== null ||
    !event.operation_id ||
    journals.get(event.operation_id) !== event.did
  )
    unmapped();
  const reservation = context.byOperation.get(event.operation_id);
  const record = context.custodyByKey.get(custodyKey(event.did, event.cid));
  if (!reservation || !record) unmapped();
  const facts = object(record.operation);
  if (facts.prev !== null || !isRecord(facts.services)) unmapped();
  const pds = facts.services.atproto_pds;
  if (
    !isRecord(pds) ||
    pds.endpoint !== registryProtectedResource(reservation.public_target, false)
  )
    unmapped();
}

function assertSignedHistory(
  context: ProofContext,
  journals: Map<string, string>,
): Evidence["history"] {
  const { history, reservations, custody } = context;
  const signed = history.filter((event) => event.kind === "signed");
  for (const event of signed) assertSignedEvent(context, journals, event);
  if (
    signed.length !== reservations.length ||
    reservations.some(
      (reservation) =>
        signed.filter(
          (event) => event.operation_id === reservation.operation_id,
        ).length !== 1,
    ) ||
    custody.length !== signed.length ||
    custody.some(
      (row) =>
        !history.some(
          (event) => event.did === row.did && event.cid === row.cid,
        ),
    )
  )
    unmapped();
  return signed;
}

function parseObservation(row: StoredRow<"custody_observations">) {
  try {
    return validateCustodyObservation(object(row.value));
  } catch {
    return unmapped();
  }
}

function assertObservation(
  context: ProofContext,
  journals: Map<string, string>,
  signed: Evidence["history"],
  row: StoredRow<"custody_observations">,
): void {
  const observation = parseObservation(row);
  const [entry] = observation.entries;
  if (
    observation.id !== row.id ||
    observation.did !== row.did ||
    observation.directory !== row.directory ||
    !observation.operationId ||
    journals.get(observation.operationId) !== row.did ||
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
  const observed = context.history.filter(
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

function assertInventories(context: ProofContext): void {
  for (const row of context.inventories) {
    let inventory;
    try {
      inventory = validateCustodyInventory(object(row.value));
    } catch {
      unmapped();
    }
    if (inventory.did !== row.did || !inventory.observation) unmapped();
    const observed = context.observations.find(
      (item) =>
        item.id === inventory.observation?.eventId && item.did === row.did,
    );
    if (
      !observed ||
      canonicalJson(
        validateCustodyObservation(object(observed.value)).snapshot,
      ) !== canonicalJson(inventory.observation)
    )
      unmapped();
  }
  if (
    context.observations.some(
      (row) => !context.inventories.some((item) => item.did === row.did),
    )
  )
    unmapped();
}

type StateRow = StoredRow<"key_value_state">;
type StateShape = (
  value: Record<string, unknown>,
  row: StateRow,
  context: ProofContext,
  journals: Map<string, string>,
) => boolean;
const allStrings = (value: Record<string, unknown>, keys: string[]) =>
  keys.every((key) => typeof value[key] === "string");

/** Structure of each unrelated state namespace a completed registration leaves. */
const stateShapes: Record<string, StateShape> = {
  browser: (value) =>
    only(value, ["csrf", "createdAt"]) &&
    typeof value.csrf === "string" &&
    encodedDate(value.createdAt),
  "auth-flows": (value, row) =>
    only(value, ["id", "deviceId", "createdAt"]) &&
    value.id === row.key &&
    typeof value.deviceId === "string" &&
    encodedDate(value.createdAt),
  "oauth:devices": (value) =>
    only(value, ["ipAddress", "lastSeenAt", "sessionId", "userAgent"]) &&
    allStrings(value, ["sessionId", "ipAddress", "userAgent"]) &&
    encodedDate(value.lastSeenAt),
  "oauth:device-accounts": (value, row, context) =>
    only(value, [
      "createdAt",
      "updatedAt",
      "deviceId",
      "did",
      "membershipId",
    ]) &&
    typeof value.did === "string" &&
    typeof value.deviceId === "string" &&
    typeof value.membershipId === "string" &&
    encodedDate(value.createdAt) &&
    encodedDate(value.updatedAt) &&
    row.key === `${value.deviceId}/${value.did}` &&
    context.accountsByDid.has(value.did),
  "custody:refresh-pending": (value, row, _context, journals) =>
    only(value, ["error", "operationId"]) &&
    value.error === "CustodyEvidenceUnavailable" &&
    typeof value.operationId === "string" &&
    journals.get(value.operationId) === row.key,
};

function assertOtpLimit(row: StateRow): void {
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    unmapped();
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    unmapped();
}

function assertOtherState(
  context: ProofContext,
  journals: Map<string, string>,
): void {
  for (const row of context.states) {
    if (["operations", "registration:host-references"].includes(row.namespace))
      continue;
    if (row.namespace === "otp-limits") {
      assertOtpLimit(row);
      continue;
    }
    const value = object(row.value);
    const shape = Object.hasOwn(stateShapes, row.namespace)
      ? stateShapes[row.namespace]
      : undefined;
    if (!shape?.(value, row, context, journals)) unmapped();
  }
}

/** Decode only the completed registration shape; everything else remains blocked. */
export async function assertCompletedSignupReferences(
  db: DatabaseExecutor,
  candidateId: string,
  candidateDids: Set<string>,
  candidateEndpoints: Set<string>,
  canonicalDid: (value: string) => string,
  canonicalEndpoint: (value: string) => string,
): Promise<void> {
  const evidence = await readEvidence(db);
  const context: ProofContext = { ...evidence, ...indexEvidence(evidence) };
  assertReservations(context, {
    id: candidateId,
    dids: candidateDids,
    endpoints: candidateEndpoints,
    canonicalDid,
    canonicalEndpoint,
  });
  const journals = mapJournals(context);
  await assertHostReferences(context, journals);
  const signed = assertSignedHistory(context, journals);
  for (const row of context.observations)
    assertObservation(context, journals, signed, row);
  if (context.history.length !== signed.length + context.observations.length)
    unmapped();
  assertInventories(context);
  assertOtherState(context, journals);
}

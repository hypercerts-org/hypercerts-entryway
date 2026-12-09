import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { canonicalJson } from "../../plc/canonical.js";
import {
  validateChainPredecessor,
  validateCustodyObservation,
} from "../../plc/custody-observation.js";
import {
  registryPlcEndpoint,
  validateHistoryOperation,
  validateUnsignedOperation,
} from "../../plc/policy.js";
import type { AuthorityDatabase } from "../connection.js";
import type {
  CooperativeDepartureCustody,
  DepartureCustody,
  DepartureEvidence,
  ReadonlyDepartureExpectation,
  UserKeySignedDepartureCustody,
} from "./account-departure.js";
import {
  recordValue,
  requireQualification,
  UnqualifiedDeparture,
} from "./account-departure-expectation.js";

const identity = z.string().min(1);
const clock = z.number().int().nonnegative();
const positive = z.number().int().positive();

const cooperativeCustodySchema = z.strictObject({
  kind: z.literal("cooperative-plc-sign"),
  registrationOperationId: identity,
  placementAnchorCid: identity,
  signingEventId: identity,
  signingOperationId: identity,
  preSignObservationId: identity,
  predecessorCid: identity,
  moveCid: identity,
  observation: z.unknown(),
});

const userKeySignedCustodySchema = z.strictObject({
  kind: z.literal("user-key-signed"),
  registrationOperationId: identity,
  placementAnchorCid: identity,
  predecessorCid: identity,
  moveCid: identity,
  signedMove: z.unknown(),
  observation: z.unknown(),
});

const evidenceSchema = z.strictObject({
  did: identity,
  hostingGeneration: positive,
  custody: z.discriminatedUnion("kind", [
    cooperativeCustodySchema,
    userKeySignedCustodySchema,
  ]),
  inactive: z.strictObject({
    method: z.literal("com.atproto.admin.getAccountInfo"),
    did: identity,
    hostId: identity,
    effectiveRevision: positive,
    serviceDid: identity,
    requestOrigin: identity,
    verifierPolicyGeneration: positive,
    verifierPolicyFingerprint: identity,
    deactivatedAt: z.iso.datetime({ offset: true }),
  }),
  bracket: z.strictObject({
    headBefore: identity,
    headAfter: identity,
    beforeReadAtMs: clock,
    inactiveReadAtMs: clock,
    afterReadAtMs: clock,
  }),
});

function parseObservation(input: unknown) {
  try {
    const observation = validateCustodyObservation(input);
    const seen = new Set(observation.entries.map((entry) => entry.cid));
    // The shared validator deliberately leaves the signed-audit projection intact.
    // Refuse unknown unsigned facts rather than storing a parser's projection.
    for (const entry of observation.entries) {
      validateChainPredecessor(entry, observation.snapshot.chain);
      if (entry.nullified && entry.operation.prev !== null)
        requireQualification(
          entry.operation.prev !== entry.cid && seen.has(entry.operation.prev),
        );
      if (entry.operation.type === "plc_tombstone")
        requireQualification(Object.keys(entry.operation).length === 2);
    }
    return observation;
  } catch {
    throw new UnqualifiedDeparture();
  }
}

function parseSignedOperation(input: unknown): plc.Operation {
  try {
    const operation = plc.def.operation.parse(input);
    requireQualification(canonicalJson(input) === canonicalJson(operation));
    return operation;
  } catch {
    throw new UnqualifiedDeparture();
  }
}

export function copyDepartureEvidence(input: unknown): DepartureEvidence {
  try {
    const { custody, ...projection } = evidenceSchema.parse(
      structuredClone(input),
    );
    const observation = parseObservation(custody.observation);
    if (custody.kind === "cooperative-plc-sign") {
      return {
        ...projection,
        custody: { ...custody, observation },
      };
    }
    return {
      ...projection,
      custody: {
        ...custody,
        signedMove: parseSignedOperation(custody.signedMove),
        observation,
      },
    };
  } catch {
    throw new UnqualifiedDeparture();
  }
}

function validateIssuedFacts(operation: unknown) {
  try {
    return validateUnsignedOperation(operation);
  } catch {
    throw new UnqualifiedDeparture();
  }
}

function validateObservedMoveFacts(operation: unknown) {
  try {
    return validateHistoryOperation(operation);
  } catch {
    throw new UnqualifiedDeparture();
  }
}

async function signedGenesis(input: unknown, did: string) {
  try {
    const genesis = plc.def.operation.parse(input);
    requireQualification(
      genesis.prev === null && canonicalJson(input) === canonicalJson(genesis),
    );
    await plc.assureValidOp(genesis);
    requireQualification((await plc.didForCreateOp(genesis)) === did);
    const signerKey = await plc.assureValidSig(genesis.rotationKeys, genesis);
    return { genesis, cid: String(await cidForCbor(genesis)), signerKey };
  } catch {
    throw new UnqualifiedDeparture();
  }
}

async function checkManagedAnchor(
  db: AuthorityDatabase,
  expected: ReadonlyDepartureExpectation,
  custody: DepartureCustody,
) {
  const { did, source } = expected;
  const operationId = custody.registrationOperationId;
  const t = db.tables;
  const reference = recordValue(
    await db.get("registration:host-references", did),
  );
  const journal = recordValue(await db.get("operations", `create:${did}`));
  const [registration] = await db.read("authority_operations", {
    where: eq(t.authority_operations.id, operationId),
  });
  const [placement] = await db.read("pds_placement_reservations", {
    where: eq(t.pds_placement_reservations.operation_id, operationId),
  });
  requireQualification(
    reference?.did === did &&
      reference.operationId === operationId &&
      reference.hostId === source.hostId &&
      journal?.id === `create:${did}` &&
      journal.did === did &&
      journal.kind === "create" &&
      journal.phase === "complete" &&
      journal.authorityOperationId === operationId &&
      registration?.kind === "create" &&
      registration.state === "complete" &&
      registration.phase === "complete" &&
      !registration.pending &&
      placement?.purpose === "registration" &&
      placement.state === "dispatched" &&
      placement.first_attempt_id &&
      placement.host_id === source.hostId &&
      reference.revision === placement.revision &&
      placement.revision <= source.savedRevision &&
      reference.publicTarget === placement.public_target &&
      reference.internalTarget === placement.target,
  );
  const [revision] = await db.read("pds_host_revisions", {
    where: and(
      eq(t.pds_host_revisions.host_id, source.hostId),
      eq(t.pds_host_revisions.revision, placement.revision),
    ),
  });
  const attempts = await db.read("external_operation_attempts", {
    where: eq(t.external_operation_attempts.operation_id, operationId),
  });
  const methods = new Map([
    ["reserve-signing-key", "com.atproto.server.reserveSigningKey"],
    ["create-account", "com.atproto.server.createAccount"],
  ]);
  requireQualification(
    revision?.public_url === placement.public_target &&
      revision.internal_url === placement.target &&
      attempts.some(
        ({ id, step }) =>
          id === placement.first_attempt_id && step === "reserve-signing-key",
      ) &&
      attempts.some(({ step }) => step === "create-account") &&
      attempts.every(
        ({ step, method, state, target }) =>
          methods.get(step) === method &&
          state === "acknowledged" &&
          [placement.target, placement.public_target].includes(target),
      ),
  );
  const { genesis, cid, signerKey } = await signedGenesis(
    reference.signedGenesis,
    did,
  );
  const { sig: _signature, ...facts } = genesis;
  const anchor = validateIssuedFacts(facts);
  requireQualification(
    cid === custody.placementAnchorCid &&
      anchor.services.atproto_pds?.endpoint === source.plcEndpoint &&
      source.plcEndpoint ===
        registryPlcEndpoint(
          revision.public_url,
          revision.staged_incoming_migration,
        ),
  );
  const [event] = await db.read("custody_history", {
    where: and(
      eq(t.custody_history.did, did),
      eq(t.custody_history.cid, cid),
      eq(t.custody_history.operation_id, operationId),
      eq(t.custody_history.kind, "signed"),
      eq(t.custody_history.provenance, "entryway-authorized"),
    ),
    limit: 1,
  });
  const [stored] = await db.read("custody_operations", {
    where: and(
      eq(t.custody_operations.did, did),
      eq(t.custody_operations.cid, cid),
    ),
  });
  requireQualification(
    event?.supporting_observation_id === null &&
      stored?.operation === canonicalJson(anchor),
  );
  // Entryway genesis places [offline, hot] last after any optional user key,
  // and Entryway's hot key signed the genesis operation itself.
  const genesisManagedKeys = [signerKey, ...genesis.rotationKeys.slice(-2)];
  return { anchor, genesisManagedKeys };
}

async function checkCooperativeMove(
  db: AuthorityDatabase,
  expected: ReadonlyDepartureExpectation,
  custody: CooperativeDepartureCustody,
  moveEntry: plc.UnsignedOperation,
) {
  const move = validateIssuedFacts(moveEntry);
  const { did, custodyBaseline } = expected;
  const t = db.tables;
  const [event] = await db.read("custody_history", {
    where: eq(t.custody_history.id, custody.signingEventId),
  });
  const [signing] = await db.read("authority_operations", {
    where: eq(t.authority_operations.id, custody.signingOperationId),
  });
  const [stored] = await db.read("custody_operations", {
    where: and(
      eq(t.custody_operations.did, did),
      eq(t.custody_operations.cid, custody.moveCid),
    ),
  });
  const [retained] = await db.read("custody_observations", {
    where: eq(t.custody_observations.id, custody.preSignObservationId),
  });
  requireQualification(
    event?.kind === "signed" &&
      event.provenance === "entryway-authorized" &&
      event.did === did &&
      event.cid === custody.moveCid &&
      event.operation_id === custody.signingOperationId &&
      event.supporting_observation_id === null &&
      signing?.kind === "plc-sign" &&
      signing.state === "complete" &&
      !signing.pending &&
      stored?.operation === canonicalJson(move) &&
      retained?.did === did &&
      retained.directory === custodyBaseline.directoryUrl,
  );
  let preSignValue: unknown;
  try {
    preSignValue = JSON.parse(retained.value);
  } catch {
    throw new UnqualifiedDeparture();
  }
  const preSign = parseObservation(preSignValue);
  requireQualification(
    preSign.id === retained.id &&
      preSign.did === did &&
      preSign.directory === retained.directory &&
      preSign.operationId === signing.id &&
      !preSign.snapshot.tombstone &&
      preSign.snapshot.headCid === custody.predecessorCid &&
      preSign.snapshot.chain.length ===
        custody.observation.snapshot.chain.indexOf(custody.moveCid) &&
      preSign.snapshot.chain.every(
        (cid, index) => cid === custody.observation.snapshot.chain[index],
      ),
  );
}

async function checkUserKeySignedMove(
  custody: UserKeySignedDepartureCustody,
  predecessor: plc.UnsignedOperation,
  moveEntry: plc.UnsignedOperation,
  managedKeys: ReadonlySet<string>,
  preMoveVerificationKeys: ReadonlySet<string>,
): Promise<string> {
  const signedMove = parseSignedOperation(custody.signedMove);
  let moveCid: string;
  let signerKey: string;
  try {
    await plc.assureValidOp(signedMove);
    moveCid = String(await cidForCbor(signedMove));
    signerKey = await plc.assureValidSig(
      [...predecessor.rotationKeys],
      signedMove,
    );
  } catch {
    throw new UnqualifiedDeparture();
  }
  const { sig: _signature, ...unsigned } = signedMove;
  validateObservedMoveFacts(unsigned);
  requireQualification(
    moveCid === custody.moveCid &&
      signedMove.prev === custody.predecessorCid &&
      canonicalJson(unsigned) === canonicalJson(moveEntry) &&
      typeof signerKey === "string" &&
      signerKey.length > 0 &&
      predecessor.rotationKeys.includes(signerKey) &&
      !managedKeys.has(signerKey) &&
      !preMoveVerificationKeys.has(signerKey),
  );
  return signerKey;
}

async function fleetOrigins(db: AuthorityDatabase) {
  const associated = new Set(
    (
      await db.read("pds_hosts", {
        where: eq(db.tables.pds_hosts.association, "associated"),
      })
    ).map(({ id }) => id),
  );
  return new Set(
    (await db.read("pds_host_revisions"))
      .filter((revision) => associated.has(revision.host_id))
      .flatMap((revision) => [
        new URL(revision.public_url).origin,
        new URL(revision.internal_url).origin,
      ]),
  );
}

function checkEvidenceEnvelope(
  expected: ReadonlyDepartureExpectation,
  evidence: DepartureEvidence,
  now: number,
): void {
  const { did, source, custodyBaseline, capturedAtMs, notAfterMs } = expected;
  const { custody, inactive, bracket } = evidence;
  const { observation } = custody;
  const { snapshot } = observation;
  requireQualification(
    evidence.did === did &&
      evidence.hostingGeneration === expected.hostingGeneration &&
      inactive.did === did &&
      inactive.hostId === source.hostId &&
      inactive.serviceDid === source.serviceDid &&
      inactive.effectiveRevision === source.effectiveRevision &&
      inactive.requestOrigin === new URL(source.internalUrl).origin &&
      inactive.verifierPolicyGeneration === source.verifierPolicyGeneration &&
      inactive.verifierPolicyFingerprint === source.verifierPolicyFingerprint &&
      Number.isFinite(Date.parse(inactive.deactivatedAt)) &&
      observation.did === did &&
      observation.directory === custodyBaseline.directoryUrl &&
      observation.operationId === expected.claim.operationId &&
      !snapshot.tombstone &&
      bracket.headBefore === snapshot.headCid &&
      bracket.headAfter === snapshot.headCid &&
      capturedAtMs <= bracket.beforeReadAtMs &&
      bracket.beforeReadAtMs <= bracket.inactiveReadAtMs &&
      bracket.inactiveReadAtMs <= bracket.afterReadAtMs &&
      bracket.afterReadAtMs <= now &&
      now < notAfterMs,
  );
}

function buildKeyRetirementPolicy(
  lineage: readonly plc.UnsignedOperation[],
  moveIndex: number,
  predecessor: plc.UnsignedOperation,
  managedKeys: ReadonlySet<string>,
) {
  const preMove = lineage.slice(0, moveIndex);
  const preMoveVerificationKeys = new Set<string>(
    preMove.flatMap((op) => Object.values(op.verificationMethods)),
  );
  const preMoveRotationKeys = new Set<string>(
    preMove.flatMap((op) => op.rotationKeys),
  );
  // Exclusion-based attribution (D-8 Option 1B): any active pre-move rotation
  // key outside Entryway's complete managed-key set and outside all pre-move
  // verification method keys qualifies as a user key that may remain in
  // post-move rotationKeys.
  const keptUserRotationKeys = new Set<string>(
    predecessor.rotationKeys.filter(
      (key) => !managedKeys.has(key) && !preMoveVerificationKeys.has(key),
    ),
  );
  const retiredVerificationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...preMoveRotationKeys,
  ]);
  const retiredRotationKeys = new Set<string>([
    ...managedKeys,
    ...preMoveVerificationKeys,
    ...[...preMoveRotationKeys].filter((key) => !keptUserRotationKeys.has(key)),
  ]);
  return {
    preMoveVerificationKeys,
    retiredVerificationKeys,
    retiredRotationKeys,
  };
}

function isQualifiedPostMoveOperation(
  op: plc.UnsignedOperation,
  managedOrigins: ReadonlySet<string>,
  retiredVerificationKeys: ReadonlySet<string>,
  retiredRotationKeys: ReadonlySet<string>,
): boolean {
  const service = op.services.atproto_pds;
  const activeRepo = op.verificationMethods.atproto;
  if (
    service?.type !== "AtprotoPersonalDataServer" ||
    !URL.canParse(service.endpoint)
  )
    return false;
  const endpoint = new URL(service.endpoint);
  return (
    endpoint.protocol === "https:" &&
    !endpoint.username &&
    !endpoint.password &&
    !endpoint.hash &&
    !endpoint.search &&
    !managedOrigins.has(endpoint.origin) &&
    Boolean(activeRepo) &&
    Object.values(op.verificationMethods).every(
      (key) => !retiredVerificationKeys.has(key),
    ) &&
    new Set(op.rotationKeys).size === op.rotationKeys.length &&
    op.rotationKeys.every((key) => !retiredRotationKeys.has(key))
  );
}

export type VerifiedDepartureCustody =
  | { custodyKind: "cooperative-plc-sign"; signerKey: null }
  | { custodyKind: "user-key-signed"; signerKey: string };

async function verifyDepartureCustody(
  db: AuthorityDatabase,
  expected: ReadonlyDepartureExpectation,
  custody: DepartureCustody,
  predecessor: plc.UnsignedOperation,
  moveEntry: plc.UnsignedOperation,
  managedKeys: ReadonlySet<string>,
  preMoveVerificationKeys: ReadonlySet<string>,
): Promise<VerifiedDepartureCustody> {
  if (custody.kind === "cooperative-plc-sign") {
    await checkCooperativeMove(db, expected, custody, moveEntry);
    return { custodyKind: "cooperative-plc-sign", signerKey: null };
  }
  const signerKey = await checkUserKeySignedMove(
    custody,
    predecessor,
    moveEntry,
    managedKeys,
    preMoveVerificationKeys,
  );
  return { custodyKind: "user-key-signed", signerKey };
}

/** Validate the projection against current local authority. Signed audit envelopes
 * are checked by the installed verifier before projecting this observation; for
 * user-key-signed departures, the signed move itself is cryptographically verified here. */
export async function checkDepartureEvidence(
  db: AuthorityDatabase,
  expected: ReadonlyDepartureExpectation,
  evidence: DepartureEvidence,
  now: number,
): Promise<VerifiedDepartureCustody> {
  checkEvidenceEnvelope(expected, evidence, now);
  const { source } = expected;
  const { custody } = evidence;
  const { observation } = custody;
  const { snapshot } = observation;
  const moveIndex = snapshot.chain.indexOf(custody.moveCid);
  requireQualification(
    moveIndex > 0 &&
      snapshot.chain[moveIndex - 1] === custody.predecessorCid &&
      snapshot.chain[0] === custody.placementAnchorCid,
  );
  const entries = observation.entries.filter((entry) => !entry.nullified);
  const { anchor, genesisManagedKeys } = await checkManagedAnchor(
    db,
    expected,
    custody,
  );
  requireQualification(
    canonicalJson(entries[0]?.operation) === canonicalJson(anchor),
  );
  const lineage = entries.map(({ operation }) => {
    requireQualification(operation.type === "plc_operation");
    return operation;
  });
  const predecessor = lineage[moveIndex - 1];
  const moveEntry = lineage[moveIndex];
  const repoKey = anchor.verificationMethods.atproto;
  requireQualification(predecessor && moveEntry && repoKey);
  requireQualification(
    lineage.slice(0, moveIndex).every((op) => {
      const service = op.services.atproto_pds;
      return (
        service?.type === "AtprotoPersonalDataServer" &&
        service.endpoint === source.plcEndpoint &&
        op.verificationMethods.atproto === repoKey
      );
    }),
  );
  const managedKeys = new Set<string>([
    ...expected.managedRotationKeys,
    ...genesisManagedKeys,
  ]);
  const {
    preMoveVerificationKeys,
    retiredVerificationKeys,
    retiredRotationKeys,
  } = buildKeyRetirementPolicy(lineage, moveIndex, predecessor, managedKeys);
  const verified = await verifyDepartureCustody(
    db,
    expected,
    custody,
    predecessor,
    moveEntry,
    managedKeys,
    preMoveVerificationKeys,
  );
  const managedOrigins = await fleetOrigins(db);
  requireQualification(
    lineage
      .slice(moveIndex)
      .every((op) =>
        isQualifiedPostMoveOperation(
          op,
          managedOrigins,
          retiredVerificationKeys,
          retiredRotationKeys,
        ),
      ),
  );
  return verified;
}

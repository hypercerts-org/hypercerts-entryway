import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { DomainError } from "../accounts/errors.js";
import type {
  AccountDepartureQueries,
  CooperativeSignedRelease,
  DepartureCustody,
  DepartureEvidence,
  DepartureHoldInput,
  DepartureHoldRecord,
  DepartureRecord,
  PreSignObservationRow,
  ReadonlyDepartureExpectation,
} from "../database/drizzle/account-departure.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { readDepartureSourceAccountInfo } from "../pds/departure-account-info.js";
import type { snapshotPdsRegistryVerifier } from "../pds/registry-targets.mjs";
import type { registryPdsFetch } from "../pds/registry-transport.mjs";
import { validateCustodyObservation } from "./custody-observation.js";
import { matchesManagedPlcEndpoint } from "./departure-key-policy.js";
import {
  readAuditedCustodyObservation,
  readCustodyObservation,
} from "./observations.js";
import type { CustodyObservation } from "./types.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type DepartureVerifierDependencies = {
  queries: AccountDepartureQueries;
  plcClient: plc.Client;
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
};

type CooperativeReleaseCandidate = {
  signingEventId: string;
  signingOperationId: string;
  preSignObservationId: string;
  predecessorCid: string;
  moveCid: string;
};

type MoveTransition = {
  moveIndex: number;
  moveCid: string;
  predecessorCid: string;
  chain: readonly string[];
};

type RegistrationAnchor = {
  registrationOperationId: string;
  placementAnchorCid: string;
  genesisManagedKeys: readonly string[];
};

async function readRegistrationAnchor(
  queries: AccountDepartureQueries,
  did: string,
): Promise<RegistrationAnchor | null> {
  const reference = await queries.readRegistrationHostReference(did);
  if (
    !isRecord(reference) ||
    reference.did !== did ||
    typeof reference.operationId !== "string" ||
    reference.operationId.length === 0 ||
    reference.signedGenesis === undefined
  )
    return null;
  try {
    const genesis = plc.def.operation.parse(reference.signedGenesis);
    if (genesis.prev !== null) return null;
    const signerKey = await plc.assureValidSig(genesis.rotationKeys, genesis);
    const placementAnchorCid = String(await cidForCbor(genesis));
    return {
      registrationOperationId: reference.operationId,
      placementAnchorCid,
      genesisManagedKeys: [signerKey, ...genesis.rotationKeys.slice(-2)],
    };
  } catch {
    return null;
  }
}

function parseObservationOperationId(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) && typeof parsed.operationId === "string"
      ? parsed.operationId
      : null;
  } catch {
    return null;
  }
}

function indexPreSignObservations(
  rows: readonly PreSignObservationRow[],
): Map<string, PreSignObservationRow[]> {
  const indexed = new Map<string, PreSignObservationRow[]>();
  for (const row of rows) {
    const operationId = parseObservationOperationId(row.value);
    if (!operationId) continue;
    const bucket = indexed.get(operationId);
    if (bucket) bucket.push(row);
    else indexed.set(operationId, [row]);
  }
  return indexed;
}

function parsePreSignObservation(
  row: PreSignObservationRow,
  expected: ReadonlyDepartureExpectation,
  signingOperationId: string,
  moveIndex: number,
  chain: readonly string[],
): CustodyObservation | null {
  let preSign: CustodyObservation;
  try {
    const parsed: unknown = JSON.parse(row.value);
    preSign = validateCustodyObservation(parsed);
  } catch {
    return null;
  }
  const predecessorCid = chain[moveIndex - 1];
  if (
    !predecessorCid ||
    preSign.id !== row.id ||
    preSign.did !== expected.did ||
    preSign.directory !== expected.custodyBaseline.directoryUrl ||
    preSign.operationId !== signingOperationId ||
    preSign.snapshot.tombstone ||
    preSign.snapshot.headCid !== predecessorCid ||
    preSign.snapshot.chain.length !== moveIndex ||
    !preSign.snapshot.chain.every((cid, index) => cid === chain[index])
  )
    return null;
  return preSign;
}

function findMoveTransition(
  obsBefore: CustodyObservation,
  sourcePlcEndpoint: string,
  placementAnchorCid: string,
): MoveTransition | null {
  if (obsBefore.snapshot.tombstone) return null;
  const { chain } = obsBefore.snapshot;
  const surviving = obsBefore.entries.filter((entry) => !entry.nullified);
  if (chain[0] !== placementAnchorCid || surviving.length !== chain.length)
    return null;

  const moveIndex = surviving.findIndex(
    ({ operation }) =>
      operation.type !== "plc_operation" ||
      !matchesManagedPlcEndpoint(
        operation.services.atproto_pds?.endpoint,
        sourcePlcEndpoint,
      ),
  );
  if (moveIndex <= 0) return null;
  const moveEntry = surviving[moveIndex];
  const moveCid = chain[moveIndex];
  const predecessorCid = chain[moveIndex - 1];
  if (
    moveEntry?.operation.type !== "plc_operation" ||
    !moveCid ||
    moveEntry.cid !== moveCid ||
    !predecessorCid
  )
    return null;
  return { moveIndex, moveCid, predecessorCid, chain };
}

function matchSignedRelease(
  transition: MoveTransition,
  expected: ReadonlyDepartureExpectation,
  matchingReleases: readonly CooperativeSignedRelease[],
  observationsByOperationId: ReadonlyMap<
    string,
    readonly PreSignObservationRow[]
  >,
): CooperativeReleaseCandidate | null {
  for (const event of matchingReleases) {
    const rows = observationsByOperationId.get(event.operationId);
    if (rows?.length !== 1 || !rows[0]) continue;
    const preSign = parsePreSignObservation(
      rows[0],
      expected,
      event.operationId,
      transition.moveIndex,
      transition.chain,
    );
    if (!preSign) continue;
    return {
      signingEventId: event.id,
      signingOperationId: event.operationId,
      preSignObservationId: preSign.id,
      predecessorCid: transition.predecessorCid,
      moveCid: transition.moveCid,
    };
  }
  return null;
}

export function plcPointsToManagedHost(
  observation: CustodyObservation,
  sourcePlcEndpoint: string,
): boolean {
  if (observation.snapshot.tombstone) return false;
  const surviving = observation.entries.filter((entry) => !entry.nullified);
  const head = surviving.at(-1);
  return (
    head?.operation.type === "plc_operation" &&
    matchesManagedPlcEndpoint(
      head.operation.services.atproto_pds?.endpoint,
      sourcePlcEndpoint,
    )
  );
}

function probeDepartureSourcePds(
  deps: DepartureVerifierDependencies,
  expected: ReadonlyDepartureExpectation,
) {
  return readDepartureSourceAccountInfo({
    placement: deps.placement,
    registryVerifier: deps.registryVerifier,
    registryTransport: deps.registryTransport,
    did: expected.did,
    hostId: expected.source.hostId,
    effectiveRevision: expected.source.effectiveRevision,
    serviceDid: expected.source.serviceDid,
    publicUrl: expected.source.publicUrl,
    internalUrl: expected.source.internalUrl,
  });
}

async function checkUnmovedSourcePds(
  deps: DepartureVerifierDependencies,
  expected: ReadonlyDepartureExpectation,
  headCid: string,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
): Promise<void> {
  // No PLC departure signal. A deactivated account in Entryway matching a
  // deactivated source PDS is ordinary state; an active account whose
  // source PDS is already deactivated is a partial move signal.
  if (expected.status === "deactivated") return;
  const info = await probeDepartureSourcePds(deps, expected);
  if (info.deactivatedAt) {
    await hold({
      reason: "source-pds-deactivated-without-plc-move",
      observedHeadCid: headCid,
    });
  }
}

function preQualificationHoldReason(
  hostingGeneration: number,
  anchor: RegistrationAnchor | null,
  transition: MoveTransition | null,
): string | null {
  if (hostingGeneration !== 1) return "non-initial-hosting-generation";
  if (!anchor) return "missing-registration-anchor";
  if (!transition) return "unqualified-plc-lineage";
  return null;
}

async function resolveCooperativeRelease(
  queries: AccountDepartureQueries,
  expected: ReadonlyDepartureExpectation,
  transition: MoveTransition,
): Promise<CooperativeReleaseCandidate | null> {
  const signedReleases = await queries.listCompletedPlcSignReleases(
    expected.did,
  );
  const matchingReleases = signedReleases.filter(
    (event) => event.cid === transition.moveCid,
  );
  if (matchingReleases.length === 0) return null;
  const preSignRows = await queries.listPreSignObservations(
    expected.did,
    expected.custodyBaseline.directoryUrl,
  );
  return matchSignedRelease(
    transition,
    expected,
    matchingReleases,
    indexPreSignObservations(preSignRows),
  );
}

async function admitOrHoldUnqualified(
  evidence: DepartureEvidence,
  headCid: string,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
): Promise<void> {
  try {
    await admit(evidence);
  } catch (error) {
    if (
      error instanceof DomainError &&
      error.code === "OperationNoLongerEligible"
    ) {
      await hold({
        reason: "departure-evidence-unqualified",
        observedHeadCid: headCid,
      });
      return;
    }
    throw error;
  }
}

async function resolveUserKeySignedMove(
  expected: ReadonlyDepartureExpectation,
  anchor: RegistrationAnchor,
  transition: MoveTransition,
  obsBefore: CustodyObservation,
  signedOperations: ReadonlyMap<string, plc.CompatibleOpOrTombstone>,
): Promise<plc.Operation | null> {
  const signedMove = signedOperations.get(transition.moveCid);
  if (signedMove?.type !== "plc_operation") return null;
  const surviving = obsBefore.entries.filter((entry) => !entry.nullified);
  const predecessor = surviving[transition.moveIndex - 1]?.operation;
  if (predecessor?.type !== "plc_operation") return null;
  const managedKeys = new Set<string>([
    ...expected.managedRotationKeys,
    ...anchor.genesisManagedKeys,
  ]);
  const preMoveVerificationKeys = new Set<string>(
    surviving
      .slice(0, transition.moveIndex)
      .flatMap(({ operation }) =>
        operation.type === "plc_operation"
          ? Object.values(operation.verificationMethods)
          : [],
      ),
  );
  try {
    const signerKey = await plc.assureValidSig(
      [...predecessor.rotationKeys],
      signedMove,
    );
    if (
      !predecessor.rotationKeys.includes(signerKey) ||
      managedKeys.has(signerKey) ||
      preMoveVerificationKeys.has(signerKey)
    )
      return null;
    return signedMove;
  } catch {
    return null;
  }
}

async function resolveDepartureCustody(
  queries: AccountDepartureQueries,
  expected: ReadonlyDepartureExpectation,
  anchor: RegistrationAnchor,
  transition: MoveTransition,
  obsBefore: CustodyObservation,
  signedOperations: ReadonlyMap<string, plc.CompatibleOpOrTombstone>,
): Promise<DepartureCustody | null> {
  const release = await resolveCooperativeRelease(
    queries,
    expected,
    transition,
  );
  if (release) {
    return {
      kind: "cooperative-plc-sign",
      registrationOperationId: anchor.registrationOperationId,
      placementAnchorCid: anchor.placementAnchorCid,
      signingEventId: release.signingEventId,
      signingOperationId: release.signingOperationId,
      preSignObservationId: release.preSignObservationId,
      predecessorCid: release.predecessorCid,
      moveCid: release.moveCid,
      observation: obsBefore,
    };
  }
  const signedMove = await resolveUserKeySignedMove(
    expected,
    anchor,
    transition,
    obsBefore,
    signedOperations,
  );
  if (!signedMove) return null;
  return {
    kind: "user-key-signed",
    registrationOperationId: anchor.registrationOperationId,
    placementAnchorCid: anchor.placementAnchorCid,
    predecessorCid: transition.predecessorCid,
    moveCid: transition.moveCid,
    signedMove,
    observation: obsBefore,
  };
}

async function verifyDeparture(
  deps: DepartureVerifierDependencies,
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
): Promise<void> {
  const { queries, plcClient } = deps;
  const beforeReadAtMs = await queries.databaseTime();
  const {
    observation: obsBefore,
    signedOperations,
    createdAtMs,
  } = await readAuditedCustodyObservation(
    plcClient,
    expected.did,
    expected.claim.operationId,
  );
  const headCid = obsBefore.snapshot.headCid;
  const anchor = await readRegistrationAnchor(queries, expected.did);
  const transition =
    expected.hostingGeneration === 1 && anchor
      ? findMoveTransition(
          obsBefore,
          expected.source.plcEndpoint,
          anchor.placementAnchorCid,
        )
      : null;
  const plcLeftManagedHost =
    !plcPointsToManagedHost(obsBefore, expected.source.plcEndpoint) ||
    transition !== null;

  if (!plcLeftManagedHost) {
    await checkUnmovedSourcePds(deps, expected, headCid, hold);
    return;
  }

  const preHoldReason = preQualificationHoldReason(
    expected.hostingGeneration,
    anchor,
    transition,
  );
  if (preHoldReason || !anchor || !transition) {
    await hold({
      reason: preHoldReason ?? "unqualified-plc-lineage",
      observedHeadCid: headCid,
    });
    return;
  }

  const custody = await resolveDepartureCustody(
    queries,
    expected,
    anchor,
    transition,
    obsBefore,
    signedOperations,
  );
  if (!custody) {
    await hold({
      reason: "unqualified-departure-signer",
      observedHeadCid: headCid,
    });
    return;
  }

  const info = await probeDepartureSourcePds(deps, expected);
  const inactiveReadAtMs = await queries.databaseTime();
  if (!info.deactivatedAt) {
    await hold({
      reason: "source-pds-not-deactivated",
      observedHeadCid: headCid,
      movedAtMs: createdAtMs.get(transition.moveCid),
    });
    return;
  }

  const obsAfter = await readCustodyObservation(
    plcClient,
    expected.did,
    expected.claim.operationId,
  );
  const afterReadAtMs = await queries.databaseTime();
  if (obsAfter.snapshot.headCid !== headCid) {
    await hold({
      reason: "plc-bracket-mismatch",
      observedHeadCid: obsAfter.snapshot.headCid,
    });
    return;
  }

  await admitOrHoldUnqualified(
    {
      did: expected.did,
      hostingGeneration: expected.hostingGeneration,
      custody,
      inactive: {
        method: "com.atproto.admin.getAccountInfo",
        did: expected.did,
        hostId: expected.source.hostId,
        effectiveRevision: expected.source.effectiveRevision,
        serviceDid: expected.source.serviceDid,
        requestOrigin: info.requestOrigin,
        verifierPolicyGeneration: expected.source.verifierPolicyGeneration,
        verifierPolicyFingerprint: expected.source.verifierPolicyFingerprint,
        deactivatedAt: info.deactivatedAt,
      },
      bracket: {
        headBefore: headCid,
        headAfter: obsAfter.snapshot.headCid,
        beforeReadAtMs,
        inactiveReadAtMs,
        afterReadAtMs,
      },
    },
    headCid,
    admit,
    hold,
  );
}

/** Concrete two-read PLC + pinned source-PDS departure verifier for
 * createAccountDepartureSettlement. Performs read-only PLC and PDS calls
 * directly without creating nested claims or external_operation_attempts.
 * Persists a D-8 departure hold when a real departure signal fails local
 * settlement qualification, while never holding ordinary active accounts. */
export function createDepartureVerifier(
  deps: DepartureVerifierDependencies,
): (
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
) => Promise<void> {
  return (expected, admit, hold) =>
    verifyDeparture(deps, expected, admit, hold);
}

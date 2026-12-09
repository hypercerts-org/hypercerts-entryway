import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import type {
  AccountDepartureQueries,
  CooperativeSignedRelease,
  DepartureEvidence,
  DepartureRecord,
  PreSignObservationRow,
  ReadonlyDepartureExpectation,
} from "../database/drizzle/account-departure.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { readDepartureSourceAccountInfo } from "../pds/departure-account-info.js";
import type { snapshotPdsRegistryVerifier } from "../pds/registry-targets.mjs";
import type { registryPdsFetch } from "../pds/registry-transport.mjs";
import { validateCustodyObservation } from "./custody-observation.js";
import { readCustodyObservation } from "./observations.js";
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

async function readRegistrationAnchor(
  queries: AccountDepartureQueries,
  did: string,
): Promise<{
  registrationOperationId: string;
  placementAnchorCid: string;
} | null> {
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
    const placementAnchorCid = String(await cidForCbor(genesis));
    return {
      registrationOperationId: reference.operationId,
      placementAnchorCid,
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
      operation.services.atproto_pds?.endpoint !== sourcePlcEndpoint,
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

/** Concrete two-read PLC + pinned source-PDS departure verifier for
 * createAccountDepartureSettlement. Performs read-only PLC and PDS calls
 * directly without creating nested claims or external_operation_attempts. */
export function createDepartureVerifier({
  queries,
  plcClient,
  placement,
  registryVerifier,
  registryTransport,
}: DepartureVerifierDependencies): (
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
) => Promise<void> {
  return async (expected, admit) => {
    const anchor = await readRegistrationAnchor(queries, expected.did);
    if (!anchor) return;

    const signedReleases = await queries.listCompletedPlcSignReleases(
      expected.did,
    );
    if (signedReleases.length === 0) return;

    const beforeReadAtMs = await queries.databaseTime();
    const obsBefore = await readCustodyObservation(
      plcClient,
      expected.did,
      expected.claim.operationId,
    );
    const transition = findMoveTransition(
      obsBefore,
      expected.source.plcEndpoint,
      anchor.placementAnchorCid,
    );
    if (!transition) return;

    const matchingReleases = signedReleases.filter(
      (event) => event.cid === transition.moveCid,
    );
    if (matchingReleases.length === 0) return;

    const observationsByOperationId = indexPreSignObservations(
      await queries.listPreSignObservations(
        expected.did,
        expected.custodyBaseline.directoryUrl,
      ),
    );
    const release = matchSignedRelease(
      transition,
      expected,
      matchingReleases,
      observationsByOperationId,
    );
    if (!release) return;

    const info = await readDepartureSourceAccountInfo({
      placement,
      registryVerifier,
      registryTransport,
      did: expected.did,
      hostId: expected.source.hostId,
      effectiveRevision: expected.source.effectiveRevision,
      serviceDid: expected.source.serviceDid,
      publicUrl: expected.source.publicUrl,
      internalUrl: expected.source.internalUrl,
    });
    const inactiveReadAtMs = await queries.databaseTime();
    if (!info.deactivatedAt) return;

    const obsAfter = await readCustodyObservation(
      plcClient,
      expected.did,
      expected.claim.operationId,
    );
    const afterReadAtMs = await queries.databaseTime();
    if (obsAfter.snapshot.headCid !== obsBefore.snapshot.headCid) return;

    await admit({
      did: expected.did,
      hostingGeneration: expected.hostingGeneration,
      custody: {
        kind: "cooperative-plc-sign",
        registrationOperationId: anchor.registrationOperationId,
        placementAnchorCid: anchor.placementAnchorCid,
        signingEventId: release.signingEventId,
        signingOperationId: release.signingOperationId,
        preSignObservationId: release.preSignObservationId,
        predecessorCid: release.predecessorCid,
        moveCid: release.moveCid,
        observation: obsBefore,
      },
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
        headBefore: obsBefore.snapshot.headCid,
        headAfter: obsAfter.snapshot.headCid,
        beforeReadAtMs,
        inactiveReadAtMs,
        afterReadAtMs,
      },
    });
  };
}

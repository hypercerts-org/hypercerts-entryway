import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { DomainError } from "../accounts/errors.js";
import type {
  AccountDepartureQueries,
  CooperativeSignedRelease,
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

function plcPointsToManagedHost(
  observation: CustodyObservation,
  sourcePlcEndpoint: string,
): boolean {
  if (observation.snapshot.tombstone) return false;
  const surviving = observation.entries.filter((entry) => !entry.nullified);
  const head = surviving.at(-1);
  return (
    head?.operation.type === "plc_operation" &&
    head.operation.services.atproto_pds?.endpoint === sourcePlcEndpoint
  );
}

/** Concrete two-read PLC + pinned source-PDS departure verifier for
 * createAccountDepartureSettlement. Performs read-only PLC and PDS calls
 * directly without creating nested claims or external_operation_attempts.
 * Persists a D-8 departure hold when a real departure signal fails local
 * settlement qualification, while never holding ordinary active accounts. */
export function createDepartureVerifier({
  queries,
  plcClient,
  placement,
  registryVerifier,
  registryTransport,
}: DepartureVerifierDependencies): (
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
  hold: (input: DepartureHoldInput) => Promise<DepartureHoldRecord>,
) => Promise<void> {
  return async (expected, admit, hold) => {
    const beforeReadAtMs = await queries.databaseTime();
    const obsBefore = await readCustodyObservation(
      plcClient,
      expected.did,
      expected.claim.operationId,
    );
    const headCid = obsBefore.snapshot.headCid;
    const probeSourcePds = () =>
      readDepartureSourceAccountInfo({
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
      // No PLC departure signal. A deactivated account in Entryway matching a
      // deactivated source PDS is ordinary state; an active account whose
      // source PDS is already deactivated is a partial move signal.
      if (expected.status === "deactivated") return;
      const info = await probeSourcePds();
      if (info.deactivatedAt)
        await hold({
          reason: "source-pds-deactivated-without-plc-move",
          observedHeadCid: headCid,
        });
      return;
    }

    if (expected.hostingGeneration !== 1) {
      await hold({
        reason: "non-initial-hosting-generation",
        observedHeadCid: headCid,
      });
      return;
    }
    if (!anchor) {
      await hold({
        reason: "missing-registration-anchor",
        observedHeadCid: headCid,
      });
      return;
    }
    if (!transition) {
      await hold({
        reason: "unqualified-plc-lineage",
        observedHeadCid: headCid,
      });
      return;
    }

    const signedReleases = await queries.listCompletedPlcSignReleases(
      expected.did,
    );
    const matchingReleases = signedReleases.filter(
      (event) => event.cid === transition.moveCid,
    );
    const observationsByOperationId =
      matchingReleases.length > 0
        ? indexPreSignObservations(
            await queries.listPreSignObservations(
              expected.did,
              expected.custodyBaseline.directoryUrl,
            ),
          )
        : new Map<string, PreSignObservationRow[]>();
    const release = matchSignedRelease(
      transition,
      expected,
      matchingReleases,
      observationsByOperationId,
    );
    if (!release) {
      await hold({
        reason: "unverified-cooperative-release",
        observedHeadCid: headCid,
      });
      return;
    }

    const info = await probeSourcePds();
    const inactiveReadAtMs = await queries.databaseTime();
    if (!info.deactivatedAt) {
      await hold({
        reason: "source-pds-not-deactivated",
        observedHeadCid: headCid,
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

    try {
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
          headBefore: headCid,
          headAfter: obsAfter.snapshot.headCid,
          beforeReadAtMs,
          inactiveReadAtMs,
          afterReadAtMs,
        },
      });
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
  };
}

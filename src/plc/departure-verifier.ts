import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import type { AuthorityDatabase } from "../database/connection.js";
import type {
  DepartureEvidence,
  DepartureRecord,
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
  db: AuthorityDatabase;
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

type SignedReleaseRow = {
  id: string;
  did: string;
  cid: string;
  operation_id: string | null;
};

type ObservationRow = {
  id: string;
  did: string;
  directory: string;
  value: string;
};

async function readRegistrationAnchor(
  db: AuthorityDatabase,
  did: string,
): Promise<{
  registrationOperationId: string;
  placementAnchorCid: string;
} | null> {
  const reference = await db.get("registration:host-references", did);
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

async function readCompletedPlcSignReleases(
  db: AuthorityDatabase,
  did?: string,
): Promise<SignedReleaseRow[]> {
  const operations = await db.read("authority_operations");
  const completedPlcSignIds = new Set(
    operations
      .filter(
        (operation) =>
          operation.kind === "plc-sign" &&
          operation.state === "complete" &&
          !operation.pending,
      )
      .map((operation) => operation.id),
  );
  if (completedPlcSignIds.size === 0) return [];
  const history = await db.read("custody_history");
  return history.filter(
    (event) =>
      (did === undefined || event.did === did) &&
      event.kind === "signed" &&
      event.provenance === "entryway-authorized" &&
      event.supporting_observation_id === null &&
      event.operation_id !== null &&
      completedPlcSignIds.has(event.operation_id),
  );
}

/** Select distinct DIDs of active or deactivated accounts that already have a
 * completed Entryway-authorized plc-sign release event (never a fleet scan). */
export async function listCooperativeDepartureCandidates(
  db: AuthorityDatabase,
): Promise<string[]> {
  const releases = await readCompletedPlcSignReleases(db);
  if (releases.length === 0) return [];
  const releasedDids = new Set(releases.map((event) => event.did));
  const rows = await db.read("accounts");
  return [
    ...new Set(
      rows
        .filter(
          (row) =>
            (row.status === "active" || row.status === "deactivated") &&
            releasedDids.has(row.did),
        )
        .map((row) => row.did),
    ),
  ];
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

async function indexPreSignObservations(
  db: AuthorityDatabase,
  did: string,
  directoryUrl: string,
): Promise<Map<string, ObservationRow[]>> {
  const indexed = new Map<string, ObservationRow[]>();
  const rows = (await db.read("custody_observations")).filter(
    (row) => row.did === did && row.directory === directoryUrl,
  );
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
  row: ObservationRow,
  expected: ReadonlyDepartureExpectation,
  signingOperationId: string,
  moveIndex: number,
  chain: readonly string[],
): CustodyObservation | null {
  let preSign: CustodyObservation;
  try {
    preSign = validateCustodyObservation(JSON.parse(row.value));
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
  signedReleases: readonly SignedReleaseRow[],
  observationsByOperationId: ReadonlyMap<string, readonly ObservationRow[]>,
): CooperativeReleaseCandidate | null {
  for (const event of signedReleases) {
    if (event.cid !== transition.moveCid || event.operation_id === null)
      continue;
    const rows = observationsByOperationId.get(event.operation_id);
    if (rows?.length !== 1 || !rows[0]) continue;
    const preSign = parsePreSignObservation(
      rows[0],
      expected,
      event.operation_id,
      transition.moveIndex,
      transition.chain,
    );
    if (!preSign) continue;
    return {
      signingEventId: event.id,
      signingOperationId: event.operation_id,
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
  db,
  plcClient,
  placement,
  registryVerifier,
  registryTransport,
}: DepartureVerifierDependencies): (
  expected: ReadonlyDepartureExpectation,
  admit: (evidence: DepartureEvidence) => Promise<DepartureRecord>,
) => Promise<void> {
  return async (expected, admit) => {
    const anchor = await readRegistrationAnchor(db, expected.did);
    if (!anchor) return;

    const signedReleases = await readCompletedPlcSignReleases(db, expected.did);
    if (signedReleases.length === 0) return;

    const observationsByOperationId = await indexPreSignObservations(
      db,
      expected.did,
      expected.custodyBaseline.directoryUrl,
    );

    const beforeReadAtMs = await db.databaseTime();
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

    const release = matchSignedRelease(
      transition,
      expected,
      signedReleases,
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
    const inactiveReadAtMs = await db.databaseTime();
    if (!info.deactivatedAt) return;

    const obsAfter = await readCustodyObservation(
      plcClient,
      expected.did,
      expected.claim.operationId,
    );
    const afterReadAtMs = await db.databaseTime();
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

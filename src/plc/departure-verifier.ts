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

function parsePreSignObservation(
  row: { id: string; did: string; directory: string; value: string },
  expected: ReadonlyDepartureExpectation,
  signingOperationId: string,
  moveIndex: number,
  chain: readonly string[],
): CustodyObservation | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return null;
  }
  let preSign: CustodyObservation;
  try {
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

function findCooperativeRelease(
  obsBefore: CustodyObservation,
  expected: ReadonlyDepartureExpectation,
  placementAnchorCid: string,
  signedReleases: readonly {
    id: string;
    cid: string;
    operation_id: string | null;
  }[],
  observationsByOperationId: ReadonlyMap<
    string,
    readonly { id: string; did: string; directory: string; value: string }[]
  >,
): CooperativeReleaseCandidate | null {
  if (obsBefore.snapshot.tombstone) return null;
  const { chain } = obsBefore.snapshot;
  if (chain[0] !== placementAnchorCid) return null;

  const surviving = obsBefore.entries.filter((entry) => !entry.nullified);
  if (surviving.length !== chain.length) return null;

  const moveIndex = surviving.findIndex(
    ({ operation }) =>
      operation.type !== "plc_operation" ||
      operation.services.atproto_pds?.endpoint !== expected.source.plcEndpoint,
  );
  if (moveIndex <= 0) return null;
  const moveEntry = surviving[moveIndex];
  const moveCid = chain[moveIndex];
  const predecessorCid = chain[moveIndex - 1];
  if (
    !moveEntry ||
    moveEntry.operation.type !== "plc_operation" ||
    !moveCid ||
    moveEntry.cid !== moveCid ||
    !predecessorCid
  )
    return null;

  for (const event of signedReleases) {
    if (event.cid !== moveCid || event.operation_id === null) continue;
    const rows = observationsByOperationId.get(event.operation_id);
    if (!rows || rows.length !== 1) continue;
    const [row] = rows;
    if (!row) continue;
    const preSign = parsePreSignObservation(
      row,
      expected,
      event.operation_id,
      moveIndex,
      chain,
    );
    if (!preSign) continue;
    return {
      signingEventId: event.id,
      signingOperationId: event.operation_id,
      preSignObservationId: preSign.id,
      predecessorCid,
      moveCid,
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
    if (completedPlcSignIds.size === 0) return;

    const history = await db.read("custody_history");
    const signedReleases = history.filter(
      (event) =>
        event.did === expected.did &&
        event.kind === "signed" &&
        event.provenance === "entryway-authorized" &&
        event.supporting_observation_id === null &&
        event.operation_id !== null &&
        completedPlcSignIds.has(event.operation_id),
    );
    if (signedReleases.length === 0) return;

    const observationsByOperationId = new Map<
      string,
      { id: string; did: string; directory: string; value: string }[]
    >();
    for (const row of await db.read("custody_observations")) {
      if (
        row.did !== expected.did ||
        row.directory !== expected.custodyBaseline.directoryUrl
      )
        continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || typeof parsed.operationId !== "string") continue;
      const bucket = observationsByOperationId.get(parsed.operationId);
      if (bucket) bucket.push(row);
      else observationsByOperationId.set(parsed.operationId, [row]);
    }

    const beforeReadAtMs = await db.databaseTime();
    const obsBefore = await readCustodyObservation(
      plcClient,
      expected.did,
      expected.claim.operationId,
    );
    const release = findCooperativeRelease(
      obsBefore,
      expected,
      anchor.placementAnchorCid,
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

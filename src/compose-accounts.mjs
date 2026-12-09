import { placementClaimVerifier } from "./database/drizzle/pds-placement.js";
import {
  createAccountDepartureQueries,
  createAccountDepartureSettlement,
  readCurrentDepartureHold,
  readDepartureHold,
} from "./database/drizzle/account-departure.js";
import { snapshotPdsRegistryVerifier } from "./pds/registry-targets.mjs";
import { registryPdsFetch } from "./pds/registry-transport.mjs";
import { createOperationOwnership } from "./accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "./database/drizzle/operation-ownership.js";
import { genesisRotationKeys } from "./plc/policy.js";
import {
  createDepartureVerifier,
  plcPointsToManagedHost,
} from "./plc/departure-verifier.js";
import {
  CustodyPlcClient,
  readCustodyObservation,
} from "./plc/observations.js";
import { createCustodyInventoryStorage } from "./database/drizzle/migration-custody.js";
import { Secp256k1MigrationPlcSigner } from "./plc/signing.js";
import { createAccountStorage } from "./database/drizzle/account-storage.js";
import { createAccountPrimitives } from "./accounts/primitives.mjs";
import { createRegistration } from "./features/account-registration/create-account.js";
import { createHandleChange } from "./features/handle-change/change-handle.js";
import { createStatusChange } from "./features/account-settings/change-status.mjs";
import { createDeletion } from "./features/account-deletion/delete-account.mjs";
import { createAccountReconciler } from "./reconcile-accounts.mjs";

function createOpportunisticDepartureObserver({
  queries,
  plcClient,
  observeDeparture,
  cooldownMs = 60_000,
  maxTrackedDids = 10_000,
  now = Date.now,
}) {
  const lastCheckedAt = new Map();
  const inFlight = new Map();

  const recordCheck = (did, timestamp) => {
    if (lastCheckedAt.has(did)) lastCheckedAt.delete(did);
    else if (lastCheckedAt.size >= maxTrackedDids) {
      const oldest = lastCheckedAt.keys().next().value;
      if (oldest !== undefined) lastCheckedAt.delete(oldest);
    }
    lastCheckedAt.set(did, timestamp);
  };

  return (did) => {
    if (typeof did !== "string" || !/^did:plc:[a-z2-7]{24}$/.test(did))
      return Promise.resolve({ kind: "skipped" });
    const running = inFlight.get(did);
    if (running) return running;
    const timestamp = now();
    const previous = lastCheckedAt.get(did);
    if (previous !== undefined && timestamp - previous < cooldownMs)
      return Promise.resolve({ kind: "cooldown" });
    recordCheck(did, timestamp);
    const task = (async () => {
      try {
        const expectedEndpoint =
          await queries.readActiveManagedPlcEndpoint(did);
        if (!expectedEndpoint) return { kind: "skipped" };
        const observation = await readCustodyObservation(plcClient, did, null);
        if (plcPointsToManagedHost(observation, expectedEndpoint))
          return { kind: "unchanged" };
        return await observeDeparture(did);
      } catch {
        // Transient PLC/PDS outages during an opportunistic auth-path check
        // must never disrupt ordinary authentication or surface unhandled errors.
        return { kind: "error-contained" };
      } finally {
        inFlight.delete(did);
      }
    })();
    inFlight.set(did, task);
    return task;
  };
}

// Composition only: each operation and its mutable state live with its feature.
export async function createAccounts({
  db,
  config,
  workerId,
  placement,
  registryVerifier,
  registryTransport = registryPdsFetch,
  opportunisticDepartureCooldownMs = 60_000,
  opportunisticDepartureClock = Date.now,
  ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId,
    ...config.operationLease,
  }),
}) {
  registryVerifier = snapshotPdsRegistryVerifier(registryVerifier);
  const plcSigner = await Secp256k1MigrationPlcSigner.fromHex(
    config.plcRotationKeyHex,
  );
  genesisRotationKeys({
    offline: config.plcRecoveryKeyDid,
    hot: plcSigner.publicKey(),
  });
  if (
    config.plcRotationKeyDid &&
    config.plcRotationKeyDid !== plcSigner.publicKey()
  )
    throw Object.assign(
      new Error("PLC public configuration does not match the signer"),
      { code: "InvalidPlcConfiguration" },
    );
  const plcClient = new CustodyPlcClient(config.plcUrl);
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const custody = createCustodyInventoryStorage(db);
  const shared = createAccountPrimitives({
    db,
    config,
    storage,
    ownership,
    placement,
    registryVerifier,
    registryTransport,
  });
  const observeCustody = async (did) => {
    const observation = await readCustodyObservation(
      plcClient,
      did,
      ownership.currentClaim.operationId,
    );
    await db.transact(async () => {
      await custody.recordObservation(observation);
      await db.delete("custody:refresh-pending", did);
    });
    return observation;
  };
  const context = {
    db,
    config,
    plcSigner,
    plcClient,
    observeCustody,
    custody,
    placement,
    registryVerifier,
    registryTransport,
    ...shared,
  };
  const registration = createRegistration(context);
  const operations = {
    ...registration,
    updateHandle: createHandleChange(context),
    setStatus: createStatusChange(context),
    ...createDeletion(context),
  };
  const refreshCustodyObservation = (did) =>
    shared.serialized(did, () => observeCustody(did), {
      kind: "custody-observe",
      request: {},
    });
  const managedRotationKeys = [
    config.plcRecoveryKeyDid,
    plcSigner.publicKey(),
    ...(config.plcRotationKeyDid ? [config.plcRotationKeyDid] : []),
    ...(Array.isArray(config.historicalPlcRotationKeyDids)
      ? config.historicalPlcRotationKeyDids
      : []),
    ...(Array.isArray(config.historicalPlcRecoveryKeyDids)
      ? config.historicalPlcRecoveryKeyDids
      : []),
  ];
  const departureQueries = createAccountDepartureQueries(db);
  const departureVerifier = createDepartureVerifier({
    queries: departureQueries,
    plcClient,
    placement,
    registryVerifier,
    registryTransport,
  });
  const departureSettlement = createAccountDepartureSettlement(
    {
      db,
      ownership,
      directoryUrl: config.plcUrl,
      placement,
      registryVerifier,
      managedRotationKeys,
    },
    departureVerifier,
  );
  const maybeObserveDeparture = createOpportunisticDepartureObserver({
    queries: departureQueries,
    plcClient,
    observeDeparture: departureSettlement.observeAndSettle,
    cooldownMs: opportunisticDepartureCooldownMs,
    now: opportunisticDepartureClock,
  });
  const listCooperativeDepartureCandidates = () =>
    departureQueries.listCooperativeDepartureCandidates();
  return {
    ...shared,
    ...operations,
    placement,
    registryVerifier,
    associatedPds: () => placement.associatedResources(),
    resourceFor: async (row) => {
      if (!Number.isSafeInteger(row.pdsRevision) || row.pdsRevision < 1)
        return undefined;
      // A settled account follows its host's active revision.
      const resource = await placement.resolveCurrent(
        row.pdsId,
        row.pdsRevision,
      );
      return resource && resource.url === row.pdsUrl ? resource : undefined;
    },
    selectRegistrationPds: () => placement.select(),
    plcSigner,
    plcClient,
    observeCustody,
    custody,
    observeDeparture: departureSettlement.observeAndSettle,
    maybeObserveDeparture,
    readDeparture: departureSettlement.readDeparture,
    readDepartureHold: (did, hostingGeneration) =>
      readDepartureHold(db, did, hostingGeneration),
    readCurrentDepartureHold: (did) => readCurrentDepartureHold(db, did),
    listCooperativeDepartureCandidates,
    // Internal operator harness only. Observation never settles pending dispatch
    // and admission rejects a conflicting operation, including uncertain writes.
    refreshCustodyObservation,
    reconcile: createAccountReconciler({
      db,
      ...shared,
      ...operations,
      refreshCustodyObservation,
      observeDeparture: departureSettlement.observeAndSettle,
      listCooperativeDepartureCandidates,
    }),
  };
}

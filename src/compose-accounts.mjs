import { DomainError } from "./accounts/errors.js";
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
import { parseConfiguredHistoricalPlcKeys } from "./plc/departure-key-policy.js";
import { createDepartureVerifier } from "./plc/departure-verifier.js";
import { createOpportunisticDepartureObserver } from "./plc/opportunistic-departure.js";
import {
  CustodyPlcClient,
  readCustodyObservation,
} from "./plc/observations.js";
import { createRetainedSourceKeyLookup } from "./plc/retained-source-key.js";
import { createCustodyInventoryStorage } from "./database/drizzle/migration-custody.js";
import { Secp256k1MigrationPlcSigner } from "./plc/signing.js";
import { createRuntimeSettingsStore } from "./database/drizzle/runtime-settings-store.js";
import {
  HANDLE_DOMAINS_SETTING,
  resolveHandleDomains,
} from "./accounts/handle-domains.js";
import {
  RESERVED_HANDLES_SETTING,
  resolveReservedHandles,
} from "./accounts/reserved-handles.js";
import { createAccountStorage } from "./database/drizzle/account-storage.js";
import { createAccountPrimitives } from "./accounts/primitives.mjs";
import { createRegistration } from "./features/account-registration/create-account.js";
import { createHandleChange } from "./features/handle-change/change-handle.js";
import { createStatusChange } from "./features/account-settings/change-status.mjs";
import { createDeletion } from "./features/account-deletion/delete-account.mjs";
import { createAccountReconciler } from "./reconcile-accounts.mjs";

const invalidPlcConfiguration = (message) =>
  new DomainError("InvalidPlcConfiguration", 500, message);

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
  onAccountReactivated,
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
  const settings = createRuntimeSettingsStore(db);
  // Read on each use so an Admin change applies on every node without a restart.
  const handleDomains = async () =>
    resolveHandleDomains(
      await settings.getSetting(HANDLE_DOMAINS_SETTING),
      config.handleDomains,
    );
  const reservedHandles = async () =>
    resolveReservedHandles(await settings.getSetting(RESERVED_HANDLES_SETTING));
  const shared = createAccountPrimitives({
    db,
    config,
    storage,
    ownership,
    placement,
    registryVerifier,
    registryTransport,
    handleDomains,
    reservedHandles,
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
    setStatus: createStatusChange({
      ...context,
      onReactivated: onAccountReactivated,
    }),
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
    ...parseConfiguredHistoricalPlcKeys(
      config.historicalPlcRotationKeyDids,
      "historicalPlcRotationKeyDids",
      invalidPlcConfiguration,
    ),
    ...parseConfiguredHistoricalPlcKeys(
      config.historicalPlcRecoveryKeyDids,
      "historicalPlcRecoveryKeyDids",
      invalidPlcConfiguration,
    ),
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
    observeDeparture: (did) =>
      departureSettlement.observeAndSettle(did, { deferTransientHolds: true }),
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
    retainedSourceSigningKey: createRetainedSourceKeyLookup({
      getAccount: (did) => shared.get(did),
      associatedResources: () => placement.associatedResources(),
      plcClient,
    }),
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

import { snapshotPdsRegistryVerifier } from "./pds/registry-targets.mjs";
import { registryPdsFetch } from "./pds/registry-transport.mjs";
import { createOperationOwnership } from "./accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "./database/drizzle/operation-ownership.js";
import { genesisRotationKeys } from "./plc/policy.js";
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

// Composition only: each operation and its mutable state live with its feature.
export async function createAccounts({
  db,
  config,
  workerId,
  placement,
  registryVerifier,
  registryTransport = registryPdsFetch,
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
    config.pds,
    placement &&
      (async (row) => {
        const claim = ownership.currentClaim;
        if (!claim) return false;
        const saved = await placement.read(claim);
        return Boolean(
          saved &&
          saved.state === "dispatched" &&
          saved.host_id === row.pdsId &&
          saved.public_target === row.pdsUrl,
        );
      }),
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
  return {
    ...shared,
    ...operations,
    placement,
    registryVerifier,
    associatedPds: () =>
      placement ? placement.associatedResources() : Promise.resolve(config.pds),
    resourceFor: async (row) => {
      if (!placement) return config.pds.find((pds) => pds.id === row.pdsId);
      if (!Number.isSafeInteger(row.pdsRevision) || row.pdsRevision < 1)
        return undefined;
      const resource = await placement.resolveLiveAssociated(
        row.pdsId,
        row.pdsRevision,
      );
      return resource && resource.url === row.pdsUrl ? resource : undefined;
    },
    selectRegistrationPds: () =>
      placement ? placement.select() : Promise.resolve(config.pds[0]?.id),
    plcSigner,
    plcClient,
    observeCustody,
    custody,
    // Internal operator harness only. Observation never settles pending dispatch
    // and admission rejects a conflicting operation, including uncertain writes.
    refreshCustodyObservation,
    reconcile: createAccountReconciler({
      db,
      ...shared,
      ...operations,
      refreshCustodyObservation,
    }),
  };
}

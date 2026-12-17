import { createArrivalStorageFixture } from "./arrival-storage-fixture.mjs";
import { openDatabase as openRegistryDatabase } from "../../dist/src/database/connection.js";
import {
  testDatabaseConfiguration as registryDatabaseConfiguration,
  query,
  verifiedUser,
} from "./database-fixture.mjs";
import assert from "node:assert/strict";
import { createArrivalStorage } from "../../dist/src/database/drizzle/migration-arrival.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";

export const hosts = [
  {
    id: "pds1",
    url: "https://pds1.example.test/",
    did: "did:web:pds1.example.test",
  },
  {
    id: "pds2",
    url: "https://pds2.example.test/",
    did: "did:web:pds2.example.test",
  },
];

export const endpoint = hosts[0].url;

export const did = "did:plc:arrivalstorage00000000000";

export const otherDid = "did:plc:arrivalother000000000000";

export const day = 86_400_000;

export const hash = (char) => char.repeat(64);

export const persistedVersion = async (db, operationId) =>
  (
    await query(db, "SELECT version FROM arrivals WHERE operation_id = ?", [
      operationId,
    ])
  )[0].version;

export const head = (char) => "bafyreih".concat(char.repeat(52));

export const sourceKey = await Secp256k1Keypair.create();

export const hotKey = await Secp256k1Keypair.create();

export const reservedKey = await Secp256k1Keypair.create();

export const rotationKeys = [sourceKey.did(), hotKey.did()];

export const sourcePredecessor = await plc.signOperation(
  plc.formatAtprotoOp({
    signingKey: sourceKey.did(),
    handle: "dest.entryway.test",
    pds: endpoint,
    rotationKeys: [sourceKey.did()],
    prev: null,
  }),
  sourceKey,
);

export const source = {
  verificationMethods: sourcePredecessor.verificationMethods,
  services: sourcePredecessor.services,
  alsoKnownAs: sourcePredecessor.alsoKnownAs,
};

export const sourcePlcHead = String(await cidForCbor(sourcePredecessor));

export const preparationAuthority = {
  sourcePredecessor,
  source,
  sourcePlcHead,
  approvedRotationKeys: rotationKeys,
};

export const signed = async (tag = "a", overrides = {}) => {
  const { sig: _sourceSignature, ...sourceUnsigned } = sourcePredecessor;
  const handoff = await plc.signOperation(
    { ...sourceUnsigned, rotationKeys, prev: sourcePlcHead },
    sourceKey,
  );
  const { sig: _handoffSignature, ...handoffUnsigned } = handoff;
  const operation =
    tag === "b"
      ? await plc.signOperation(
          {
            ...handoffUnsigned,
            prev: String(await cidForCbor(handoff)),
            verificationMethods: { atproto: reservedKey.did() },
            services: {
              ...handoffUnsigned.services,
              atproto_pds: {
                type: "AtprotoPersonalDataServer",
                endpoint: new URL(endpoint).origin,
              },
            },
            ...overrides,
          },
          hotKey,
        )
      : await plc.signOperation(
          { ...handoffUnsigned, ...overrides },
          sourceKey,
        );
  const normalized = plc.def.operation.parse(operation);
  return { operation: normalized, cid: String(await cidForCbor(normalized)) };
};

export async function fixture({ stagedHost = false } = {}) {
  const db = await openRegistryDatabase(await registryDatabaseConfiguration());
  const registryFixture = await createArrivalStorageFixture(
    db,
    stagedHost
      ? hosts.map((host) => ({ ...host, stagedIncomingMigration: true }))
      : hosts,
  );
  const { accounts, storage } = registryFixture;
  const authority = {
    readAccount: (value) => accounts.getByDid(value),
    readBinding: (value) => accounts.getVerifiedBinding(value),
    reserveEmailClaim: (email, value, purpose, userId) =>
      accounts.reserveEmail(email, value, purpose, userId),
    reserveHandleClaim: (handle, value) =>
      accounts.reserveHandle(handle, value),
    recordSavedUserBinding: (value, userId) =>
      db.insert(
        "account_bindings",
        { did: value, user_id: userId },
        { ignoreConflict: true },
      ),
    activatePlacedAccount: (subject) => accounts.activatePlacedAccount(subject),
    insertPlacedAccount: (input) =>
      storage.insertAccount(
        {
          did: input.did,
          email: input.email,
          emailVerified: true,
          handle: input.handle,
          pdsId: input.pdsId,
          pdsUrl: input.pdsUrl,
          pdsRevision: input.pdsRevision,
          status: "provisioning",
          createdAt: new Date().toISOString(),
        },
        input.userId,
      ),
  };
  const arrivals = createArrivalStorage(db, authority, registryFixture.offer);
  const ownership = createOperationOwnershipStore(db);
  const claim = await ownership.acquire({
    resource: `arrival:${did}`,
    kind: "public-arrival",
    requestDigest: hash("c"),
    workerId: "worker-1",
    leaseMs: 120_000,
  });
  const prepareUnclaimed = (overrides = {}) =>
    arrivals.createArrival({
      operationId: "op-1",
      did,
      userId: "user-a",
      email: "dest@example.test",
      handle: "dest.entryway.test",
      pdsId: "pds1",
      endpoint,
      pdsRevision: registryFixture.revision,
      stagedIncomingMigration: stagedHost,
      ...preparationAuthority,
      codeHash: hash("a"),
      codeLifetimeMs: day,
      ...overrides,
    });
  // Claiming is the first admitted step, so every helper that allocates, binds,
  // signs or replays works on a claimed arrival.
  const claimArrival = (version, operationId = "op-1", operationDid = did) =>
    arrivals.claimArrival(claim, version, { operationId, did: operationDid });
  const prepare = async (overrides = {}) => {
    const prepared = await prepareUnclaimed(overrides);
    if (prepared.claimOperationId !== null) return prepared;
    const claimed = await claimArrival(
      prepared.version,
      prepared.operationId,
      prepared.did,
    );
    assert.deepEqual(claimed, {
      kind: "applied",
      version: prepared.version + 1,
    });
    return {
      ...prepared,
      claimOperationId: claim.operationId,
      version: claimed.version,
    };
  };
  const allocate = async (
    version,
    operationId = "op-1",
    operationDid = did,
    key = reservedKey.did(),
  ) => {
    await registryFixture.authorizeArrival(claim);
    const intent = await arrivals.recordAllocationIntent(claim, version, {
      operationId,
      did: operationDid,
      pdsId: "pds1",
      endpoint,
    });
    assert.deepEqual(intent, { kind: "applied", version: version + 1 });
    const result = await arrivals.recordReservationResult(
      claim,
      intent.version,
      {
        operationId,
        did: operationDid,
        pdsId: "pds1",
        endpoint,
        signingKey: key,
      },
    );
    assert.deepEqual(result, { kind: "applied", version: version + 2 });
    return result.version;
  };
  const prepareAllocated = async (overrides = {}) =>
    allocate((await prepare(overrides)).version);
  const recordSigned = (version, operation) =>
    arrivals.recordSignedOperation(claim, version, {
      operationId: "op-1",
      did,
      ...operation,
    });
  const bind = (version, overrides = {}) =>
    arrivals.bindProvisionedArrival({
      owner: claim,
      expectedVersion: version,
      operationId: "op-1",
      did,
      userId: "user-a",
      email: "dest@example.test",
      handle: "dest.entryway.test",
      pdsId: "pds1",
      placement: { provisioned: true, deactivationObserved: true },
      ...overrides,
    });
  await verifiedUser(db, "user-a", "dest@example.test");
  return {
    db,
    accounts,
    registryFixture,
    arrivals,
    authority,
    claim,
    ownership,
    prepare,
    prepareUnclaimed,
    claimArrival,
    allocate,
    prepareAllocated,
    recordSigned,
    bind,
  };
}

export const ordinaryAccount = {
  did: otherDid,
  email: "ordinary@example.test",
  handle: "ordinary.entryway.test",
  pdsId: "pds1",
  pdsUrl: endpoint,
  status: "active",
};

export const claimSnapshot = async (db) => {
  const result = {};
  for (const name of [
    "accounts",
    "email_claims",
    "handle_claims",
    "account_bindings",
    "arrivals",
    "arrival_code",
    "migration_reservations",
    "arrival_signed_operations",
    "arrival_reservations",
    "active_did_transfers",
  ])
    result[name] = await query(db, `SELECT * FROM ${name}`);
  return result;
};

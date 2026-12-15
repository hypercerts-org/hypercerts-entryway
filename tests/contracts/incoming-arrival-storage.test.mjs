import { createArrivalStorageFixture } from "../support/arrival-storage-fixture.mjs";
import { openDatabase as openRegistryDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration as registryDatabaseConfiguration } from "../support/database-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  failureTrigger,
  hasFailure,
  query,
  removeFailureTrigger,
  verifiedUser,
  browserSession,
} from "../support/database-fixture.mjs";
import { createArrivalStorage } from "../../dist/src/database/drizzle/migration-arrival.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";

const hosts = [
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
const endpoint = hosts[0].url;
const did = "did:plc:arrivalstorage00000000000";
const otherDid = "did:plc:arrivalother000000000000";
const day = 86_400_000;

const hash = (char) => char.repeat(64);
const persistedVersion = async (db, operationId) =>
  (
    await query(db, "SELECT version FROM arrivals WHERE operation_id = ?", [
      operationId,
    ])
  )[0].version;
const head = (char) => "bafyreih".concat(char.repeat(52));
const publicKey = (char) => "did:key:zQ3sh".concat(char.repeat(44));
const sourceKey = await Secp256k1Keypair.create();
const hotKey = await Secp256k1Keypair.create();
const reservedKey = await Secp256k1Keypair.create();
const rotationKeys = [sourceKey.did(), hotKey.did()];
const sourcePredecessor = await plc.signOperation(
  plc.formatAtprotoOp({
    signingKey: sourceKey.did(),
    handle: "dest.entryway.test",
    pds: endpoint,
    rotationKeys: [sourceKey.did()],
    prev: null,
  }),
  sourceKey,
);
const source = {
  verificationMethods: sourcePredecessor.verificationMethods,
  services: sourcePredecessor.services,
  alsoKnownAs: sourcePredecessor.alsoKnownAs,
};
const sourcePlcHead = String(await cidForCbor(sourcePredecessor));
const preparationAuthority = {
  sourcePredecessor,
  source,
  sourcePlcHead,
  approvedRotationKeys: rotationKeys,
};
const signed = async (tag = "a", overrides = {}) => {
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

async function fixture({ stagedHost = false } = {}) {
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
    bind,
  };
}

const secondUser = {
  operationId: "op-2",
  userId: "user-b",
  email: "second@example.test",
  handle: "second.entryway.test",
  codeHash: hash("b"),
};
const arrivalRows = (db) =>
  query(
    db,
    "SELECT operation_id, did_root, claim_operation_id, active FROM arrivals ORDER BY operation_id",
  );

for (const [profile, options] of [
  ["stock", {}],
  ["staged", { staged: { entrywayKey: hotKey.did(), retireRotationKeys: [] } }],
])
  test(`${profile} incoming admission conflicts with a managed transfer and retries idempotently`, async () => {
    const { db, prepareUnclaimed, claimArrival } = await fixture({
      stagedHost: profile === "staged",
    });
    try {
      const transfers = createActiveDidTransferStore(db);
      const managed = {
        did,
        operationId: "managed-1",
        transferKind: "managed",
      };
      assert.equal(await transfers.claim(managed), true);
      const prepared = await prepareUnclaimed(options);
      const before = await claimSnapshot(db);
      await assert.rejects(claimArrival(prepared.version), {
        code: "OperationConflict",
      });
      assert.deepEqual(await claimSnapshot(db), before);
      assert.equal(await transfers.release(managed), true);
      const beforeRollback = await claimSnapshot(db);
      await assert.rejects(
        db.transact(async () => {
          await claimArrival(prepared.version);
          throw new Error("rollback admission");
        }),
        /rollback admission/,
      );
      assert.deepEqual(await claimSnapshot(db), beforeRollback);
      const claimed = await claimArrival(prepared.version);
      assert.equal(claimed.kind, "applied");
      assert.deepEqual(await claimArrival(prepared.version), {
        kind: "already-settled",
        version: claimed.version,
      });
      assert.equal(await transfers.claim(managed), false);
    } finally {
      await db.close();
    }
  });

test("preparation stores only a code hash and writes no DID root or claim", async () => {
  const { db, arrivals, prepareUnclaimed } = await fixture();
  try {
    const prepared = await prepareUnclaimed();
    assert.equal(prepared.version, 1);
    assert.equal(prepared.generation, 1);
    assert.equal(prepared.signingKey, null);
    assert.equal(prepared.claimOperationId, null);
    assert.equal(prepared.codeDelivered, true);
    assert.deepEqual(await query(db, "SELECT code_hash FROM arrival_code"), [
      { code_hash: hash("a") },
    ]);
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-1",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
    assert.equal(
      await arrivals.consumeArrivalCode({
        codeHash: hash("b"),
        did,
        method: "com.atproto.server.createAccount",
      }),
      null,
    );
    assert.equal(await arrivals.readArrivalAccess(did), null);
    await assert.rejects(prepareUnclaimed({ codeHash: "not-a-digest" }), {
      code: "InvalidAccount",
    });
  } finally {
    await db.close();
  }
});

test("unclaimed preparations for one DID coexist across users and hold no email or handle", async () => {
  const { db, accounts, prepareUnclaimed } = await fixture();
  try {
    await verifiedUser(db, "user-b", "second@example.test");
    await prepareUnclaimed();
    // Even the same email and handle are free: an unclaimed row reserves nothing.
    await prepareUnclaimed({ ...secondUser, handle: "dest.entryway.test" });
    await prepareUnclaimed({
      ...secondUser,
      operationId: "op-3",
      userId: "user-a",
      email: "dest@example.test",
    });
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-2",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
      {
        operation_id: "op-3",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
    assert.deepEqual(
      await query(db, "SELECT user_id FROM arrivals ORDER BY user_id"),
      [{ user_id: "user-a" }, { user_id: "user-b" }],
    );
    // Ordinary writers are not blocked either.
    await accounts.insertAccount({
      ...ordinaryAccount,
      email: "dest@example.test",
      handle: "second.entryway.test",
    });
  } finally {
    await db.close();
  }
});

test("a claimed DID refuses a second claim and a second preparation with OperationPending", async () => {
  const { db, claim, prepare, prepareUnclaimed, claimArrival } =
    await fixture();
  try {
    await verifiedUser(db, "user-b", "second@example.test");
    const competing = await prepareUnclaimed(secondUser);
    await prepare();
    for (const attempt of [
      () => claimArrival(competing.version, "op-2"),
      () => prepareUnclaimed({ ...secondUser, operationId: "op-7" }),
      () => prepareUnclaimed({ operationId: "op-8" }),
    ]) {
      const before = await claimSnapshot(db);
      await assert.rejects(attempt(), {
        code: "OperationPending",
        status: 409,
      });
      assert.deepEqual(await claimSnapshot(db), before);
    }
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-1",
        did_root: did,
        claim_operation_id: claim.operationId,
        active: 1,
      },
      {
        operation_id: "op-2",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
  } finally {
    await db.close();
  }
});

// The adapter reads can miss a racing writer; the unique indexes still decide,
// and the caller must see the contract code, never a raw driver error.
const blindArrivalReads = (db) =>
  new Proxy(db, {
    get(target, key) {
      if (key === "read")
        return (name, options) =>
          name === "arrivals" && options?.limit === undefined
            ? Promise.resolve([])
            : target.read(name, options);
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

test("an incoming transfer claim blocks a competing arrival before its DID index", async () => {
  const { db, authority, claim, prepare, prepareUnclaimed, registryFixture } =
    await fixture();
  try {
    await verifiedUser(db, "user-b", "second@example.test");
    const competing = await prepareUnclaimed(secondUser);
    await prepare();
    const blind = createArrivalStorage(
      blindArrivalReads(db),
      authority,
      registryFixture.offer,
    );
    const before = await claimSnapshot(db);
    await assert.rejects(
      blind.claimArrival(claim, competing.version, {
        operationId: "op-2",
        did,
      }),
      { code: "OperationConflict", status: 409 },
    );
    assert.deepEqual(await claimSnapshot(db), before);
  } finally {
    await db.close();
  }
});

for (const [index, code] of [
  ["DID", "OperationPending"],
  ["handle", "HandleNotAvailable"],
])
  test(`a ${index} unique violation at claim maps to ${code}`, async () => {
    const {
      db,
      authority,
      claim,
      ownership,
      prepare,
      prepareUnclaimed,
      registryFixture,
    } = await fixture();
    try {
      await verifiedUser(db, "user-b", "second@example.test");
      const racing =
        index === "DID"
          ? secondUser
          : { ...secondUser, did: otherDid, handle: "dest.entryway.test" };
      const competing = await prepareUnclaimed(racing);
      await prepare();
      if (index === "DID") {
        // Exercise the index as a defense against inconsistent persisted state,
        // independently of the active-transfer fence tested above.
        assert.equal(
          await createActiveDidTransferStore(db).release({
            did,
            operationId: "op-1",
            transferKind: "incoming",
          }),
          true,
        );
      }
      const owner =
        index === "DID"
          ? claim
          : await ownership.acquire({
              resource: `arrival:${otherDid}`,
              kind: "public-arrival",
              requestDigest: hash("e"),
              workerId: "worker-2",
              leaseMs: 120_000,
            });
      const blind = createArrivalStorage(
        blindArrivalReads(db),
        authority,
        registryFixture.offer,
      );
      const before = await claimSnapshot(db);
      await assert.rejects(
        blind.claimArrival(owner, competing.version, {
          operationId: "op-2",
          did: racing.did ?? did,
        }),
        (error) => {
          assert.equal(error.code, code);
          assert.equal(error.name, "DomainError");
          assert.doesNotMatch(error.message, /second@example|insert into/i);
          return true;
        },
      );
      assert.deepEqual(await claimSnapshot(db), before);
    } finally {
      await db.close();
    }
  });

test("re-preparing replaces the same user's unclaimed preparation atomically", async () => {
  const { db, accounts, prepareUnclaimed } = await fixture();
  try {
    await prepareUnclaimed();
    // A refused replacement leaves the earlier preparation live.
    await accounts.insertAccount({
      ...ordinaryAccount,
      handle: "taken.entryway.test",
    });
    await assert.rejects(
      prepareUnclaimed({ operationId: "op-2", handle: "taken.entryway.test" }),
      { code: "HandleNotAvailable" },
    );
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-1",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
    const replacement = await prepareUnclaimed({
      operationId: "op-3",
      codeHash: hash("c"),
    });
    assert.equal(replacement.operationId, "op-3");
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-3",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
    assert.deepEqual(
      await query(db, "SELECT operation_id, code_hash FROM arrival_code"),
      [{ operation_id: "op-3", code_hash: hash("c") }],
    );
    assert.equal(
      await db.read("arrivals").then((rows) => rows.length),
      1,
      "no history row remains",
    );
  } finally {
    await db.close();
  }
});

test("concurrent preparations by one user leave one row and only contract errors", async () => {
  const { db, prepareUnclaimed } = await fixture();
  try {
    const results = await Promise.allSettled([
      prepareUnclaimed({ operationId: "op-1", codeHash: hash("a") }),
      prepareUnclaimed({ operationId: "op-2", codeHash: hash("b") }),
      prepareUnclaimed({ operationId: "op-3", codeHash: hash("c") }),
    ]);
    assert.equal(
      results.some(({ status }) => status === "fulfilled"),
      true,
    );
    for (const result of results)
      if (result.status === "rejected")
        assert.equal(
          result.reason.code,
          "OperationConflict",
          String(result.reason.stack ?? result.reason),
        );
    assert.equal(
      (await query(db, "SELECT operation_id FROM arrivals")).length,
      1,
    );
    assert.equal(
      (await query(db, "SELECT operation_id FROM arrival_code")).length,
      1,
    );
  } finally {
    await db.close();
  }
});

const lapse = (db, operationId = "op-1") =>
  query(
    db,
    "UPDATE arrival_code SET issued_at = ?, expires_at = ? WHERE operation_id = ?",
    [Date.now() - day, Date.now() - 1, operationId],
    "run",
  );

test("an expired unclaimed preparation is deleted when found", async () => {
  for (const found of [
    "read",
    "aggregate",
    "consume",
    "rotate",
    "claim",
    "cancel",
    "prepare",
  ]) {
    const { db, arrivals, prepareUnclaimed, claimArrival } = await fixture();
    try {
      const prepared = await prepareUnclaimed();
      await lapse(db);
      const find = {
        read: () => arrivals.readArrival("op-1", "user-a"),
        aggregate: () => arrivals.readArrivalAggregate("op-1", "user-a"),
        consume: () =>
          arrivals.consumeArrivalCode({
            codeHash: hash("a"),
            did,
            method: "com.atproto.server.createAccount",
          }),
        rotate: () =>
          arrivals.rotateArrivalCode({
            operationId: "op-1",
            expectedVersion: prepared.version,
            ownerUserId: "user-a",
            codeHash: hash("b"),
            codeLifetimeMs: day,
          }),
        claim: () => claimArrival(prepared.version),
        cancel: () =>
          arrivals.cancelArrival(
            cancelInput({ expectedVersion: prepared.version }),
          ),
        prepare: () => prepareUnclaimed(),
      }[found];
      if (["read", "aggregate", "consume"].includes(found))
        assert.equal(await find(), null);
      else if (found === "cancel") await find();
      else await assert.rejects(find(), { code: "OperationConflict" });
      assert.deepEqual(await query(db, "SELECT * FROM arrivals"), [], found);
      assert.deepEqual(
        await query(db, "SELECT * FROM arrival_code"),
        [],
        found,
      );
    } finally {
      await db.close();
    }
  }
});

test("a claimed arrival does not expire with its code", async () => {
  const { db, arrivals, prepare } = await fixture();
  try {
    await prepare();
    await lapse(db);
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).operationId,
      "op-1",
    );
    assert.equal((await query(db, "SELECT * FROM arrivals")).length, 1);
  } finally {
    await db.close();
  }
});

test("a claimed retry is settled only under the current fence and admission", async () => {
  const { db, arrivals, claim, prepareUnclaimed, claimArrival } =
    await fixture();
  try {
    const prepared = await prepareUnclaimed();
    const claimed = await claimArrival(prepared.version);
    const retry = (owner) =>
      arrivals.claimArrival(owner, prepared.version, {
        operationId: "op-1",
        did,
      });
    await assert.rejects(retry({ ...claim, fence: claim.fence + 1 }), {
      code: "OperationLeaseLost",
    });
    assert.equal(await persistedVersion(db, "op-1"), claimed.version);
    await query(
      db,
      "UPDATE authority_operations SET lease_expires_at = ? WHERE id = ?",
      [Date.now() - 1_000, claim.operationId],
      "run",
    );
    await assert.rejects(retry(claim), { code: "OperationLeaseLost" });
    assert.equal(await persistedVersion(db, "op-1"), claimed.version);
  } finally {
    await db.close();
  }
});

test("claiming is exact, owner-bound and refused for another claim or a stale version", async () => {
  const { db, arrivals, claim, ownership, prepareUnclaimed, claimArrival } =
    await fixture();
  try {
    const prepared = await prepareUnclaimed();
    await assert.rejects(claimArrival(prepared.version + 1), {
      code: "OperationConflict",
    });
    await assert.rejects(
      arrivals.claimArrival(
        { ...claim, fence: claim.fence + 1 },
        prepared.version,
        {
          operationId: "op-1",
          did,
        },
      ),
      { code: "OperationLeaseLost" },
    );
    await assert.rejects(claimArrival(prepared.version, "op-1", otherDid), {
      code: "OperationConflict",
    });
    await assert.rejects(claimArrival(prepared.version, "op-missing"), {
      code: "AccountNotFound",
    });
    const unrelated = await ownership.acquire({
      resource: `arrival:${otherDid}`,
      kind: "public-arrival",
      requestDigest: hash("e"),
      workerId: "worker-2",
      leaseMs: 120_000,
    });
    await assert.rejects(
      arrivals.claimArrival(unrelated, prepared.version, {
        operationId: "op-1",
        did,
      }),
      { code: "OperationConflict" },
    );
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-1",
        did_root: null,
        claim_operation_id: null,
        active: 1,
      },
    ]);
    assert.equal(await persistedVersion(db, "op-1"), prepared.version);

    const claimed = await claimArrival(prepared.version);
    assert.deepEqual(claimed, {
      kind: "applied",
      version: prepared.version + 1,
    });
    assert.deepEqual(await arrivalRows(db), [
      {
        operation_id: "op-1",
        did_root: did,
        claim_operation_id: claim.operationId,
        active: 1,
      },
    ]);
    assert.deepEqual(await claimArrival(prepared.version), {
      kind: "already-settled",
      version: claimed.version,
    });
    assert.equal(await persistedVersion(db, "op-1"), claimed.version);
    await assert.rejects(
      arrivals.claimArrival(unrelated, claimed.version, {
        operationId: "op-1",
        did,
      }),
      { code: "OperationConflict" },
    );
  } finally {
    await db.close();
  }
});

test("the claim owner cannot write a sibling unclaimed preparation for the same DID", async () => {
  const { db, arrivals, claim, prepare, prepareUnclaimed } = await fixture();
  try {
    await verifiedUser(db, "user-b", "second@example.test");
    const sibling = await prepareUnclaimed(secondUser);
    await prepare();
    const tuple = { operationId: "op-2", did, pdsId: "pds1", endpoint };
    const signedHandoff = await signed();
    const before = await claimSnapshot(db);
    for (const write of [
      () => arrivals.recordAllocationIntent(claim, sibling.version, tuple),
      () =>
        arrivals.recordSignedOperation(claim, sibling.version, {
          ...tuple,
          kind: "handoff",
          ...signedHandoff,
        }),
      () =>
        arrivals.retainUncertainAttempt(claim, sibling.version, {
          ...tuple,
          reason: "lost-response",
        }),
    ])
      await assert.rejects(write(), { code: "OperationConflict" });
    assert.deepEqual(await claimSnapshot(db), before);
  } finally {
    await db.close();
  }
});

test("the access projection reads claimed arrivals only", async () => {
  const { db, arrivals, prepareUnclaimed, claimArrival } = await fixture();
  try {
    await verifiedUser(db, "user-b", "second@example.test");
    const earlier = await prepareUnclaimed();
    const later = await prepareUnclaimed(secondUser);
    assert.equal(await arrivals.readArrivalAccess(did), null);
    await claimArrival(later.version, "op-2");
    const access = await arrivals.readArrivalAccess(did);
    assert.equal(access.operationId, "op-2");
    assert.equal(access.userId, "user-b");
    assert.equal(earlier.operationId, "op-1");
  } finally {
    await db.close();
  }
});

test("preparation rejects an approved rotation list that removes or over-extends the predecessor keys", async () => {
  const { db, prepareUnclaimed } = await fixture();
  try {
    for (const approvedRotationKeys of [
      [hotKey.did(), reservedKey.did()],
      [reservedKey.did(), sourceKey.did(), hotKey.did()],
      [sourceKey.did(), hotKey.did(), reservedKey.did()],
    ])
      await assert.rejects(prepareUnclaimed({ approvedRotationKeys }), {
        code: "InvalidAccount",
      });
    assert.deepEqual(await query(db, "SELECT * FROM arrivals"), []);
    await prepareUnclaimed();
  } finally {
    await db.close();
  }
});

test("arrival preparation requires the saved verified user, a configured host and a 24 hour lifetime", async () => {
  const { db, prepare } = await fixture();
  try {
    await verifiedUser(db, "user-b", "unverified@example.test");
    for (const unverified of [
      { userId: "user-b", email: "someone-else@example.test" },
      { userId: "user-missing" },
    ])
      await assert.rejects(prepare(unverified), { code: "AccountMismatch" });
    await assert.rejects(prepare({ pdsId: "pds2" }), {
      code: "OperationConflict",
    });
    await assert.rejects(prepare({ endpoint: hosts[1].url }), {
      code: "OperationConflict",
    });
    for (const codeLifetimeMs of [day + 1, 8 * day, 0, -day, 1.5])
      await assert.rejects(prepare({ codeLifetimeMs }), {
        code: "InvalidAccount",
      });
    assert.equal(
      (await query(db, "SELECT operation_id FROM arrivals")).length,
      0,
    );
    const shorter = await prepare({ codeLifetimeMs: 3_600_000 });
    assert.equal(shorter.codeExpiresAt > Date.now(), true);
  } finally {
    await db.close();
  }
});

test("arrival code expiry is issued from database time, not the application clock", async () => {
  const { db, prepare, arrivals } = await fixture();
  try {
    // Application clock ahead of the database clock by a few seconds.
    const databaseNow = Date.now() - 5_000;
    db.databaseTime = async () => databaseNow;
    const prepared = await prepare({ codeLifetimeMs: day });
    assert.equal(prepared.codeExpiresAt, databaseNow + day);
    const rotated = await arrivals.rotateArrivalCode({
      operationId: prepared.operationId,
      expectedVersion: prepared.version,
      ownerUserId: "user-a",
      codeHash: hash("b"),
      codeLifetimeMs: day,
    });
    assert.equal(rotated.codeExpiresAt, databaseNow + day);
  } finally {
    await db.close();
  }
});

test("arrival code expiry is bounded to 24 hours by the database, not only by the adapter", async () => {
  const { db } = await fixture();
  try {
    const now = Date.now();
    await query(
      db,
      "INSERT INTO arrivals (operation_id, did, did_root, active, user_id, email, handle, pds_id, endpoint, source_plc_head, source_predecessor, source_facts, approved_rotation_keys, version, generation, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, '{}', '{}', '[]', 1, 1, ?, ?)",
      [
        "op-direct",
        did,
        null,
        "user-a",
        "direct@example.test",
        "direct.entryway.test",
        "pds1",
        endpoint,
        head("a"),
        now,
        now,
      ],
      "run",
    );
    for (const expires_at of [now + day + 1, now + 8 * day]) {
      await assert.rejects(
        query(
          db,
          "INSERT INTO arrival_code (operation_id, code_hash, generation, issued_at, expires_at) VALUES (?, ?, 1, ?, ?)",
          ["op-direct", hash("f"), now, expires_at],
          "run",
        ),
        hasFailure("arrival_code_ceiling"),
      );
    }
    await assert.rejects(
      query(
        db,
        "INSERT INTO arrival_code (operation_id, code_hash, generation, issued_at, expires_at) VALUES (?, ?, 1, ?, ?)",
        ["op-direct", hash("f"), now, now - 1],
        "run",
      ),
      hasFailure("arrival_code_lifetime"),
    );
    await query(
      db,
      "INSERT INTO arrival_code (operation_id, code_hash, generation, issued_at, expires_at) VALUES (?, ?, 1, ?, ?)",
      ["op-direct", hash("f"), now, now + day],
      "run",
    );
    assert.deepEqual(
      await query(
        db,
        "SELECT issued_at, expires_at FROM arrival_code WHERE operation_id = ?",
        ["op-direct"],
      ),
      [{ issued_at: now, expires_at: now + day }],
    );
  } finally {
    await db.close();
  }
});

for (const action of ["rotateArrivalCode", "cancelArrival"])
  test(`${action} hides unknown and nonowner arrivals without mutation`, async () => {
    for (const state of ["pending", "intent", "reserved", "cancelled"]) {
      const { db, arrivals, claim, prepare, prepareUnclaimed, allocate } =
        await fixture();
      try {
        const prepared =
          state === "cancelled" ? await prepareUnclaimed() : await prepare();
        let version = prepared.version;
        if (state === "intent")
          version = (
            await arrivals.recordAllocationIntent(claim, version, {
              operationId: "op-1",
              did,
              pdsId: "pds1",
              endpoint,
            })
          ).version;
        if (state === "reserved") version = await allocate(version);
        if (state === "cancelled")
          version = (
            await arrivals.cancelArrival({
              operationId: "op-1",
              expectedVersion: version,
              ownerUserId: "user-a",
            })
          ).version;
        const snapshot = async () => ({
          arrivals: await query(db, "SELECT * FROM arrivals"),
          codes: await query(db, "SELECT * FROM arrival_code"),
          reservations: await query(db, "SELECT * FROM arrival_reservations"),
          ownership: await query(db, "SELECT * FROM authority_operations"),
        });
        const before = await snapshot();
        for (const expectedVersion of [version, version - 1, -1, 1.5, NaN]) {
          const errors = [];
          for (const operationId of ["op-missing", "op-1"]) {
            await assert.rejects(
              arrivals[action]({
                owner: claim,
                operationId,
                expectedVersion,
                ownerUserId: "user-b",
                codeHash: hash("b"),
                codeLifetimeMs: day,
                noRemoteObligation: true,
                plcStateUnchanged: true,
              }),
              (error) => {
                const shape = {
                  code: error.code,
                  status: error.status,
                  message: error.message,
                };
                assert.deepEqual(shape, {
                  code: "AccountNotFound",
                  status: 404,
                  message: "Arrival not found",
                });
                errors.push(shape);
                return true;
              },
            );
            assert.deepEqual(await snapshot(), before);
          }
          assert.deepEqual(errors[0], errors[1]);
        }
      } finally {
        await db.close();
      }
    }
  });

test("arrival code rotation invalidates the previous generation and cannot redirect placement", async () => {
  const { db, arrivals, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const rotated = await arrivals.rotateArrivalCode({
      operationId: "op-1",
      expectedVersion: prepared.version,
      ownerUserId: "user-a",
      codeHash: hash("b"),
      codeLifetimeMs: day,
    });
    assert.equal(rotated.generation, 2);
    for (const [codeHash, expected] of [
      [hash("a"), null],
      [hash("b"), "op-1"],
    ])
      assert.equal(
        (
          await arrivals.consumeArrivalCode({
            codeHash,
            did,
            method: "com.atproto.server.createAccount",
          })
        )?.operationId ?? null,
        expected,
      );
    await verifiedUser(db, "user-b", "intruder@example.test");
    await assert.rejects(
      arrivals.rotateArrivalCode({
        operationId: "op-1",
        expectedVersion: prepared.version,
        ownerUserId: "user-a",
        codeHash: hash("c"),
        codeLifetimeMs: day,
      }),
      { code: "OperationConflict" },
    );
    await assert.rejects(
      arrivals.rotateArrivalCode({
        operationId: "op-1",
        expectedVersion: rotated.version,
        ownerUserId: "user-b",
        codeHash: hash("c"),
        codeLifetimeMs: day,
      }),
      { code: "AccountNotFound", status: 404, message: "Arrival not found" },
    );

    assert.equal(await arrivals.readArrival("op-1", "user-b"), null);
    assert.equal((await prepare()).operationId, "op-1");

    const rotatedAgain = await arrivals.rotateArrivalCode({
      operationId: "op-1",
      expectedVersion: rotated.version,
      ownerUserId: "user-a",
      codeHash: hash("c"),
      codeLifetimeMs: day,
    });
    assert.equal(rotatedAgain.generation, 3);
    assert.equal(
      await arrivals.consumeArrivalCode({
        codeHash: hash("b"),
        did,
        method: "com.atproto.server.createAccount",
      }),
      null,
    );
    await allocate(rotatedAgain.version);
    const consumed = await arrivals.consumeArrivalCode({
      codeHash: hash("c"),
      did,
      method: "com.atproto.server.createAccount",
    });
    assert.equal(consumed.signingKey, reservedKey.did());
    assert.deepEqual(consumed, await arrivals.readArrival("op-1", "user-a"));
    assert.equal((await arrivals.readArrival("op-1", "user-a")).generation, 3);
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).signingKey,
      reservedKey.did(),
    );
  } finally {
    await db.close();
  }
});

test("allocation intent is durable before dispatch and the tuple is immutable", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    assert.deepEqual(intent, { kind: "applied", version: 3 });
    assert.deepEqual(
      await query(
        db,
        "SELECT signing_key, uncertain_reason FROM arrival_reservations",
      ),
      [{ signing_key: null, uncertain_reason: null }],
    );
    await assert.rejects(
      arrivals.recordReservationResult(claim, intent.version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: "did:key:zPrivateMaterial",
      }),
      { code: "InvalidAccount" },
    );
    for (const redirect of [
      { pdsId: "pds2", endpoint: hosts[1].url },
      { pdsId: "pds1", endpoint: hosts[1].url },
      { did: otherDid },
    ])
      await assert.rejects(
        arrivals.recordAllocationIntent(claim, intent.version, {
          operationId: "op-1",
          did,
          pdsId: "pds1",
          endpoint,
          ...redirect,
        }),
        { code: "OperationConflict" },
      );
    assert.deepEqual(await arrivals.readArrivalAccess(did), {
      operationId: "op-1",
      version: 3,
      did,
      userId: "user-a",
      pdsId: "pds1",
      pdsRevision: prepared.pdsRevision,
      provisioned: false,
      deactivationObserved: false,
      bound: false,
      complete: false,
      unresolvedAttempt: false,
    });
  } finally {
    await db.close();
  }
});

test("a validated reservation result is conditional and a changed key is recorded as uncertain", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    assert.deepEqual(
      await arrivals.recordReservationResult(claim, version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: reservedKey.did(),
      }),
      { kind: "applied", version: version + 1 },
    );
    const handoff = await signed();
    const handedOff = await arrivals.recordSignedOperation(claim, version + 1, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    const differing = {
      operationId: "op-1",
      did,
      pdsId: "pds1",
      endpoint,
      signingKey: publicKey("n"),
    };
    assert.deepEqual(
      await arrivals.recordReservationResult(
        claim,
        handedOff.version,
        differing,
      ),
      { kind: "reconciliation-required", reason: "saved-key-differs" },
    );
    const divergedVersion = await persistedVersion(db, "op-1");
    assert.equal(divergedVersion, handedOff.version + 1);
    assert.deepEqual(
      await query(
        db,
        "SELECT signing_key, uncertain_reason FROM arrival_reservations",
      ),
      [
        {
          signing_key: reservedKey.did(),
          uncertain_reason: "saved-key-differs",
        },
      ],
    );
    assert.deepEqual(
      (await query(db, "SELECT reason FROM arrival_attempts")).map(
        ({ reason }) => reason,
      ),
      ["saved-key-differs"],
    );
    assert.equal(
      (await arrivals.readArrivalAccess(did)).unresolvedAttempt,
      true,
    );

    // Every later step refuses and writes nothing.
    const before = {
      arrivals: await query(db, "SELECT * FROM arrivals"),
      signed: await query(db, "SELECT * FROM arrival_signed_operations"),
      accounts: await query(db, "SELECT * FROM accounts"),
    };
    await assert.rejects(bind(divergedVersion), {
      code: "OperationRecoveryRequired",
    });
    await assert.rejects(
      arrivals.recordSignedOperation(claim, divergedVersion, {
        kind: "destination-move",
        operationId: "op-1",
        did,
        repositoryKey: reservedKey.did(),
        ...(await signed("b")),
      }),
      { code: "OperationRecoveryRequired" },
    );
    await assert.rejects(
      arrivals.rotateArrivalCode({
        operationId: "op-1",
        expectedVersion: divergedVersion,
        ownerUserId: "user-a",
        codeHash: hash("b"),
        codeLifetimeMs: day,
      }),
      { code: "OperationRecoveryRequired" },
    );
    await assert.rejects(
      arrivals.recordReservationResult(claim, divergedVersion, differing),
      { code: "OperationRecoveryRequired" },
    );
    assert.deepEqual(
      {
        arrivals: await query(db, "SELECT * FROM arrivals"),
        signed: await query(db, "SELECT * FROM arrival_signed_operations"),
        accounts: await query(db, "SELECT * FROM accounts"),
      },
      before,
    );

    await assert.rejects(
      arrivals.recordReservationResult(
        { ...claim, fence: claim.fence - 1 },
        divergedVersion,
        { ...differing, signingKey: reservedKey.did() },
      ),
      { code: "OperationLeaseLost" },
    );
    await assert.rejects(
      arrivals.recordReservationResult(claim, version, differing),
      { code: "OperationConflict" },
    );
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).signingKey,
      reservedKey.did(),
    );
  } finally {
    await db.close();
  }
});

test("a fresh staged key is recorded only after the arrival's settled creation", async () => {
  const { db, arrivals, claim, prepare, registryFixture } = await fixture({
    stagedHost: true,
  });
  try {
    const prepared = await prepare({
      staged: { entrywayKey: hotKey.did(), retireRotationKeys: [] },
    });
    await registryFixture.authorizeArrival(claim);
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    const result = {
      operationId: "op-1",
      did,
      pdsId: "pds1",
      endpoint,
      signingKey: reservedKey.did(),
    };
    const attempt = (reason) =>
      db.insert("arrival_attempts", {
        attempt_binding: `op-1:external:${reason}`,
        ownership_operation_id: claim.operationId,
        attempt_id: reason,
        operation_id: "op-1",
        reason,
        recorded_at: 1,
        fence: claim.fence,
      });
    // Only a settled creation receipt proves the account exists; an
    // associated but unsettled one does not.
    for (const reason of [null, "external:incoming-creation"]) {
      if (reason) await attempt(reason);
      await assert.rejects(
        arrivals.recordReservationResult(claim, intent.version, result),
        { code: "OperationConflict" },
      );
    }
    assert.deepEqual(
      await query(db, "SELECT signing_key FROM arrival_reservations"),
      [{ signing_key: null }],
    );
    await attempt("settled:incoming-creation");
    assert.deepEqual(
      await arrivals.recordReservationResult(claim, intent.version, result),
      { kind: "applied", version: intent.version + 1 },
    );
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).signingKey,
      reservedKey.did(),
    );
  } finally {
    await db.close();
  }
});

test("the reserved KEM key is stored with the signing key and a changed one is recorded as uncertain", async () => {
  const { db, arrivals, claim, prepare, registryFixture } = await fixture();
  try {
    const prepared = await prepare();
    await registryFixture.authorizeArrival(claim);
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    const version = intent.version;
    const reservation = {
      operationId: "op-1",
      did,
      pdsId: "pds1",
      endpoint,
      signingKey: reservedKey.did(),
    };
    const kemKey = publicKey("k");
    assert.deepEqual(
      await arrivals.recordReservationResult(claim, version, {
        ...reservation,
        kemKey,
      }),
      { kind: "applied", version: version + 1 },
    );
    assert.deepEqual(
      await query(db, "SELECT signing_key, kem_key FROM arrival_reservations"),
      [{ signing_key: reservedKey.did(), kem_key: kemKey }],
    );
    assert.equal((await arrivals.readArrival("op-1", "user-a")).kemKey, kemKey);
    assert.deepEqual(
      await arrivals.recordReservationResult(claim, version + 1, {
        ...reservation,
        kemKey: publicKey("m"),
      }),
      { kind: "reconciliation-required", reason: "saved-key-differs" },
    );
    await assert.rejects(
      arrivals.recordReservationResult(claim, version + 1, {
        ...reservation,
        kemKey: "not-a-key",
      }),
      { code: "InvalidAccount" },
    );
  } finally {
    await db.close();
  }
});

test("an uncertain allocation retains recovery and permits no automatic retry", async () => {
  const { db, accounts, arrivals, claim, prepare, bind } = await fixture();
  try {
    const prepared = await prepare();
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    const uncertain = await arrivals.retainUncertainAttempt(
      claim,
      intent.version,
      {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        reason: "lost-response",
      },
    );
    assert.deepEqual(uncertain, {
      kind: "reconciliation-required",
      reason: "uncertain-attempt",
    });
    assert.deepEqual(
      await query(
        db,
        "SELECT reason, fence FROM arrival_attempts WHERE operation_id = ?",
        ["op-1"],
      ),
      [{ reason: "lost-response", fence: claim.fence }],
    );
    assert.equal(
      (await arrivals.readArrivalAccess(did)).unresolvedAttempt,
      true,
    );
    const currentVersion = (await arrivals.readArrival("op-1", "user-a"))
      .version;
    await assert.rejects(
      arrivals.recordReservationResult(claim, currentVersion, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: publicKey("n"),
      }),
      { code: "OperationRecoveryRequired" },
    );
    await assert.rejects(
      bind((await arrivals.readArrival("op-1", "user-a")).version),
      { code: "OperationRecoveryRequired" },
    );
    await assert.rejects(
      arrivals.cancelArrival({
        owner: claim,
        operationId: "op-1",
        expectedVersion: (await arrivals.readArrival("op-1", "user-a")).version,
        ownerUserId: "user-a",
        noRemoteObligation: true,
        plcStateUnchanged: true,
      }),
      { code: "OperationRecoveryRequired" },
    );
    assert.equal(await accounts.getByDid(did), null);
  } finally {
    await db.close();
  }
});

test("allocation intent rolls back with any later failure in the same transaction", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    await failureTrigger(db, "fail_family", "arrival_families", "injected");
    await assert.rejects(
      db.transact(async () => {
        await arrivals.recordAllocationIntent(claim, prepared.version, {
          operationId: "op-1",
          did,
          pdsId: "pds1",
          endpoint,
        });
        await db.insert("arrival_families", {
          family_id: "family-rollback",
          operation_id: "op-1",
          pds_id: "pds1",
          created_at: Date.now(),
          revoked_at: null,
        });
      }),
      hasFailure("injected"),
    );
    await removeFailureTrigger(db, "fail_family", "arrival_families");
    assert.deepEqual(
      await query(db, "SELECT operation_id FROM arrival_reservations"),
      [],
    );
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).version,
      prepared.version,
    );
    const retried = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    assert.deepEqual(retried, {
      kind: "applied",
      version: prepared.version + 1,
    });
    assert.equal(await persistedVersion(db, "op-1"), retried.version);
  } finally {
    await db.close();
  }
});

test("a lost result persistence leaves the intent retained and requires reconciliation", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    const dispatched = publicKey("q");
    await query(
      db,
      db.backend === "sqlite"
        ? "CREATE TRIGGER fail_result BEFORE UPDATE ON arrival_reservations BEGIN SELECT RAISE(ABORT, 'injected'); END"
        : "CREATE FUNCTION fail_result() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$",
      [],
      "run",
    );
    if (db.backend === "postgresql")
      await query(
        db,
        "CREATE TRIGGER fail_result BEFORE UPDATE ON arrival_reservations FOR EACH ROW EXECUTE FUNCTION fail_result()",
        [],
        "run",
      );
    await assert.rejects(
      arrivals.recordReservationResult(claim, intent.version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: dispatched,
      }),
      hasFailure("injected"),
    );
    await query(
      db,
      db.backend === "sqlite"
        ? "DROP TRIGGER fail_result"
        : "DROP TRIGGER fail_result ON arrival_reservations",
      [],
      "run",
    );
    if (db.backend === "postgresql")
      await query(db, "DROP FUNCTION fail_result()", [], "run");
    const retained = await query(
      db,
      "SELECT signing_key, uncertain_reason FROM arrival_reservations WHERE operation_id = ?",
      ["op-1"],
    );
    assert.deepEqual(retained, [{ signing_key: null, uncertain_reason: null }]);
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).version,
      intent.version,
    );
    const uncertain = await arrivals.retainUncertainAttempt(
      claim,
      intent.version,
      {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        reason: "result-persistence-lost",
      },
    );
    assert.deepEqual(uncertain, {
      kind: "reconciliation-required",
      reason: "uncertain-attempt",
    });
    assert.equal(
      (await arrivals.readArrivalAccess(did)).unresolvedAttempt,
      true,
    );
    await assert.rejects(
      arrivals.recordReservationResult(
        claim,
        (await arrivals.readArrival("op-1", "user-a")).version,
        {
          operationId: "op-1",
          did,
          pdsId: "pds1",
          endpoint,
          signingKey: dispatched,
        },
      ),
      { code: "OperationRecoveryRequired" },
    );
    assert.equal(
      (await query(db, "SELECT signing_key FROM arrival_reservations"))[0]
        .signing_key,
      null,
    );
  } finally {
    await db.close();
  }
});

test("two concurrent reservation results resolve to one saved key and one version", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    const intent = await arrivals.recordAllocationIntent(
      claim,
      prepared.version,
      { operationId: "op-1", did, pdsId: "pds1", endpoint },
    );
    const results = await Promise.allSettled([
      arrivals.recordReservationResult(claim, intent.version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: reservedKey.did(),
      }),
      arrivals.recordReservationResult(claim, intent.version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: publicKey("n"),
      }),
    ]);
    const outcomes = results.map((result) =>
      result.status === "fulfilled"
        ? result.value
        : { kind: "rejected", code: result.reason.code },
    );
    const applied = outcomes.filter(({ kind }) => kind === "applied");
    const lost = outcomes.filter(({ kind }) => kind !== "applied");
    assert.equal(applied.length, 1);
    assert.equal(lost.length, 1);
    assert.equal(
      lost[0].kind === "reconciliation-required"
        ? lost[0].reason === "saved-key-differs"
        : lost[0].code === "OperationConflict",
      true,
    );
    assert.equal(await persistedVersion(db, "op-1"), applied[0].version);
    assert.equal(
      (
        await query(
          db,
          "SELECT signing_key FROM arrival_reservations WHERE operation_id = ?",
          ["op-1"],
        )
      )[0].signing_key,
      (await arrivals.readArrival("op-1", "user-a")).signingKey,
    );
  } finally {
    await db.close();
  }
});

test("immutable method admission checks proof once, permits handoff then creation and fences retries", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    const facts = {
      operationId: "op-1",
      did,
      method: "com.atproto.identity.submitPlcOperation",
      requestDigest: hash("d"),
      credentialIssuer: did,
      credentialJti: "handoff-token",
    };
    const proof = { codeHash: hash("a"), codeGeneration: 1 };
    await assert.rejects(
      arrivals.recordArrivalReplay(claim, prepared.version, facts, {
        ...proof,
        codeHash: hash("b"),
      }),
      { code: "AccountMismatch" },
    );
    assert.equal(await persistedVersion(db, "op-1"), prepared.version);
    assert.deepEqual(
      await arrivals.recordArrivalReplay(claim, prepared.version, facts, proof),
      { operationId: "op-1", generation: 1 },
    );
    assert.deepEqual(
      await arrivals.recordArrivalReplay(claim, 2, facts, {
        codeHash: "expired",
        codeGeneration: 0,
      }),
      { operationId: "op-1", generation: 1 },
    );
    assert.equal(await persistedVersion(db, "op-1"), 3);
    await assert.rejects(
      arrivals.recordArrivalReplay(
        claim,
        3,
        { ...facts, requestDigest: hash("e") },
        proof,
      ),
      { code: "OperationConflict" },
    );
    await assert.rejects(
      arrivals.recordArrivalReplay(
        claim,
        3,
        { ...facts, method: "com.atproto.server.createAccount" },
        proof,
      ),
      { code: "OperationConflict" },
    );
    await arrivals.recordArrivalReplay(
      claim,
      3,
      {
        ...facts,
        method: "com.atproto.server.createAccount",
        credentialJti: "create-token",
      },
      proof,
    );
    await assert.rejects(
      arrivals.recordArrivalReplay(
        { ...claim, fence: claim.fence + 1 },
        2,
        facts,
        proof,
      ),
      { code: "OperationLeaseLost" },
    );
    assert.equal((await db.read("arrival_replay")).length, 2);
  } finally {
    await db.close();
  }
});

test("binding commits saved user, account, claims and placement only with observed evidence", async () => {
  const { db, accounts, arrivals, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    for (const placement of [
      { provisioned: false, deactivationObserved: true },
      { provisioned: true, deactivationObserved: false },
      { provisioned: false, deactivationObserved: false },
    ])
      await assert.rejects(bind(version, { placement }), {
        code: "OperationConflict",
      });
    assert.equal(await accounts.getByDid(did), null);
    assert.equal(await accounts.hasPendingExternalMigration(did), true);

    const bound = await bind(version);
    assert.equal(bound.kind, "applied");
    assert.equal((await accounts.getByDid(did))?.status, "provisioning");
    assert.equal((await accounts.getVerifiedBinding(did))?.userId, "user-a");
    assert.deepEqual(await accounts.listEmailClaims("dest@example.test"), [
      { did, purpose: "primary" },
    ]);
    assert.equal(await accounts.getHandleClaim("dest.entryway.test"), did);
    assert.equal((await arrivals.readArrivalAccess(did)).bound, true);
    assert.equal((await arrivals.readArrivalAccess(did)).complete, false);

    const beforeRetry = await claimSnapshot(db);
    for (const expectedVersion of [version, bound.version]) {
      assert.deepEqual(await bind(expectedVersion), {
        kind: "already-settled",
        version: bound.version,
      });
      assert.deepEqual(await claimSnapshot(db), beforeRetry);
    }
    await verifiedUser(db, "user-b", "intruder@example.test");
    await assert.rejects(bind(bound.version, { userId: "user-b" }), {
      code: "OperationConflict",
    });
    assert.equal((await query(db, "SELECT did FROM accounts")).length, 1);
  } finally {
    await db.close();
  }
});

test("pending binding retries reject changed tuples without writes", async () => {
  const { db, prepare, allocate, bind } = await fixture();
  try {
    const version = await allocate((await prepare()).version);
    const bound = await bind(version);
    const before = await claimSnapshot(db);
    for (const expectedVersion of [version, bound.version])
      for (const changed of [
        { did: otherDid },
        { userId: "other-user" },
        { email: "changed@example.test" },
        { handle: "changed.entryway.test" },
        { pdsId: "pds2" },
        { placement: { provisioned: true, deactivationObserved: false } },
      ]) {
        await assert.rejects(bind(expectedVersion, changed), {
          code: "OperationConflict",
        });
        assert.deepEqual(await claimSnapshot(db), before);
      }
  } finally {
    await db.close();
  }
});

for (const drift of [
  "account-email",
  "account-handle",
  "account-pds",
  "account-status",
  "account-payload",
  "binding",
  "email-claim",
  "handle-claim",
  "placement",
  "reservation",
])
  test(`pending binding retry rejects persisted ${drift} drift without writes`, async () => {
    const { db, prepare, allocate, bind } = await fixture();
    try {
      const version = await allocate((await prepare()).version);
      const bound = await bind(version);
      if (drift.startsWith("account-")) {
        const column = {
          "account-email": "email",
          "account-handle": "handle",
          "account-pds": "pds_id",
          "account-status": "status",
          "account-payload": "data",
        }[drift];
        const value = {
          "account-email": "changed@example.test",
          "account-handle": "changed.entryway.test",
          "account-pds": "pds2",
          "account-status": "active",
          "account-payload": "{}",
        }[drift];
        await query(
          db,
          `UPDATE accounts SET ${column} = ? WHERE did = ?`,
          [value, did],
          "run",
        );
      }
      if (drift === "binding")
        await query(db, "DELETE FROM account_bindings", [], "run");
      if (drift === "email-claim")
        await query(db, "DELETE FROM email_claims", [], "run");
      if (drift === "handle-claim")
        await query(db, "DELETE FROM handle_claims", [], "run");
      if (drift === "placement")
        await query(
          db,
          "UPDATE arrivals SET bound_at = NULL, deactivated_at = NULL",
          [],
          "run",
        );
      if (drift === "reservation")
        await query(
          db,
          "UPDATE arrival_reservations SET signing_key = NULL",
          [],
          "run",
        );
      const before = await claimSnapshot(db);
      for (const expectedVersion of [version, bound.version]) {
        await assert.rejects(bind(expectedVersion), {
          code: "OperationConflict",
        });
        assert.deepEqual(await claimSnapshot(db), before);
      }
    } finally {
      await db.close();
    }
  });

test("a competing account cannot take the destination email before arrival binding", async () => {
  const { db, accounts, arrivals, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    await verifiedUser(db, "user-c", "sibling@example.test");
    await assert.rejects(
      accounts.insertAccount(
        {
          did: otherDid,
          email: "dest@example.test",
          emailVerified: true,
          handle: "sibling.entryway.test",
          pdsId: "pds1",
          pdsUrl: endpoint,
          status: "active",
          createdAt: new Date().toISOString(),
        },
        "user-c",
      ),
      { code: "EmailNotAvailable" },
    );
    assert.equal(await accounts.getByDid(otherDid), null);
    await bind(version);
    assert.equal((await arrivals.readArrivalAccess(did)).bound, true);
  } finally {
    await db.close();
  }
});

test("activation completion is separate and requires exact version and observed evidence", async () => {
  const { db, accounts, arrivals, claim, prepare, allocate, bind } =
    await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    assert.equal(bound.kind, "applied");
    const complete = (overrides = {}) =>
      arrivals.completeArrivalActivation({
        owner: claim,
        operationId: "op-1",
        expectedVersion: bound.version,
        did,
        userId: "user-a",
        activation: {
          backendActiveObserved: true,
          method: "com.atproto.server.activateAccount",
          observedAt: Date.now(),
        },
        ...overrides,
      });
    for (const activation of [
      null,
      {
        backendActiveObserved: false,
        method: "com.atproto.server.activateAccount",
        observedAt: 1,
      },
      { backendActiveObserved: true, method: "not-a-method", observedAt: 1 },
    ])
      await assert.rejects(complete({ activation }), {
        code: "OperationRecoveryRequired",
      });
    await assert.rejects(complete({ expectedVersion: bound.version - 1 }), {
      code: "OperationConflict",
    });
    assert.deepEqual(await complete(), {
      kind: "applied",
      version: bound.version + 1,
    });
    assert.equal((await arrivals.readArrivalAccess(did)).complete, true);
    const completedSnapshot = await claimSnapshot(db);
    for (const expectedVersion of [version, bound.version + 1]) {
      await assert.rejects(bind(expectedVersion), {
        code: "OperationConflict",
      });
      assert.deepEqual(await claimSnapshot(db), completedSnapshot);
    }
    assert.equal((await accounts.getByDid(did))?.status, "active");
    const transfers = createActiveDidTransferStore(db);
    const successor = {
      did,
      operationId: "managed-successor",
      transferKind: "managed",
    };
    assert.equal(await transfers.claim(successor), true);
    await assert.rejects(complete({ expectedVersion: bound.version + 1 }), {
      code: "OperationConflict",
    });
    assert.equal(
      await transfers.claim({
        did,
        operationId: "op-1",
        transferKind: "incoming",
      }),
      false,
    );
    assert.equal(await transfers.release(successor), true);
  } finally {
    await db.close();
  }
});

const completion = (arrivals, claim, expectedVersion) =>
  arrivals.completeArrivalActivation({
    owner: claim,
    operationId: "op-1",
    expectedVersion,
    did,
    userId: "user-a",
    activation: {
      backendActiveObserved: true,
      method: "com.atproto.admin.updateSubjectStatus",
      observedAt: Date.now(),
    },
  });
const accountState = async (db) =>
  (await query(db, "SELECT status FROM accounts"))[0].status;

test("completion activates the placed account in the same transaction", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const bound = await bind(await allocate((await prepare()).version));
    assert.equal(await accountState(db), "provisioning");
    assert.equal(
      (await completion(arrivals, claim, bound.version)).kind,
      "applied",
    );
    assert.equal(await accountState(db), "active");
    assert.equal((await arrivals.readArrivalAccess(did)).complete, true);
  } finally {
    await db.close();
  }
});

test("a failure after the account flip rolls back the flip and the completion", async () => {
  const { db, accounts, arrivals, claim, prepare, allocate, bind } =
    await fixture();
  try {
    const bound = await bind(await allocate((await prepare()).version));
    const original = accounts.activatePlacedAccount;
    accounts.activatePlacedAccount = async (subject) => {
      await original(subject);
      assert.equal((await accounts.getByDid(subject)).status, "active");
      throw new Error("after account flip");
    };
    await assert.rejects(
      completion(arrivals, claim, bound.version),
      /after account flip/,
    );
    accounts.activatePlacedAccount = original;
    assert.equal(await accountState(db), "provisioning");
    const access = await arrivals.readArrivalAccess(did);
    assert.equal(access.complete, false);
    assert.equal(access.version, bound.version);
    assert.equal(
      await createActiveDidTransferStore(db).claim({
        did,
        operationId: "managed",
        transferKind: "managed",
      }),
      false,
    );
    assert.equal(
      (await completion(arrivals, claim, bound.version)).kind,
      "applied",
    );
    assert.equal(await accountState(db), "active");
  } finally {
    await db.close();
  }
});

test("activation completion retains the transfer while an external attempt is unresolved", async () => {
  const f = await fixture();
  try {
    const bound = await f.bind(await f.allocate((await f.prepare()).version));
    const store = createOperationOwnershipStore(f.db);
    const receipt = await store.beginExternal(f.claim, {
      step: "incoming-activation",
      target: endpoint,
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: hash("e"),
    });
    const attempt = {
      operationId: "op-1",
      did,
      externalAttemptId: receipt.id,
      step: "incoming-activation",
    };
    const associated = await f.arrivals.associateArrivalAttempt(
      f.claim,
      bound.version,
      attempt,
    );
    await assert.rejects(completion(f.arrivals, f.claim, associated.version), {
      code: "OperationRecoveryRequired",
    });
    const transfers = createActiveDidTransferStore(f.db);
    assert.equal(
      await transfers.claim({
        did,
        operationId: "managed",
        transferKind: "managed",
      }),
      false,
    );
    await store.acknowledgeExternal(f.claim, receipt, null);
    const settled = await f.arrivals.settleArrivalAttempt(
      f.claim,
      associated.version,
      attempt,
    );
    assert.equal(
      (await completion(f.arrivals, f.claim, settled.version)).kind,
      "applied",
    );
    assert.equal(
      await transfers.claim({
        did,
        operationId: "managed",
        transferKind: "managed",
      }),
      true,
    );
  } finally {
    await f.db.close();
  }
});

test("activation completion is refused after a divergence is recorded post-binding", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    assert.deepEqual(
      await arrivals.recordReservationResult(claim, bound.version, {
        operationId: "op-1",
        did,
        pdsId: "pds1",
        endpoint,
        signingKey: publicKey("n"),
      }),
      { kind: "reconciliation-required", reason: "saved-key-differs" },
    );
    const diverged = await persistedVersion(db, "op-1");
    const pending = async () => ({
      rows: await query(
        db,
        "SELECT active, did_root, completed_at, activation_method, version FROM arrivals",
      ),
      access: await arrivals.readArrivalAccess(did),
    });
    const before = await pending();
    await assert.rejects(
      arrivals.completeArrivalActivation({
        owner: claim,
        operationId: "op-1",
        expectedVersion: diverged,
        did,
        userId: "user-a",
        activation: {
          backendActiveObserved: true,
          method: "com.atproto.server.activateAccount",
          observedAt: Date.now(),
        },
      }),
      { code: "OperationRecoveryRequired" },
    );
    assert.deepEqual(await pending(), before);
    assert.equal(before.access.complete, false);
    assert.equal(before.rows[0].active, 1);
  } finally {
    await db.close();
  }
});

for (const [name, statement] of [
  [
    "not provisioning",
    "UPDATE accounts SET status = 'deactivated', data = replace(data, '\"provisioning\"', '\"deactivated\"')",
  ],
  [
    "a different handle",
    "UPDATE accounts SET handle = 'other.entryway.test', data = replace(data, 'dest.entryway.test', 'other.entryway.test')",
  ],
  [
    "a different email",
    "UPDATE accounts SET email = 'other@example.test', data = replace(data, 'dest@example.test', 'other@example.test')",
  ],
])
  test(`completion refuses an account that is ${name}`, async () => {
    const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
    try {
      const bound = await bind(await allocate((await prepare()).version));
      await query(db, statement, [], "run");
      const before = await query(db, "SELECT status FROM accounts");
      await assert.rejects(completion(arrivals, claim, bound.version), {
        code: "OperationConflict",
      });
      assert.deepEqual(await query(db, "SELECT status FROM accounts"), before);
      assert.equal((await arrivals.readArrivalAccess(did)).complete, false);
    } finally {
      await db.close();
    }
  });

test("activation completion is rejected when the operation owner changed", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    await query(
      db,
      "UPDATE authority_operations SET lease_expires_at = ? WHERE id = ?",
      [Date.now() - 1_000, claim.operationId],
      "run",
    );
    await assert.rejects(
      arrivals.completeArrivalActivation({
        owner: claim,
        operationId: "op-1",
        expectedVersion: bound.version,
        did,
        userId: "user-a",
        activation: {
          backendActiveObserved: true,
          method: "com.atproto.server.activateAccount",
          observedAt: Date.now(),
        },
      }),
      { code: "OperationLeaseLost" },
    );
    assert.deepEqual(
      await query(
        db,
        "SELECT active, completed_at, activation_method, version FROM arrivals WHERE operation_id = ?",
        ["op-1"],
      ),
      [
        {
          active: 1,
          completed_at: null,
          activation_method: null,
          version: bound.version,
        },
      ],
    );
    assert.equal((await arrivals.readArrivalAccess(did)).complete, false);
  } finally {
    await db.close();
  }
});

test("credential family association and revocation are rejected when the operation owner changed", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    const recorded = await arrivals.recordCredentialFamily({
      owner: claim,
      operationId: "op-1",
      expectedVersion: bound.version,
      familyId: "family-1",
      did,
      pdsId: "pds1",
    });
    assert.deepEqual(recorded, {
      kind: "applied",
      version: bound.version + 1,
    });
    await query(
      db,
      "UPDATE authority_operations SET lease_expires_at = ? WHERE id = ?",
      [Date.now() - 1_000, claim.operationId],
      "run",
    );
    await assert.rejects(
      arrivals.recordCredentialFamily({
        owner: claim,
        operationId: "op-1",
        expectedVersion: recorded.version,
        familyId: "family-2",
        did,
        pdsId: "pds1",
      }),
      { code: "OperationLeaseLost" },
    );
    await assert.rejects(
      arrivals.revokeArrivalCredentialFamilies({
        owner: claim,
        operationId: "op-1",
        expectedVersion: recorded.version,
      }),
      { code: "OperationLeaseLost" },
    );
    assert.deepEqual(
      await query(
        db,
        "SELECT family_id, revoked_at FROM arrival_families ORDER BY family_id",
      ),
      [{ family_id: "family-1", revoked_at: null }],
    );
    assert.equal(await persistedVersion(db, "op-1"), recorded.version);
  } finally {
    await db.close();
  }
});

const cancelInput = (overrides = {}) => ({
  operationId: "op-1",
  expectedVersion: 1,
  ownerUserId: "user-a",
  ...overrides,
});

test("cancelling an unclaimed preparation deletes it without an owner and is repeatable as not found", async () => {
  const { db, arrivals, prepareUnclaimed } = await fixture();
  try {
    const prepared = await prepareUnclaimed();
    await assert.rejects(
      arrivals.cancelArrival(cancelInput({ expectedVersion: 99 })),
      { code: "OperationConflict", status: 409 },
    );
    await assert.rejects(
      arrivals.cancelArrival(cancelInput({ ownerUserId: "user-b" })),
      { code: "AccountNotFound", status: 404 },
    );
    assert.equal((await query(db, "SELECT * FROM arrivals")).length, 1);
    assert.deepEqual(
      await arrivals.cancelArrival(
        cancelInput({ expectedVersion: prepared.version }),
      ),
      { kind: "applied", version: prepared.version },
    );
    assert.deepEqual(await query(db, "SELECT * FROM arrivals"), []);
    assert.deepEqual(await query(db, "SELECT * FROM arrival_code"), []);
    assert.equal(await arrivals.readArrival("op-1", "user-a"), null);
    await assert.rejects(arrivals.cancelArrival(cancelInput()), {
      code: "AccountNotFound",
    });
  } finally {
    await db.close();
  }
});

test("a claimed arrival is never cancelled and keeps its reservation", async () => {
  const { db, arrivals, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    for (const expectedVersion of [prepared.version, version])
      await assert.rejects(
        arrivals.cancelArrival(cancelInput({ expectedVersion })),
        { code: "OperationRecoveryRequired" },
      );
    assert.equal(
      (await arrivals.readArrival("op-1", "user-a")).signingKey,
      reservedKey.did(),
    );
    assert.deepEqual(
      await query(db, "SELECT active, did_root, cancelled_at FROM arrivals"),
      [{ active: 1, did_root: did, cancelled_at: null }],
    );
  } finally {
    await db.close();
  }
});

test("allocation intent requires a claimed arrival", async () => {
  const { db, arrivals, claim, prepareUnclaimed, claimArrival } =
    await fixture();
  try {
    const prepared = await prepareUnclaimed();
    const tuple = { operationId: "op-1", did, pdsId: "pds1", endpoint };
    await assert.rejects(
      arrivals.recordAllocationIntent(claim, prepared.version, tuple),
      { code: "OperationConflict" },
    );
    assert.deepEqual(await query(db, "SELECT * FROM arrival_reservations"), []);
    assert.equal(await persistedVersion(db, "op-1"), prepared.version);
    const claimed = await claimArrival(prepared.version);
    const intent = await arrivals.recordAllocationIntent(
      claim,
      claimed.version,
      tuple,
    );
    assert.deepEqual(intent, { kind: "applied", version: claimed.version + 1 });
    await assert.rejects(
      arrivals.cancelArrival(cancelInput({ expectedVersion: intent.version })),
      { code: "OperationRecoveryRequired" },
    );
    assert.deepEqual(
      await query(
        db,
        "SELECT signing_key FROM arrival_reservations WHERE operation_id = ?",
        ["op-1"],
      ),
      [{ signing_key: null }],
    );
  } finally {
    await db.close();
  }
});

test(
  "two independent PostgreSQL connections contend on one arrival version",
  { skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql" },
  async () => {
    const { openDatabase } =
      await import("../../dist/src/database/connection.js");
    const { testDatabaseConfiguration } =
      await import("../support/database-fixture.mjs");
    const { createOperationOwnershipStore } =
      await import("../../dist/src/database/drizzle/operation-ownership.js");
    const configuration = await testDatabaseConfiguration();
    const first = await openDatabase(configuration);
    const second = await openDatabase(configuration);
    try {
      assert.notEqual(first, second);
      const registryFixture = await createArrivalStorageFixture(first, hosts);
      const { accounts, storage } = registryFixture;
      const authority = {
        readAccount: (value) => accounts.getByDid(value),
        readBinding: (value) => accounts.getVerifiedBinding(value),
        reserveEmailClaim: (email, value, purpose, userId) =>
          accounts.reserveEmail(email, value, purpose, userId),
        reserveHandleClaim: (handle, value) =>
          accounts.reserveHandle(handle, value),
        recordSavedUserBinding: (value, userId) =>
          first.insert(
            "account_bindings",
            { did: value, user_id: userId },
            { ignoreConflict: true },
          ),
        activatePlacedAccount: (subject) =>
          accounts.activatePlacedAccount(subject),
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
      const initial = createArrivalStorage(
        first,
        authority,
        registryFixture.offer,
      );
      const contender = createArrivalStorage(
        second,
        authority,
        (hostId, revision) =>
          registryFixture.seeded.placement(second).offer(hostId, revision),
      );
      await verifiedUser(first, "user-a", "dest@example.test");
      const prepared = await initial.createArrival({
        operationId: "op-1",
        did,
        userId: "user-a",
        email: "dest@example.test",
        handle: "dest.entryway.test",
        pdsId: "pds1",
        endpoint,
        pdsRevision: registryFixture.revision,
        stagedIncomingMigration: false,
        ...preparationAuthority,
        codeHash: hash("a"),
        codeLifetimeMs: day,
      });
      const ownership = createOperationOwnershipStore(first);
      const claim = await ownership.acquire({
        resource: `arrival:${did}`,
        kind: "public-arrival",
        requestDigest: hash("c"),
        workerId: "worker-1",
        leaseMs: 120_000,
      });
      const claimed = await initial.claimArrival(claim, prepared.version, {
        operationId: "op-1",
        did,
      });
      const intent = await initial.recordAllocationIntent(
        claim,
        claimed.version,
        { operationId: "op-1", did, pdsId: "pds1", endpoint },
      );
      const [firstAttempt, secondAttempt] = await Promise.allSettled([
        initial.recordReservationResult(claim, intent.version, {
          operationId: "op-1",
          did,
          pdsId: "pds1",
          endpoint,
          signingKey: reservedKey.did(),
        }),
        contender.recordReservationResult(claim, intent.version, {
          operationId: "op-1",
          did,
          pdsId: "pds1",
          endpoint,
          signingKey: reservedKey.did(),
        }),
      ]);
      const outcomes = [firstAttempt, secondAttempt].map((result) =>
        result.status === "fulfilled"
          ? result.value
          : { kind: "rejected", code: result.reason.code },
      );
      assert.equal(outcomes.filter(({ kind }) => kind === "applied").length, 1);
      assert.equal(outcomes.filter(({ kind }) => kind !== "applied").length, 1);
      const losing = outcomes.find(({ kind }) => kind !== "applied");
      assert.equal(
        losing.kind === "reconciliation-required"
          ? losing.reason === "saved-key-differs"
          : losing.code === "OperationConflict",
        true,
      );
      const applied = outcomes.find(({ kind }) => kind === "applied");
      assert.equal(applied.version, intent.version + 1);
      const persisted = await query(
        first,
        "SELECT version FROM arrivals WHERE operation_id = ?",
        ["op-1"],
      );
      assert.equal(persisted[0].version, applied.version);
      const reservationRow = await query(
        first,
        "SELECT signing_key FROM arrival_reservations WHERE operation_id = ?",
        ["op-1"],
      );
      assert.equal(reservationRow[0].signing_key, reservedKey.did());
    } finally {
      await first.close();
      await second.close();
    }
  },
);

test(
  "a claimed arrival held by a dispatching worker refuses a concurrent cancel without writing",
  { skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql" },
  async () => {
    const { openDatabase } =
      await import("../../dist/src/database/connection.js");
    const { testDatabaseConfiguration } =
      await import("../support/database-fixture.mjs");
    const configuration = await testDatabaseConfiguration();
    const dispatcher = await openDatabase(configuration);
    const canceler = await openDatabase(configuration);
    const gate = { open: false, resume: () => {} };
    try {
      assert.notEqual(dispatcher, canceler);
      const registryFixture = await createArrivalStorageFixture(
        dispatcher,
        hosts,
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
          dispatcher.insert(
            "account_bindings",
            { did: value, user_id: userId },
            { ignoreConflict: true },
          ),
        activatePlacedAccount: (subject) =>
          accounts.activatePlacedAccount(subject),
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
      const dispatching = createArrivalStorage(
        dispatcher,
        authority,
        registryFixture.offer,
      );
      const canceling = createArrivalStorage(
        canceler,
        authority,
        (hostId, revision) =>
          registryFixture.seeded.placement(canceler).offer(hostId, revision),
      );
      await verifiedUser(dispatcher, "user-a", "dest@example.test");
      const prepared = await dispatching.createArrival({
        operationId: "op-1",
        did,
        userId: "user-a",
        email: "dest@example.test",
        handle: "dest.entryway.test",
        pdsId: "pds1",
        endpoint,
        pdsRevision: registryFixture.revision,
        stagedIncomingMigration: false,
        ...preparationAuthority,
        codeHash: hash("a"),
        codeLifetimeMs: day,
      });
      const ownership = createOperationOwnershipStore(dispatcher);
      const claim = await ownership.acquire({
        resource: `arrival:${did}`,
        kind: "public-arrival",
        requestDigest: hash("c"),
        workerId: "worker-1",
        leaseMs: 120_000,
      });
      const claimed = await dispatching.claimArrival(claim, prepared.version, {
        operationId: "op-1",
        did,
      });
      const intent = await dispatching.recordAllocationIntent(
        claim,
        claimed.version,
        { operationId: "op-1", did, pdsId: "pds1", endpoint },
      );
      assert.deepEqual(intent, {
        kind: "applied",
        version: claimed.version + 1,
      });

      const held = Promise.withResolvers();
      const reached = Promise.withResolvers();
      gate.resume = held.resolve;
      const dispatchFlight = dispatcher.transact(() =>
        dispatcher.withOperationFence(claim, async () => {
          await ownership.renew(claim, 120_000);
          reached.resolve();
          await held.promise;
        }),
      );
      await reached.promise;
      // Cancelling a claimed arrival is refused before it needs the fence, so
      // it does not wait behind the dispatch and cannot release anything.
      const cancelOutcome = await canceling
        .cancelArrival({
          operationId: "op-1",
          expectedVersion: intent.version,
          ownerUserId: "user-a",
        })
        .then(
          (value) => ({ status: "fulfilled", value }),
          (reason) => ({ status: "rejected", reason }),
        );
      assert.equal(cancelOutcome.status, "rejected");
      assert.equal(cancelOutcome.reason.code, "OperationRecoveryRequired");
      gate.open = true;
      gate.resume();
      await dispatchFlight;
      assert.deepEqual(
        await query(
          dispatcher,
          "SELECT active, did_root, cancelled_at, version FROM arrivals WHERE operation_id = ?",
          ["op-1"],
        ),
        [
          {
            active: 1,
            did_root: did,
            cancelled_at: null,
            version: intent.version,
          },
        ],
      );
      assert.deepEqual(
        await query(
          dispatcher,
          "SELECT signing_key FROM arrival_reservations WHERE operation_id = ?",
          ["op-1"],
        ),
        [{ signing_key: null }],
      );
    } finally {
      if (!gate.open) gate.resume();
      await dispatcher.close();
      await canceler.close();
    }
  },
);

test("access projection prefers the active arrival and breaks identical milliseconds by operation id", async () => {
  const { db, registryFixture, arrivals, claim, prepare, allocate, bind } =
    await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    await arrivals.completeArrivalActivation({
      owner: claim,
      operationId: "op-1",
      expectedVersion: bound.version,
      did,
      userId: "user-a",
      activation: {
        backendActiveObserved: true,
        method: "com.atproto.server.activateAccount",
        observedAt: Date.now(),
      },
    });
    const completed = await query(
      db,
      "SELECT created_at, updated_at, version FROM arrivals WHERE operation_id = ?",
      ["op-1"],
    );
    assert.equal((await arrivals.readArrivalAccess(did)).operationId, "op-1");
    const sameMillisecond = completed[0].created_at;
    for (const operationId of ["op-0", "op-2"]) {
      await query(
        db,
        "INSERT INTO arrivals (operation_id, did, claim_operation_id, did_root, active, user_id, email, handle, pds_id, pds_revision, endpoint, source_plc_head, source_predecessor, source_facts, approved_rotation_keys, version, generation, created_at, updated_at, cancelled_at) VALUES (?, ?, 'earlier-claim', NULL, 0, ?, ?, ?, 'pds1', ?, ?, ?, '{}', '{}', '[]', 1, 1, ?, ?, ?)",
        [
          operationId,
          did,
          "user-a",
          `${operationId}@example.test`,
          `${operationId}.entryway.test`,
          registryFixture.revision,
          endpoint,
          head("a"),
          sameMillisecond,
          sameMillisecond,
          sameMillisecond,
        ],
        "run",
      );
    }
    const active = await arrivals.readArrivalAccess(did);
    assert.equal(active.operationId, "op-1");
    assert.equal(active.complete, true);
    await query(
      db,
      "UPDATE arrivals SET did_root = NULL WHERE operation_id = ?",
      ["op-1"],
      "run",
    );
    await query(
      db,
      "UPDATE arrivals SET updated_at = ? WHERE operation_id = ?",
      [sameMillisecond + 5_000, "op-0"],
      "run",
    );
    assert.equal((await arrivals.readArrivalAccess(did)).operationId, "op-0");
    await query(
      db,
      "UPDATE arrivals SET updated_at = ? WHERE operation_id = ?",
      [sameMillisecond + 9_000, "op-2"],
      "run",
    );
    assert.equal((await arrivals.readArrivalAccess(did)).operationId, "op-2");
  } finally {
    await db.close();
  }
});

test("credential families associate only after binding and never replace signing", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    await assert.rejects(
      arrivals.recordCredentialFamily({
        owner: claim,
        operationId: "op-1",
        expectedVersion: prepared.version,
        familyId: "family-1",
        did,
        pdsId: "pds1",
      }),
      { code: "OperationConflict" },
    );
    const version = await allocate(prepared.version);
    const bound = await bind(version);
    const recorded = await arrivals.recordCredentialFamily({
      owner: claim,
      operationId: "op-1",
      expectedVersion: bound.version,
      familyId: "family-1",
      did,
      pdsId: "pds1",
    });
    assert.deepEqual(recorded, {
      kind: "applied",
      version: bound.version + 1,
    });
    assert.equal(await persistedVersion(db, "op-1"), recorded.version);
    assert.deepEqual(
      await query(db, "SELECT family_id, pds_id FROM arrival_families"),
      [{ family_id: "family-1", pds_id: "pds1" }],
    );
    await assert.rejects(
      arrivals.recordCredentialFamily({
        owner: claim,
        operationId: "op-1",
        expectedVersion: bound.version,
        familyId: "family-2",
        did,
        pdsId: "pds2",
      }),
      { code: "OperationConflict" },
    );
    assert.deepEqual(
      await arrivals.recordCredentialFamily({
        owner: claim,
        operationId: "op-1",
        expectedVersion: recorded.version,
        familyId: "family-2",
        did,
        pdsId: "pds1",
      }),
      { kind: "applied", version: recorded.version + 1 },
    );
    const revoked = await arrivals.revokeArrivalCredentialFamilies({
      owner: claim,
      operationId: "op-1",
      expectedVersion: recorded.version + 1,
    });
    assert.deepEqual(revoked, {
      kind: "applied",
      version: recorded.version + 2,
    });
    assert.equal(await persistedVersion(db, "op-1"), revoked.version);
    const rows = await query(
      db,
      "SELECT revoked_at FROM arrival_families WHERE family_id = ?",
      ["family-1"],
    );
    assert.notEqual(rows[0].revoked_at, null);
  } finally {
    await db.close();
  }
});

test("a credential family saved for another arrival is refused without advancing", async () => {
  const { db, arrivals, claim, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const bound = await bind(await allocate(prepared.version));
    const earlier = Date.now() - day;
    await query(
      db,
      "INSERT INTO arrivals (operation_id, did, claim_operation_id, did_root, active, user_id, email, handle, pds_id, endpoint, source_plc_head, source_predecessor, source_facts, approved_rotation_keys, version, generation, created_at, updated_at, cancelled_at) VALUES ('op-0', ?, 'earlier-claim', NULL, 0, 'user-a', 'op-0@example.test', 'op-0.entryway.test', 'pds1', ?, ?, '{}', '{}', '[]', 1, 1, ?, ?, ?)",
      [did, endpoint, head("a"), earlier, earlier, earlier],
      "run",
    );
    await query(
      db,
      "INSERT INTO arrival_families (family_id, operation_id, pds_id, created_at) VALUES ('family-0', 'op-0', 'pds1', ?)",
      [earlier],
      "run",
    );
    await assert.rejects(
      arrivals.recordCredentialFamily({
        owner: claim,
        operationId: "op-1",
        expectedVersion: bound.version,
        familyId: "family-0",
        did,
        pdsId: "pds1",
      }),
      { code: "OperationConflict" },
    );
    assert.equal(await persistedVersion(db, "op-1"), bound.version);
    assert.deepEqual(
      await query(db, "SELECT family_id, operation_id FROM arrival_families"),
      [{ family_id: "family-0", operation_id: "op-0" }],
    );
  } finally {
    await db.close();
  }
});

test("the arrival row has a source endpoint slot for the approved handoff facts", async () => {
  const { db, prepare } = await fixture();
  try {
    await prepare();
    assert.deepEqual(
      await query(
        db,
        "SELECT endpoint, source_endpoint FROM arrivals WHERE operation_id = ?",
        ["op-1"],
      ),
      [{ endpoint, source_endpoint: endpoint }],
    );
  } finally {
    await db.close();
  }
});

test("a signed handoff is journaled with a new version and an exact repeat does not advance", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    const recorded = await arrivals.recordSignedOperation(claim, version, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    assert.deepEqual(recorded, { kind: "applied", version: version + 1 });
    assert.equal(await persistedVersion(db, "op-1"), version + 1);
    assert.deepEqual(
      await query(
        db,
        "SELECT kind, did, cid, operation, kind_operation_cid FROM arrival_signed_operations WHERE operation_id = ?",
        ["op-1"],
      ),
      [
        {
          kind: "handoff",
          did,
          cid: handoff.cid,
          operation: JSON.stringify(handoff.operation),
          kind_operation_cid: `handoff:${handoff.cid}`,
        },
      ],
    );
    assert.deepEqual(
      await arrivals.recordSignedOperation(claim, version + 1, {
        kind: "handoff",
        operationId: "op-1",
        did,
        ...handoff,
      }),
      { kind: "already-settled", version: version + 1 },
    );
    assert.equal(await persistedVersion(db, "op-1"), version + 1);
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      1,
    );
  } finally {
    await db.close();
  }
});

test("a changed handoff CID or operation is a conflict and never overwrites the saved bytes", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    await arrivals.recordSignedOperation(claim, version, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    const other = await signed("a", {
      alsoKnownAs: ["at://changed.entryway.test"],
    });
    assert.notEqual(other.cid, handoff.cid);
    for (const changed of [
      { ...handoff, cid: other.cid },
      { ...other, cid: handoff.cid },
    ])
      await assert.rejects(
        arrivals.recordSignedOperation(claim, version + 1, {
          kind: "handoff",
          operationId: "op-1",
          did,
          ...changed,
        }),
        { code: "OperationConflict" },
      );
    assert.deepEqual(
      await query(
        db,
        "SELECT cid, operation FROM arrival_signed_operations WHERE operation_id = ? AND kind = ?",
        ["op-1", "handoff"],
      ),
      [{ cid: handoff.cid, operation: JSON.stringify(handoff.operation) }],
    );
    assert.equal(await persistedVersion(db, "op-1"), version + 1);
  } finally {
    await db.close();
  }
});

test("a signed handoff journals its signed bytes and a CID over those bytes", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    const recorded = await arrivals.recordSignedOperation(claim, version, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    assert.deepEqual(recorded, { kind: "applied", version: version + 1 });
    const saved = await query(
      db,
      "SELECT cid, operation FROM arrival_signed_operations WHERE operation_id = ?",
      ["op-1"],
    );
    assert.equal(saved[0].cid, handoff.cid);
    const journaled = JSON.parse(saved[0].operation);
    assert.equal(journaled.sig, handoff.operation.sig);
    // The stored CID covers the signed bytes, so it can equal a directory head.
    assert.equal(saved[0].cid, String(await cidForCbor(journaled)));
  } finally {
    await db.close();
  }
});

test("a journaled operation without a signature is refused", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const { sig: _signature, ...facts } = (await signed()).operation;
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        operation: facts,
        cid: String(await cidForCbor(facts)),
      }),
      { code: "InvalidAccount" },
    );
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      0,
    );
    assert.equal(await persistedVersion(db, "op-1"), version);
  } finally {
    await db.close();
  }
});

test("a signed operation whose CID covers only its unsigned facts is a conflict", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const { sig: _signature, ...facts } = (await signed()).operation;
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        operation: (await signed()).operation,
        cid: String(await cidForCbor(facts)),
      }),
      { code: "OperationConflict" },
    );
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      0,
    );
    assert.equal(await persistedVersion(db, "op-1"), version);
  } finally {
    await db.close();
  }
});

test("a stale owner records no signed operation and leaves the arrival version unchanged", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    await query(
      db,
      "UPDATE authority_operations SET lease_expires_at = ? WHERE id = ?",
      [Date.now() - 1_000, claim.operationId],
      "run",
    );
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        ...(await signed()),
      }),
      { code: "OperationLeaseLost" },
    );
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      0,
    );
    assert.equal(await persistedVersion(db, "op-1"), version);
  } finally {
    await db.close();
  }
});

test("a destination move is refused before a handoff and accepted after it", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const move = await signed("b");
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "destination-move",
        operationId: "op-1",
        did,
        repositoryKey: reservedKey.did(),
        ...move,
      }),
      { code: "OperationConflict" },
    );
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      0,
    );
    assert.equal(await persistedVersion(db, "op-1"), version);

    const handoff = await signed();
    const handedOff = await arrivals.recordSignedOperation(claim, version, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    assert.deepEqual(handedOff, { kind: "applied", version: version + 1 });
    const recorded = await arrivals.recordSignedOperation(
      claim,
      handedOff.version,
      {
        kind: "destination-move",
        operationId: "op-1",
        did,
        repositoryKey: reservedKey.did(),
        ...move,
      },
    );
    assert.deepEqual(recorded, { kind: "applied", version: version + 2 });
    assert.deepEqual(
      await query(
        db,
        "SELECT kind, cid FROM arrival_signed_operations WHERE operation_id = ? ORDER BY kind",
        ["op-1"],
      ),
      [
        { kind: "destination-move", cid: move.cid },
        { kind: "handoff", cid: handoff.cid },
      ],
    );
  } finally {
    await db.close();
  }
});

test("signed operations must match their CID and carry no private material", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        operation: {
          ...handoff.operation,
          verificationMethods: { atproto: "did:key:zPrivateMaterial" },
        },
        cid: handoff.cid,
      }),
      { code: "InvalidAccount" },
    );
    const unsigned = {
      ...handoff.operation,
      verificationMethods: { atproto: "did:key:zQ3shnotavalidkey" },
    };
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        operation: unsigned,
        cid: String(await cidForCbor(unsigned)),
      }),
      { code: "InvalidAccount" },
    );
    assert.equal(
      (await query(db, "SELECT cid FROM arrival_signed_operations")).length,
      0,
    );
    assert.equal(await persistedVersion(db, "op-1"), version);
  } finally {
    await db.close();
  }
});

test("signed journal rejects privateKey on otherwise valid signed authority without writes", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const version = await allocate((await prepare()).version);
    const handoff = await signed();
    await plc.assureValidSig([sourceKey.did()], handoff.operation);
    const before = await claimSnapshot(db);
    await assert.rejects(
      arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        ...handoff,
        operation: {
          ...handoff.operation,
          privateKey: "rejected-fixture-value",
        },
      }),
      {
        code: "InvalidAccount",
        message: "Signed public facts never carry private material",
      },
    );
    assert.deepEqual(await claimSnapshot(db), before);
    assert.equal(await persistedVersion(db, "op-1"), version);
    assert.equal((await db.read("arrival_signed_operations")).length, 0);
    assert.deepEqual(
      await arrivals.recordSignedOperation(claim, version, {
        kind: "handoff",
        operationId: "op-1",
        did,
        ...handoff,
      }),
      { kind: "applied", version: version + 1 },
    );
  } finally {
    await db.close();
  }
});

test("signed operation rows reject duplicates, invalid kinds and orphans on both dialects", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    await arrivals.recordSignedOperation(claim, version, {
      kind: "handoff",
      operationId: "op-1",
      did,
      ...handoff,
    });
    await assert.rejects(
      query(
        db,
        "INSERT INTO arrival_signed_operations (operation_id, kind, did, cid, operation, kind_operation_cid, recorded_at) VALUES (?, 'handoff', ?, ?, ?, ?, ?)",
        [
          "op-1",
          did,
          handoff.cid,
          JSON.stringify(handoff.operation),
          `handoff:${handoff.cid}`,
          Date.now(),
        ],
        "run",
      ),
      hasFailure("arrival_signed_operations"),
    );
    await assert.rejects(
      query(
        db,
        "INSERT INTO arrival_signed_operations (operation_id, kind, did, cid, operation, kind_operation_cid, recorded_at) VALUES (?, 'move', ?, ?, ?, ?, ?)",
        [
          "op-1",
          did,
          handoff.cid,
          JSON.stringify(handoff.operation),
          `move:${handoff.cid}`,
          Date.now(),
        ],
        "run",
      ),
      hasFailure("arrival_signed_kind"),
    );
    await assert.rejects(
      query(
        db,
        "INSERT INTO arrival_signed_operations (operation_id, kind, did, cid, operation, kind_operation_cid, recorded_at) VALUES (?, 'handoff', ?, ?, ?, ?, ?)",
        [
          "op-missing",
          did,
          handoff.cid,
          JSON.stringify(handoff.operation),
          `handoff:${handoff.cid}`,
          Date.now(),
        ],
        "run",
      ),
      hasFailure("arrival_signed_operations"),
    );
  } finally {
    await db.close();
  }
});

const ordinaryAccount = {
  did: otherDid,
  email: "ordinary@example.test",
  handle: "ordinary.entryway.test",
  pdsId: "pds1",
  pdsUrl: endpoint,
  status: "active",
};

const claimSnapshot = async (db) => {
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

test("only a claimed arrival makes its DID pending", async () => {
  const { db, accounts, prepareUnclaimed, claimArrival } = await fixture();
  try {
    const prepared = await prepareUnclaimed();
    assert.equal(await accounts.hasPendingExternalMigration(did), false);
    await claimArrival(prepared.version);
    assert.equal(await accounts.hasPendingExternalMigration(did), true);
  } finally {
    await db.close();
  }
});

for (const kind of ["primary", "pending", "backup", "handle"])
  test(`active arrival DID blocks an alternate ${kind} claim without mutation`, async () => {
    const { db, accounts, prepare, allocate, bind } = await fixture();
    try {
      const prepared = await prepare();
      await bind(await allocate(prepared.version));
      for (const ownerUserId of [undefined, "user-a", "unrelated-owner"]) {
        const before = await claimSnapshot(db);
        await assert.rejects(
          kind === "handle"
            ? accounts.reserveHandle("alternate.entryway.test", did)
            : accounts.reserveEmail(
                "alternate@example.test",
                did,
                kind,
                ownerUserId,
              ),
          {
            code: kind === "handle" ? "HandleNotAvailable" : "IdentityConflict",
          },
        );
        assert.deepEqual(await claimSnapshot(db), before);
      }
    } finally {
      await db.close();
    }
  });

for (const state of [
  "prepared",
  "expired",
  "cancelled",
  "claimed",
  "allocated",
  "uncertain",
  "bound",
])
  test(`ordinary writers ${["prepared", "expired", "cancelled"].includes(state) ? "are not blocked by" : "respect"} ${state} arrival ${["prepared", "expired", "cancelled"].includes(state) ? "preparations" : "claims"} regardless of DID or owner`, async () => {
    const {
      db,
      accounts,
      arrivals,
      claim,
      prepare,
      prepareUnclaimed,
      allocate,
      bind,
    } = await fixture();
    // An unclaimed preparation holds nothing; only a claim reserves.
    const holds = !["prepared", "expired", "cancelled"].includes(state);
    try {
      await accounts.insertAccount(ordinaryAccount);
      await browserSession(
        db,
        "owner-session",
        "user-a",
        Date.now(),
        Date.now() + day,
      );
      const prepared = holds ? await prepare() : await prepareUnclaimed();
      if (state === "expired")
        await query(
          db,
          "UPDATE arrival_code SET issued_at = ?, expires_at = ?",
          [Date.now() - day, Date.now() - 1],
          "run",
        );
      if (["allocated", "uncertain", "bound"].includes(state)) {
        const version = await allocate(prepared.version);
        if (state === "bound") await bind(version);
        if (state === "uncertain")
          await arrivals.retainUncertainAttempt(claim, version, {
            operationId: "op-1",
            did,
            pdsId: "pds1",
            endpoint,
            reason: "lost-response",
          });
      }
      if (state === "cancelled")
        await arrivals.cancelArrival({
          operationId: "op-1",
          expectedVersion: prepared.version,
          ownerUserId: "user-a",
        });
      for (const writerDid of [did, otherDid]) {
        for (const ownerUserId of [undefined, "user-a", "unrelated-owner"]) {
          for (const purpose of ["primary", "pending", "backup"]) {
            const before = await claimSnapshot(db);
            if (holds) {
              await assert.rejects(
                accounts.reserveEmail(
                  " DEST@EXAMPLE.TEST ",
                  writerDid,
                  purpose,
                  ownerUserId,
                ),
                {
                  code:
                    writerDid === did
                      ? "IdentityConflict"
                      : "EmailNotAvailable",
                },
              );
              assert.deepEqual(await claimSnapshot(db), before);
            }
          }
        }
        if (holds) {
          const before = await claimSnapshot(db);
          await assert.rejects(
            accounts.reserveHandle(" DEST.ENTRYWAY.TEST ", writerDid),
            { code: "HandleNotAvailable" },
          );
          assert.deepEqual(await claimSnapshot(db), before);
        }
      }
      const writes = [
        () =>
          accounts.saveAccount({
            ...ordinaryAccount,
            email: "dest@example.test",
          }),
        () =>
          accounts.saveAccount({
            ...ordinaryAccount,
            handle: "dest.entryway.test",
          }),
        () =>
          accounts.insertAccount(
            {
              ...ordinaryAccount,
              did: "did:plc:newaccount",
              email: "dest@example.test",
              handle: "new.entryway.test",
            },
            "user-a",
          ),
        () =>
          accounts.reserveExternalMigration({
            workflowId: "competing",
            did: "did:plc:migration",
            handle: "migration.entryway.test",
            userId: "user-a",
            sessionId: "owner-session",
            targetPdsId: "pds1",
            targetPdsUrl: endpoint,
          }),
      ];
      if (holds) {
        for (const write of writes) {
          const before = await claimSnapshot(db);
          await assert.rejects(write, (error) =>
            ["EmailNotAvailable", "HandleNotAvailable"].includes(error.code),
          );
          assert.deepEqual(await claimSnapshot(db), before);
        }
      } else {
        await accounts.reserveEmail(
          "dest@example.test",
          otherDid,
          "pending",
          "user-a",
        );
        await accounts.reserveHandle("dest.entryway.test", otherDid);
      }
    } finally {
      await db.close();
    }
  });

for (const kind of [
  "primary",
  "pending",
  "backup",
  "handle",
  "account-email",
  "account-handle",
  "migration-email",
  "migration-handle",
  "migration-did",
])
  for (const atClaim of [false, true])
    test(`arrival ${atClaim ? "claim" : "preparation"} rejects an earlier ${kind} writer without mutation`, async () => {
      const { db, accounts, arrivals, prepareUnclaimed, claimArrival } =
        await fixture();
      try {
        // A preparation made before the writer holds nothing, so the writer is
        // admitted and the claim is where the conflict surfaces.
        const preparedEarlier = atClaim ? await prepareUnclaimed() : null;
        await accounts.insertAccount(ordinaryAccount);
        if (["primary", "pending", "backup"].includes(kind))
          await accounts.reserveEmail("dest@example.test", otherDid, kind);
        if (kind === "handle")
          await accounts.reserveHandle("dest.entryway.test", otherDid);
        if (kind === "account-email") {
          await accounts.saveAccount({
            ...ordinaryAccount,
            email: "dest@example.test",
          });
          await accounts.reserveEmail("dest@example.test", otherDid, "primary");
        }
        if (kind === "account-handle")
          await accounts.saveAccount({
            ...ordinaryAccount,
            handle: "dest.entryway.test",
          });
        if (kind.startsWith("migration-")) {
          const owner =
            kind === "migration-email" ? "user-a" : "migration-owner";
          if (owner !== "user-a")
            await verifiedUser(db, owner, "migration@example.test");
          await browserSession(
            db,
            "migration-session",
            owner,
            Date.now(),
            Date.now() + day,
          );
          await accounts.reserveExternalMigration({
            workflowId: "earlier",
            did: kind === "migration-did" ? did : "did:plc:earliermigration",
            handle:
              kind === "migration-handle"
                ? "dest.entryway.test"
                : "migration.entryway.test",
            userId: owner,
            sessionId: "migration-session",
            targetPdsId: "pds1",
            targetPdsUrl: endpoint,
          });
        }
        const before = await claimSnapshot(db);
        await assert.rejects(
          atClaim ? claimArrival(preparedEarlier.version) : prepareUnclaimed(),
          (error) =>
            [
              "EmailNotAvailable",
              "HandleNotAvailable",
              "IdentityConflict",
            ].includes(error.code),
        );
        assert.deepEqual(await claimSnapshot(db), before);
        if (atClaim)
          assert.equal(
            (await arrivals.readArrival("op-1", "user-a")).claimOperationId,
            null,
          );
      } finally {
        await db.close();
      }
    });

test("exact pending arrival binding restores all claims if the binding write fails", async () => {
  const { db, accounts, prepare, allocate, bind } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const before = await claimSnapshot(db);
    await failureTrigger(
      db,
      "reject_own_binding",
      "account_bindings",
      "binding failure",
    );
    await assert.rejects(bind(version), hasFailure("binding failure"));
    assert.deepEqual(await claimSnapshot(db), before);
    await removeFailureTrigger(db, "reject_own_binding", "account_bindings");
    await bind(version);
    assert.equal((await accounts.getVerifiedBinding(did)).userId, "user-a");
  } finally {
    await db.close();
  }
});

test("a claimed arrival with a signed handoff and no allocation still refuses cancellation", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    const recorded = await arrivals.recordSignedOperation(
      claim,
      prepared.version,
      { operationId: "op-1", did, kind: "handoff", ...(await signed()) },
    );
    assert.deepEqual(await query(db, "SELECT * FROM arrival_reservations"), []);
    const before = await claimSnapshot(db);
    await assert.rejects(
      arrivals.cancelArrival({
        operationId: "op-1",
        expectedVersion: recorded.version,
        ownerUserId: "user-a",
      }),
      { code: "OperationRecoveryRequired" },
    );
    assert.deepEqual(await claimSnapshot(db), before);
  } finally {
    await db.close();
  }
});

for (const kind of ["email", "handle", "migration-did"])
  for (const arrivalFirst of [true, false])
    test(`concurrent ${kind} writers preserve the first transaction (arrival first: ${arrivalFirst})`, async () => {
      const { db, accounts, prepare } = await fixture();
      try {
        await accounts.insertAccount(ordinaryAccount);
        await verifiedUser(db, "migration-owner", "migration@example.test");
        await browserSession(
          db,
          "migration-session",
          "migration-owner",
          Date.now(),
          Date.now() + day,
        );
        const ordinary = () =>
          kind === "email"
            ? accounts.reserveEmail("dest@example.test", otherDid, "backup")
            : kind === "handle"
              ? accounts.reserveHandle("dest.entryway.test", otherDid)
              : accounts.reserveExternalMigration({
                  workflowId: "racing",
                  did,
                  handle: "migration.entryway.test",
                  userId: "migration-owner",
                  sessionId: "migration-session",
                  targetPdsId: "pds1",
                  targetPdsUrl: endpoint,
                });
        // Hold the shared transaction lock before starting the contender so both
        // writer orders are deterministic rather than scheduler-dependent.
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const first = db.transact(async () => {
          entered.resolve();
          await release.promise;
          await (arrivalFirst ? prepare() : ordinary());
        });
        await entered.promise;
        const second = arrivalFirst ? ordinary() : prepare();
        const outcomes = Promise.allSettled([first, second]);
        release.resolve();
        const [winner, loser] = await outcomes;
        assert.equal(winner.status, "fulfilled");
        assert.equal(loser.status, "rejected");
        assert.equal(
          loser.reason.code,
          kind === "email"
            ? "EmailNotAvailable"
            : kind === "handle"
              ? "HandleNotAvailable"
              : "IdentityConflict",
        );
        assert.equal((await db.read("arrivals")).length, arrivalFirst ? 1 : 0);
      } finally {
        await db.close();
      }
    });

for (const [label, change] of [
  [
    "actual repository key",
    (operation) => ({
      ...operation,
      verificationMethods: { atproto: sourceKey.did() },
    }),
  ],
  [
    "signed handoff predecessor",
    (operation) => ({ ...operation, prev: sourcePlcHead }),
  ],
  [
    "destination endpoint",
    (operation) => ({
      ...operation,
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: "https://other.example.test",
        },
      },
    }),
  ],
  [
    "destination alias",
    (operation) => ({ ...operation, alsoKnownAs: ["at://other.example.test"] }),
  ],
  [
    "ordered custody",
    (operation) => ({
      ...operation,
      rotationKeys: [...rotationKeys].reverse(),
    }),
  ],
]) {
  test(`signed destination move rejects changed ${label} despite correct DTO and valid signature`, async () => {
    const { db, arrivals, claim, prepare, allocate } = await fixture();
    try {
      const prepared = await prepare();
      const version = await allocate(prepared.version);
      await arrivals.recordSignedOperation(claim, version, {
        operationId: "op-1",
        did,
        kind: "handoff",
        ...(await signed()),
      });
      const { sig: _signature, ...unsigned } = (await signed("b")).operation;
      const operation = await plc.signOperation(change(unsigned), hotKey);
      await assert.rejects(
        arrivals.recordSignedOperation(claim, version + 1, {
          operationId: "op-1",
          did,
          kind: "destination-move",
          repositoryKey: reservedKey.did(),
          operation,
          cid: String(await cidForCbor(operation)),
        }),
        { code: "OperationConflict" },
      );
      assert.equal((await db.read("arrival_signed_operations")).length, 1);
      assert.equal(await persistedVersion(db, "op-1"), version + 1);
    } finally {
      await db.close();
    }
  });
}

test("legacy create predecessor persists exact signed encoding and original CID", async () => {
  const { db, prepare } = await fixture();
  try {
    const recovery = await Secp256k1Keypair.create();
    const legacy = await plc.deprecatedSignCreate(
      {
        type: "create",
        signingKey: sourceKey.did(),
        recoveryKey: recovery.did(),
        handle: "dest.entryway.test",
        service: endpoint,
        prev: null,
      },
      recovery,
    );
    const normalized = plc.normalizeOp(legacy);
    const originalCid = String(await cidForCbor(legacy));
    assert.notEqual(originalCid, String(await cidForCbor(normalized)));
    const saved = await prepare({
      sourcePredecessor: legacy,
      sourcePlcHead: originalCid,
      source: {
        services: normalized.services,
        verificationMethods: normalized.verificationMethods,
        alsoKnownAs: normalized.alsoKnownAs,
      },
      approvedRotationKeys: [...normalized.rotationKeys, hotKey.did()],
    });
    assert.deepEqual(saved.sourcePredecessor, legacy);
    assert.equal(saved.sourcePlcHead, originalCid);
    assert.equal(
      (await query(db, "SELECT source_predecessor FROM arrivals"))[0]
        .source_predecessor,
      JSON.stringify(legacy),
    );
  } finally {
    await db.close();
  }
});

test("preparation rejects absent, fabricated and private-bearing authority without persisting it", async () => {
  const { db, prepare } = await fixture();
  try {
    for (const overrides of [
      { sourcePredecessor: undefined },
      { sourcePlcHead: head("a") },
      { source: { ...source, alsoKnownAs: ["at://changed.example.test"] } },
      { sourcePredecessor: { ...sourcePredecessor, privateKey: "not-a-key" } },
    ]) {
      await assert.rejects(prepare(overrides), { code: "InvalidAccount" });
      assert.equal((await db.read("arrivals")).length, 0);
    }
  } finally {
    await db.close();
  }
});

test("owner aggregate retains exact authority, signed journal, observation and external owner association", async () => {
  const { db, arrivals, claim, prepare, allocate } = await fixture();
  try {
    const prepared = await prepare();
    const version = await allocate(prepared.version);
    const handoff = await signed();
    await arrivals.recordSignedOperation(claim, version, {
      operationId: "op-1",
      did,
      kind: "handoff",
      ...handoff,
    });
    await arrivals.recordCanonicalHandoff(claim, version + 1, {
      operationId: "op-1",
      did,
      cid: handoff.cid,
    });
    await arrivals.retainUncertainAttempt(claim, version + 2, {
      operationId: "op-1",
      did,
      pdsId: "pds1",
      endpoint,
      reason: "publication-unobserved",
    });
    assert.equal(
      await arrivals.readArrivalAggregate("op-1", "other-user"),
      null,
    );
    const aggregate = await arrivals.readArrivalAggregate("op-1", "user-a");
    assert.deepEqual(aggregate.arrival.sourcePredecessor, sourcePredecessor);
    assert.deepEqual(aggregate.arrival.approvedRotationKeys, rotationKeys);
    assert.deepEqual(
      aggregate.signedOperations[0].operation,
      handoff.operation,
    );
    assert.equal(aggregate.progress.canonicalHandoffCid, handoff.cid);
    assert.deepEqual(aggregate.attempts, [
      {
        ownershipOperationId: claim.operationId,
        attemptId: claim.attemptId,
        fence: claim.fence,
        reason: "publication-unobserved",
      },
    ]);
    const before = await persistedVersion(db, "op-1");
    await arrivals.recordCanonicalHandoff(claim, 1, {
      operationId: "op-1",
      did,
      cid: handoff.cid,
    });
    await assert.rejects(
      arrivals.recordCanonicalHandoff({ ...claim, fence: claim.fence + 1 }, 1, {
        operationId: "op-1",
        did,
        cid: handoff.cid,
      }),
      { code: "OperationLeaseLost" },
    );
    assert.equal(await persistedVersion(db, "op-1"), before);
  } finally {
    await db.close();
  }
});

test("signed journal and its version roll back under a later outer failure", async () => {
  const { db, arrivals, claim, prepare } = await fixture();
  try {
    const prepared = await prepare();
    await assert.rejects(
      db.transact(async () => {
        await arrivals.recordSignedOperation(claim, prepared.version, {
          operationId: "op-1",
          did,
          kind: "handoff",
          ...(await signed()),
        });
        throw Error("InjectedJournalFailure");
      }),
      /InjectedJournalFailure/,
    );
    assert.equal((await db.read("arrival_signed_operations")).length, 0);
    assert.equal(await persistedVersion(db, "op-1"), prepared.version);
  } finally {
    await db.close();
  }
});

test("credential identity cannot authorize an unrelated operation and new admissions require current generation", async () => {
  const { db, arrivals, claim, prepare, prepareUnclaimed } = await fixture();
  try {
    const prepared = await prepare();
    const facts = {
      operationId: "op-1",
      did,
      method: "com.atproto.identity.submitPlcOperation",
      requestDigest: hash("d"),
      credentialIssuer: did,
      credentialJti: "unique-source-jti",
    };
    await arrivals.recordArrivalReplay(claim, prepared.version, facts, {
      codeHash: hash("a"),
      codeGeneration: 1,
    });
    await arrivals.rotateArrivalCode({
      operationId: "op-1",
      ownerUserId: "user-a",
      expectedVersion: prepared.version + 1,
      codeHash: hash("b"),
      codeLifetimeMs: day,
    });
    await assert.rejects(
      arrivals.recordArrivalReplay(
        claim,
        prepared.version + 2,
        {
          ...facts,
          method: "com.atproto.server.createAccount",
          credentialJti: "new-jti",
        },
        { codeHash: hash("a"), codeGeneration: 1 },
      ),
      { code: "AccountMismatch" },
    );
    await verifiedUser(db, "user-b", "second@example.test");
    await prepareUnclaimed({
      operationId: "op-2",
      did: otherDid,
      userId: "user-b",
      email: "second@example.test",
      handle: "second.entryway.test",
      codeHash: hash("c"),
    });
    await assert.rejects(
      arrivals.recordArrivalReplay(
        claim,
        1,
        { ...facts, operationId: "op-2", did: otherDid },
        { codeHash: hash("c"), codeGeneration: 1 },
      ),
      { code: "OperationConflict" },
    );
    assert.equal((await db.read("arrival_replay")).length, 1);
    assert.equal(await persistedVersion(db, "op-2"), 1);
  } finally {
    await db.close();
  }
});

// Exercise each storage mutation directly: execution ownership alone must not
// authorize another arrival, including paths that return a settled result.
for (const action of [
  "recordAllocationIntent",
  "recordReservationResult",
  "recordSignedOperation",
  "recordCanonicalHandoff",
  "retainUncertainAttempt",
  "recordArrivalReplay",
  "bindProvisionedArrival",
  "completeArrivalActivation",
  "recordCredentialFamily",
  "revokeArrivalCredentialFamilies",
  "repeatPendingBinding",
  "repeatSignedOperation",
  "repeatCanonicalHandoff",
  "repeatArrivalReplay",
]) {
  for (const ownershipState of [
    "unrelated",
    "forged-resource",
    "additional-binding",
    "stale",
    "expired",
  ]) {
    test(`persisted arrival ownership: ${action} with ${ownershipState}`, async () => {
      const f = await fixture();
      const { db, arrivals, claim } = f;
      const ownership = createOperationOwnershipStore(db);
      try {
        const claimedVersion = (await f.prepare()).version;
        const tuple = { operationId: "op-1", did, pdsId: "pds1", endpoint };
        const handoff = { ...tuple, kind: "handoff", ...(await signed()) };
        const facts = {
          operationId: "op-1",
          did,
          method: "com.atproto.identity.submitPlcOperation",
          requestDigest: hash("d"),
          credentialIssuer: did,
          credentialJti: "ownership-regression-jti",
        };
        const proof = { codeHash: hash("a"), codeGeneration: 1 };
        let version = claimedVersion;
        if (
          ["recordReservationResult", "retainUncertainAttempt"].includes(action)
        )
          version = (
            await arrivals.recordAllocationIntent(claim, version, tuple)
          ).version;
        if (
          [
            "bindProvisionedArrival",
            "repeatPendingBinding",
            "completeArrivalActivation",
            "recordCredentialFamily",
            "revokeArrivalCredentialFamilies",
          ].includes(action)
        )
          version = await f.allocate(version);
        if (
          [
            "repeatPendingBinding",
            "completeArrivalActivation",
            "recordCredentialFamily",
            "revokeArrivalCredentialFamilies",
          ].includes(action)
        )
          version = (await f.bind(version)).version;
        if (action === "revokeArrivalCredentialFamilies")
          version = (
            await arrivals.recordCredentialFamily({
              owner: claim,
              ...tuple,
              expectedVersion: version,
              familyId: "family-existing",
            })
          ).version;
        if (
          [
            "recordCanonicalHandoff",
            "repeatSignedOperation",
            "repeatCanonicalHandoff",
          ].includes(action)
        )
          version = (
            await arrivals.recordSignedOperation(claim, version, handoff)
          ).version;
        if (action === "repeatCanonicalHandoff")
          version = (
            await arrivals.recordCanonicalHandoff(claim, version, handoff)
          ).version;
        if (action === "repeatArrivalReplay") {
          await arrivals.recordArrivalReplay(claim, version, facts, proof);
          version += 1;
        }

        let owner = claim;
        if (
          ["unrelated", "forged-resource", "additional-binding"].includes(
            ownershipState,
          )
        ) {
          if (ownershipState === "additional-binding") {
            // Deliberately end the original coordinator before testing an
            // unrelated operation's alias. The fixture key marker is acknowledged.
            await ownership.checkpoint(claim, {
              phase: "fixture-ended",
              expected: null,
              pending: false,
            });
            await ownership.release(claim);
          }
          owner = await ownership.acquire({
            resource: `arrival:${otherDid}`,
            kind: "public-arrival",
            requestDigest: hash("e"),
            workerId: "unrelated-worker",
            leaseMs: 120_000,
          });
          if (ownershipState === "forged-resource")
            owner = { ...owner, resource: `arrival:${did}` };
          if (ownershipState === "additional-binding") {
            await ownership.bindResource(owner, `arrival:${did}`);
            assert.notEqual(owner.resource, `arrival:${did}`);
            assert.notEqual(owner.operationId, tuple.operationId);
          }
        }
        if (ownershipState === "stale")
          owner = { ...claim, fence: claim.fence + 1 };
        if (ownershipState === "expired")
          await query(
            db,
            "UPDATE authority_operations SET lease_expires_at = ? WHERE id = ?",
            [Date.now() - 1_000, claim.operationId],
            "run",
          );
        const invoke = () => {
          switch (action) {
            case "recordAllocationIntent":
              return arrivals.recordAllocationIntent(owner, version, tuple);
            case "recordReservationResult":
              return arrivals.recordReservationResult(owner, version, {
                ...tuple,
                signingKey: reservedKey.did(),
              });
            case "recordSignedOperation":
            case "repeatSignedOperation":
              return arrivals.recordSignedOperation(
                owner,
                claimedVersion,
                handoff,
              );
            case "recordCanonicalHandoff":
              return arrivals.recordCanonicalHandoff(owner, version, handoff);
            case "repeatCanonicalHandoff":
              return arrivals.recordCanonicalHandoff(
                owner,
                claimedVersion,
                handoff,
              );
            case "retainUncertainAttempt":
              return arrivals.retainUncertainAttempt(owner, version, {
                ...tuple,
                reason: "lost-response",
              });
            case "recordArrivalReplay":
            case "repeatArrivalReplay":
              return arrivals.recordArrivalReplay(
                owner,
                claimedVersion,
                facts,
                proof,
              );
            case "bindProvisionedArrival":
              return f.bind(version, { owner });
            case "repeatPendingBinding":
              return f.bind(version - 1, { owner });
            case "completeArrivalActivation":
              return arrivals.completeArrivalActivation({
                owner,
                ...tuple,
                expectedVersion: version,
                userId: "user-a",
                activation: {
                  backendActiveObserved: true,
                  method: "com.atproto.server.activateAccount",
                  observedAt: Date.now(),
                },
              });
            case "recordCredentialFamily":
              return arrivals.recordCredentialFamily({
                owner,
                ...tuple,
                expectedVersion: version,
                familyId: "family-new",
              });
            case "revokeArrivalCredentialFamilies":
              return arrivals.revokeArrivalCredentialFamilies({
                owner,
                operationId: tuple.operationId,
                expectedVersion: version,
              });
            default:
              throw Error("UncoveredArrivalMutation");
          }
        };
        const snapshot = async () => ({
          ...(await claimSnapshot(db)),
          attempts: await db.read("arrival_attempts"),
          families: await db.read("arrival_families"),
          replay: await db.read("arrival_replay"),
          operations: await db.read("authority_operations"),
          admissions: await db.read("operation_admissions"),
        });
        const before = await snapshot();
        // An operation bound to the resource afterwards is not the arrival's own
        // claim, so it is refused like any other foreign owner.
        await assert.rejects(invoke(), {
          code: ["stale", "expired"].includes(ownershipState)
            ? "OperationLeaseLost"
            : "OperationConflict",
        });
        assert.deepEqual(await snapshot(), before);
      } finally {
        await db.close();
      }
    });
  }
}

test("generic arrival attempts settle only exact acknowledged receipts without allocation uncertainty", async () => {
  const f = await fixture();
  const store = createOperationOwnershipStore(f.db);
  try {
    let version = await f.allocate((await f.prepare()).version);
    const receipt = await store.beginExternal(f.claim, {
      step: "incoming-creation",
      target: endpoint,
      method: "com.atproto.server.createAccount",
      intentDigest: hash("e"),
    });
    const input = {
      operationId: "op-1",
      did,
      externalAttemptId: receipt.id,
      step: "incoming-creation",
    };
    version = (
      await f.arrivals.associateArrivalAttempt(f.claim, version, input)
    ).version;
    assert.equal(
      (await f.arrivals.readArrivalAggregate("op-1", "user-a")).reservation
        .uncertainReason,
      null,
    );
    await assert.rejects(
      f.arrivals.settleArrivalAttempt(f.claim, version, input),
      { code: "OperationRecoveryRequired" },
    );
    await assert.rejects(f.bind(version), {
      code: "OperationRecoveryRequired",
    });
    await assert.rejects(
      f.arrivals.settleArrivalAttempt(f.claim, version, {
        ...input,
        externalAttemptId: "wrong",
      }),
      { code: "OperationConflict" },
    );
    await store.acknowledgeExternal(f.claim, receipt, null);
    await assert.rejects(
      f.arrivals.settleArrivalAttempt(
        { ...f.claim, fence: f.claim.fence + 1 },
        version,
        input,
      ),
    );
    version = (await f.arrivals.settleArrivalAttempt(f.claim, version, input))
      .version;
    assert.equal(
      (await f.arrivals.settleArrivalAttempt(f.claim, version, input)).kind,
      "already-settled",
    );
    const bound = await f.bind(version);
    assert.equal((await f.bind(bound.version)).kind, "already-settled");
  } finally {
    await f.db.close();
  }
});

test("settlement accepts only a null result or an approved safe-retry disposition", async () => {
  const f = await fixture();
  const store = createOperationOwnershipStore(f.db);
  try {
    let version = await f.allocate((await f.prepare()).version);
    const receipt = await store.beginExternal(f.claim, {
      step: "incoming-activation",
      target: endpoint,
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: hash("f"),
    });
    const input = {
      operationId: "op-1",
      did,
      externalAttemptId: receipt.id,
      step: "incoming-activation",
    };
    version = (
      await f.arrivals.associateArrivalAttempt(f.claim, version, input)
    ).version;
    await store.acknowledgeExternal(f.claim, receipt, null);
    for (const result of [
      '{"recovery":"applied"}',
      '{"recovery":"unapplied","extra":1}',
      '{"recovery":"unapplied"} ',
      '{"recovery":null}',
      '"null"',
      "true",
      "{}",
    ]) {
      await query(
        f.db,
        "UPDATE external_operation_attempts SET result = ? WHERE id = ?",
        [result, receipt.id],
        "run",
      );
      await assert.rejects(
        f.arrivals.settleArrivalAttempt(f.claim, version, input),
        { code: "OperationRecoveryRequired" },
        result,
      );
    }
    await query(
      f.db,
      "UPDATE external_operation_attempts SET result = ? WHERE id = ?",
      ['{"recovery":"replay-safe"}', receipt.id],
      "run",
    );
    assert.equal(
      (await f.arrivals.settleArrivalAttempt(f.claim, version, input)).kind,
      "applied",
    );
  } finally {
    await f.db.close();
  }
});

test("completed generic receipt association never clears allocation uncertainty", async () => {
  const f = await fixture();
  const store = createOperationOwnershipStore(f.db);
  try {
    let version = await f.allocate((await f.prepare()).version);
    const receipt = await store.beginExternal(f.claim, {
      step: "incoming-pause",
      target: endpoint,
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: hash("f"),
    });
    await store.acknowledgeExternal(f.claim, receipt, null);
    const input = {
      operationId: "op-1",
      did,
      externalAttemptId: receipt.id,
      step: "incoming-pause",
    };
    // Completed receipts can be associated after dispatch, including recovery.
    version = (
      await f.arrivals.associateArrivalAttempt(f.claim, version, input)
    ).version;
    await f.arrivals.retainUncertainAttempt(f.claim, version, {
      operationId: "op-1",
      did,
      pdsId: "pds1",
      endpoint,
      reason: "allocation-result-lost",
    });
    version = (await f.arrivals.readArrival("op-1", "user-a")).version;
    version = (await f.arrivals.settleArrivalAttempt(f.claim, version, input))
      .version;
    assert.equal(
      (await f.arrivals.readArrivalAggregate("op-1", "user-a")).reservation
        .uncertainReason,
      "allocation-result-lost",
    );
    await assert.rejects(f.bind(version), {
      code: "OperationRecoveryRequired",
    });
  } finally {
    await f.db.close();
  }
});

test("arrival storage fixture ordinary writes require admitted registry placement", async () => {
  const { db, accounts, registryFixture } = await fixture();
  try {
    await assert.rejects(
      registryFixture.storage.insertAccount({
        ...ordinaryAccount,
        pdsRevision: registryFixture.revision,
      }),
      { code: "InvalidAccount" },
    );
    assert.equal(await accounts.getByDid(ordinaryAccount.did), null);
    await accounts.insertAccount(ordinaryAccount);
    const saved = await accounts.getByDid(ordinaryAccount.did);
    assert.equal(saved.pdsRevision, registryFixture.revision);
    assert.equal(saved.pdsUrl, hosts[0].url);
  } finally {
    await db.close();
  }
});

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { sql } from "drizzle-orm";
import { createSpacesMigrationClient } from "../../dist/src/pds/spaces-migration-client.js";
import { createKemPublisher } from "../../dist/src/features/spaces-migration/publish-kem.js";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { world, UNMAPPED } from "../support/pds-reference-proof-fixture.mjs";

async function setupKemWorld(t, options = {}) {
  const w = await world(t, { empty: true, ...options });
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwtJwk = privateKey.export({ format: "jwk" });
  const kemKeys = new Map();
  const counters = { plcWrites: 0, prepareCalls: 0, completeCalls: 0 };
  const hooks = {
    beforePlcSend: null,
    afterPlcSend: null,
    onComplete: null,
    onObserveCustody: null,
  };
  const plcClient = w.accounts.plcClient;
  const did = w.signups.one.did;
  const genesis = (await plcClient.getAuditableLog(did)).at(-1).operation;
  const signingKey = genesis.verificationMethods.atproto;
  const kemKey = (await P256Keypair.create()).did();
  kemKeys.set(did, { kemKey, signingKey });

  const originalSend = plcClient.sendOperation.bind(plcClient);
  plcClient.sendOperation = async (targetDid, operation) => {
    if (hooks.beforePlcSend) await hooks.beforePlcSend(targetDid, operation);
    const currentHead = await plcClient.getLastOp(targetDid);
    const currentCid = String(await cidForCbor(currentHead));
    if (operation.prev !== currentCid)
      throw new plc.PlcClientError(
        412,
        "If-Match does not match the most recent operation",
      );
    counters.plcWrites += 1;
    await originalSend(targetDid, operation);
    if (hooks.afterPlcSend) await hooks.afterPlcSend(targetDid, operation);
  };

  const spacesMigrationClient = await createSpacesMigrationClient({
    serviceDid: "did:web:entryway.example",
    jwtJwk,
    placement: w.accounts.placement,
    registryVerifier: w.accounts.registryVerifier,
    registryTransport: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.pathname.endsWith("/internal.pds.prepareSpacesMigration")) {
        counters.prepareCalls += 1;
        const entry = kemKeys.get(body.did);
        if (!entry)
          return new Response(JSON.stringify({ error: "NotFound" }), {
            status: 400,
          });
        return new Response(JSON.stringify(entry), { status: 200 });
      }
      if (url.pathname.endsWith("/internal.pds.completeSpacesMigration")) {
        counters.completeCalls += 1;
        if (hooks.onComplete) {
          const custom = await hooks.onComplete(body.did);
          if (custom) return custom;
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const baseObserve = w.accounts.observeCustody;
  const publishKem = createKemPublisher({
    db: w.db,
    custody: w.accounts.custody,
    config: w.config,
    get: (d) => w.accounts.get(d),
    pdsFor: (row) => w.accounts.pdsFor(row),
    placement: w.accounts.placement,
    registryVerifier: w.accounts.registryVerifier,
    journal: (op) => w.accounts.journal(op),
    serialized: (d, perform, intent) =>
      w.accounts.serialized(d, perform, intent),
    assertNoMigration: (d) => w.accounts.assertNoMigration(d),
    plcClient,
    observeCustody: async (d) => {
      if (hooks.onObserveCustody) await hooks.onObserveCustody(d);
      return baseObserve(d);
    },
    plcSigner: w.accounts.plcSigner,
    ownership: w.accounts.ownership,
    spacesMigrationClient,
  });

  const approvePending = async (targetDid, action) => {
    const pending = await w.accounts.ownership.pendingExternal(targetDid);
    assert.ok(pending, "expected pending external attempt");
    await w.accounts.ownership.approveRecovery({
      operationId: pending.operationId,
      externalAttemptId: pending.id,
      executionAttemptId: pending.executionAttemptId,
      target: pending.target,
      dispatcherIsolationReference: "fixture:isolated",
      upstreamDrainReference: "fixture:drained",
      action,
    });
  };

  const assertHostProofPasses = async () => {
    await w.guard("three");
    await w.guard("four");
  };

  return {
    w,
    plcClient,
    did,
    kemKey,
    signingKey,
    kemKeys,
    counters,
    hooks,
    publishKem,
    approvePending,
    assertHostProofPasses,
  };
}

test("happy path publishes atproto_kem, records custody, completes PDS, and passes host proof", async (t) => {
  const {
    w,
    plcClient,
    did,
    kemKey,
    counters,
    publishKem,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  const beforeHead = await plcClient.getLastOp(did);
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, kemKey);
  assert.equal(outcome.alreadyPublished, false);
  assert.ok(outcome.plcOpCid);
  assert.equal(counters.plcWrites, 1);
  assert.equal(counters.completeCalls, 1);
  const afterHead = await plcClient.getLastOp(did);
  assert.equal(afterHead.verificationMethods.atproto_kem, kemKey);
  assert.deepEqual(afterHead.rotationKeys, beforeHead.rotationKeys);
  assert.deepEqual(afterHead.alsoKnownAs, beforeHead.alsoKnownAs);
  assert.deepEqual(afterHead.services, beforeHead.services);
  const signedRows = (await w.db.read("custody_history")).filter(
    (row) =>
      row.did === did && row.cid === outcome.plcOpCid && row.kind === "signed",
  );
  assert.equal(signedRows[0].provenance, "entryway-authorized");
  await assertHostProofPasses();
});

test("already-published short-circuit skips PLC signing and still completes PDS", async (t) => {
  const {
    w,
    plcClient,
    did,
    kemKey,
    signingKey,
    counters,
    publishKem,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  const head = await plcClient.getLastOp(did);
  const preSigned = await w.accounts.plcSigner.signKemPublication(
    head,
    {
      kemKey,
      expectedSigningKey: signingKey,
      expectedPdsEndpoint: "https://one.example",
    },
    async () => {},
  );
  await plcClient.sendOperation(did, preSigned);
  counters.plcWrites = 0;

  const outcome = await publishKem(did);
  assert.deepEqual(outcome, {
    status: "published",
    kemKey,
    alreadyPublished: true,
    plcOpCid: null,
  });
  assert.equal(counters.plcWrites, 0);
  assert.equal(counters.completeCalls, 1);
  await assertHostProofPasses();
});

test("lost-response recovery after PLC apply observes applied without re-signing", async (t) => {
  const {
    did,
    kemKey,
    counters,
    hooks,
    publishKem,
    approvePending,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  let dropped = false;
  hooks.afterPlcSend = async () => {
    if (!dropped) {
      dropped = true;
      throw new Error("socket hang up");
    }
  };
  await assert.rejects(() => publishKem(did), /socket hang up/);
  assert.equal(counters.plcWrites, 1);
  await approvePending(did, "observe");
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, kemKey);
  assert.equal(counters.plcWrites, 1);
  assert.equal(counters.completeCalls, 1);
  await assertHostProofPasses();
});

test("lost-response recovery before PLC apply replays exact saved op bytes with same CID", async (t) => {
  const {
    w,
    plcClient,
    did,
    kemKey,
    counters,
    hooks,
    publishKem,
    approvePending,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  let dropped = false;
  hooks.beforePlcSend = async () => {
    if (!dropped) {
      dropped = true;
      throw new Error("ECONNRESET");
    }
  };
  await assert.rejects(() => publishKem(did), /ECONNRESET/);
  const savedCid = (await w.db.get("operations", `spaces-kem-publish:${did}`))
    .plcOpCid;
  assert.equal(counters.plcWrites, 0);
  await approvePending(did, "retry-if-safe");
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, kemKey);
  assert.equal(outcome.plcOpCid, savedCid);
  assert.equal(counters.plcWrites, 1);
  assert.equal(
    String(await cidForCbor(await plcClient.getLastOp(did))),
    savedCid,
  );
  await assertHostProofPasses();
});

test("lost-response during completeSpacesMigration and KemKeyNotPublished retry without re-signing", async (t) => {
  const {
    did,
    kemKey,
    counters,
    hooks,
    publishKem,
    approvePending,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  let step = 0;
  hooks.onComplete = async () => {
    step += 1;
    if (step === 1) throw new Error("pds disconnect");
    if (step === 2)
      return new Response(JSON.stringify({ error: "KemKeyNotPublished" }), {
        status: 400,
      });
    return null;
  };
  await assert.rejects(
    () => publishKem(did),
    (err) => err?.reason === "upstream-transient",
  );
  assert.equal(counters.plcWrites, 1);
  await approvePending(did, "retry-if-safe");
  const deferred = await publishKem(did);
  assert.deepEqual(deferred, {
    status: "deferred",
    reason: "kem-not-visible-yet",
  });
  assert.equal(counters.plcWrites, 1);
  const done = await publishKem(did);
  assert.equal(done.status, "published");
  assert.equal(done.kemKey, kemKey);
  assert.equal(counters.plcWrites, 1);
  await assertHostProofPasses();
});

test("CustodyEvidenceUnavailable on post-publish observe sets refresh-pending and still completes", async (t) => {
  const { w, did, hooks, publishKem, assertHostProofPasses } =
    await setupKemWorld(t);
  let calls = 0;
  hooks.onObserveCustody = async () => {
    calls += 1;
    if (calls === 2)
      throw Object.assign(new Error("unavailable"), {
        code: "CustodyEvidenceUnavailable",
      });
  };
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  const pending = await w.db.get("custody:refresh-pending", did);
  assert.equal(pending.error, "CustodyEvidenceUnavailable");
  await assertHostProofPasses();
});

test("concurrent handle-change 412 retry preserves both handle and atproto_kem and passes host proof", async (t) => {
  const {
    w,
    plcClient,
    did,
    kemKey,
    counters,
    hooks,
    publishKem,
    assertHostProofPasses,
  } = await setupKemWorld(t);
  let injected = false;
  hooks.beforePlcSend = async (targetDid) => {
    if (injected) return;
    injected = true;
    const head = await plcClient.getLastOp(targetDid);
    const handleOp = await w.accounts.plcSigner.signHandleUpdate(
      head,
      "alice-new.example",
      async () => {},
    );
    await plcClient.sendOperation(targetDid, handleOp);
  };
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, kemKey);
  assert.equal(counters.plcWrites, 2);
  const finalHead = await plcClient.getLastOp(did);
  assert.deepEqual(finalHead.alsoKnownAs, ["at://alice-new.example"]);
  assert.equal(finalHead.verificationMethods.atproto_kem, kemKey);
  await assertHostProofPasses();
});

test("refusals write zero custody rows and zero PLC operations", async (t) => {
  const { w, plcClient, did, kemKey, counters, publishKem } =
    await setupKemWorld(t);
  const beforeOps = (await w.db.read("custody_operations")).filter(
    (r) => r.did === did,
  ).length;
  const beforeHist = (await w.db.read("custody_history")).filter(
    (r) => r.did === did,
  ).length;
  const head = await plcClient.getLastOp(did);
  const otherKey = (await Secp256k1Keypair.create()).did();
  const baseLastOp = plcClient.getLastOp.bind(plcClient);
  const cases = [
    [
      { ...head, rotationKeys: [otherKey] },
      { status: "deferred", reason: "authority-not-delegated" },
    ],
    [
      { type: "plc_tombstone", prev: "bafyreia", sig: "sig" },
      { status: "unpublishable", reason: "tombstoned" },
    ],
    [
      { ...head, verificationMethods: { atproto: otherKey } },
      { status: "unpublishable", reason: "signing-key-not-held" },
    ],
    [
      {
        ...head,
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: "https://other.example",
          },
        },
      },
      { status: "unpublishable", reason: "wrong-host" },
    ],
  ];
  for (const [overrideHead, expected] of cases) {
    plcClient.getLastOp = async () => overrideHead;
    assert.deepEqual(await publishKem(did), expected);
  }
  plcClient.getLastOp = baseLastOp;
  assert.equal(counters.plcWrites, 0);
  assert.equal(
    (await w.db.read("custody_operations")).filter((r) => r.did === did).length,
    beforeOps,
  );
  assert.equal(
    (await w.db.read("custody_history")).filter((r) => r.did === did).length,
    beforeHist,
  );
  assert.ok(kemKey);
});

test("tampered signed spaces-kem-publish custody record fails host proof closed", async (t) => {
  const { w, did, publishKem } = await setupKemWorld(t);
  const outcome = await publishKem(did);
  assert.equal(outcome.status, "published");
  const row = (await w.db.read("custody_operations")).find(
    (r) => r.did === did && r.cid === outcome.plcOpCid,
  );
  const original = JSON.parse(row.operation);
  const tamperings = [
    { ...original, alsoKnownAs: ["at://tampered.example"] },
    { ...original, rotationKeys: [original.rotationKeys[0]] },
    {
      ...original,
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: "https://evil.example",
        },
      },
    },
    {
      ...original,
      verificationMethods: { atproto: original.verificationMethods.atproto },
    },
  ];
  for (const mutated of tamperings) {
    await w.run(
      sql`UPDATE custody_operations SET operation = ${JSON.stringify(mutated)} WHERE did = ${did} AND cid = ${outcome.plcOpCid}`,
    );
    await assert.rejects(() => w.guard("three"), UNMAPPED);
  }
});

test("existing-stock account with observed custody chain publishes KEM and passes host proof", async (t) => {
  const { w, plcClient, kemKeys, publishKem, assertHostProofPasses } =
    await setupKemWorld(t, { activate: true });
  const repoKey = await Secp256k1Keypair.create();
  const kemKey = (await P256Keypair.create()).did();
  const { did: stockDid, op: stockGenesis } =
    await w.accounts.plcSigner.signGenesis({
      signingKey: repoKey.did(),
      rotationKeys: [
        w.config.plcRecoveryKeyDid,
        w.accounts.plcSigner.publicKey(),
      ],
      handle: "stock.example",
      pds: "https://one.example",
    });
  const baseAuditLog = plcClient.getAuditableLog.bind(plcClient);
  const baseLastOp = plcClient.getLastOp.bind(plcClient);
  const baseSend = plcClient.sendOperation.bind(plcClient);
  const stockOps = [stockGenesis];
  plcClient.getAuditableLog = async (d) =>
    d === stockDid
      ? Promise.all(
          stockOps.map(async (operation) => ({
            did: stockDid,
            operation,
            cid: String(await cidForCbor(operation)),
            nullified: false,
            createdAt: new Date().toISOString(),
          })),
        )
      : baseAuditLog(d);
  plcClient.getLastOp = async (d) =>
    d === stockDid ? stockOps.at(-1) : baseLastOp(d);
  plcClient.sendOperation = async (d, op) => {
    if (d === stockDid) {
      stockOps.push(op);
      return;
    }
    return baseSend(d, op);
  };
  const existing = (await w.db.read("accounts")).find(
    (row) => row.did === w.signups.one.did,
  );
  const existingData = JSON.parse(existing.data);
  await w.db.insert("accounts", {
    ...existing,
    did: stockDid,
    email: "stock@example.test",
    handle: "stock.example",
    sequence: 99,
    data: JSON.stringify({
      ...existingData,
      did: stockDid,
      email: "stock@example.test",
      handle: "stock.example",
    }),
  });
  kemKeys.set(stockDid, { kemKey, signingKey: repoKey.did() });
  const outcome = await publishKem(stockDid);
  assert.equal(outcome.status, "published");
  assert.equal(stockOps.at(-1).verificationMethods.atproto_kem, kemKey);
  await assertHostProofPasses();
});

test("412 followed by eligibility exit passes host proof and subsequent publish signs fresh", async (t) => {
  const s = await setupKemWorld(t);
  const otherKey = await Secp256k1Keypair.create({ exportable: true });
  const otherSigner = await Secp256k1MigrationPlcSigner.fromHex(
    Buffer.from(await otherKey.export()).toString("hex"),
  );
  const originalKeys = (await s.plcClient.getLastOp(s.did)).rotationKeys;
  let injected = false;
  s.hooks.beforePlcSend = async (targetDid) => {
    if (injected) return;
    injected = true;
    const op = await s.w.accounts.plcSigner.signPublicUpdate(
      await s.plcClient.getLastOp(targetDid),
      { rotationKeys: [otherKey.did()] },
      async () => {},
    );
    await s.plcClient.sendOperation(targetDid, op);
  };
  assert.deepEqual(await s.publishKem(s.did), {
    status: "deferred",
    reason: "authority-not-delegated",
  });
  await s.assertHostProofPasses();

  const restored = await otherSigner.signPublicUpdate(
    await s.plcClient.getLastOp(s.did),
    { rotationKeys: originalKeys },
    async () => {},
  );
  await s.plcClient.sendOperation(s.did, restored);
  const writesBefore = s.counters.plcWrites;
  const outcome = await s.publishKem(s.did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, s.kemKey);
  assert.equal(s.counters.plcWrites, writesBefore + 1);
  assert.equal(
    (await s.plcClient.getLastOp(s.did)).verificationMethods.atproto_kem,
    s.kemKey,
  );
  await s.assertHostProofPasses();
});

test("double-412 IdentityChanged passes host proof and next publish does not reuse stale plcOp", async (t) => {
  const s = await setupKemWorld(t);
  let injected = 0;
  let injecting = false;
  s.hooks.beforePlcSend = async (targetDid) => {
    if (injecting || injected >= 2) return;
    injecting = true;
    injected += 1;
    try {
      const op = await s.w.accounts.plcSigner.signHandleUpdate(
        await s.plcClient.getLastOp(targetDid),
        `alice-v${injected}.example`,
        async () => {},
      );
      await s.plcClient.sendOperation(targetDid, op);
    } finally {
      injecting = false;
    }
  };
  await assert.rejects(
    () => s.publishKem(s.did),
    (err) => err?.error === "IdentityChanged" && err?.status === 409,
  );
  await s.assertHostProofPasses();

  const writesBefore = s.counters.plcWrites;
  const outcome = await s.publishKem(s.did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, s.kemKey);
  assert.equal(s.counters.plcWrites, writesBefore + 1);
  const finalHead = await s.plcClient.getLastOp(s.did);
  assert.deepEqual(finalHead.alsoKnownAs, ["at://alice-v2.example"]);
  assert.equal(finalHead.verificationMethods.atproto_kem, s.kemKey);
  await s.assertHostProofPasses();
});

test("412 retry followed by lost response on publish-kem-key:1 recovers via observe and passes host proof", async (t) => {
  const s = await setupKemWorld(t);
  let injected = false;
  let droppedRetry = false;
  s.hooks.beforePlcSend = async (targetDid) => {
    if (injected) return;
    injected = true;
    const op = await s.w.accounts.plcSigner.signHandleUpdate(
      await s.plcClient.getLastOp(targetDid),
      "alice-retry.example",
      async () => {},
    );
    await s.plcClient.sendOperation(targetDid, op);
  };
  s.hooks.afterPlcSend = async (_targetDid, op) => {
    if (!droppedRetry && op.verificationMethods?.atproto_kem === s.kemKey) {
      droppedRetry = true;
      throw new Error("socket hang up on retry");
    }
  };

  await assert.rejects(() => s.publishKem(s.did), /socket hang up on retry/);
  assert.equal(s.counters.plcWrites, 2);
  const pending = await s.w.accounts.ownership.pendingExternal(s.did);
  assert.equal(pending?.step, "publish-kem-key:1");
  const journal = await s.w.db.get("operations", `spaces-kem-publish:${s.did}`);
  assert.equal(journal?.dispatchStep, "publish-kem-key:1");

  await s.approvePending(s.did, "observe");
  const outcome = await s.publishKem(s.did);
  assert.equal(outcome.status, "published");
  assert.equal(outcome.kemKey, s.kemKey);
  assert.equal(outcome.alreadyPublished, false);
  assert.equal(s.counters.plcWrites, 2);
  assert.equal(s.counters.completeCalls, 1);
  const finalHead = await s.plcClient.getLastOp(s.did);
  assert.deepEqual(finalHead.alsoKnownAs, ["at://alice-retry.example"]);
  assert.equal(finalHead.verificationMethods.atproto_kem, s.kemKey);
  await s.assertHostProofPasses();
});

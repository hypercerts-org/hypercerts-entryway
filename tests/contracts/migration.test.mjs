import { verifyCommitSig } from "@atproto/repo";
import assert from "node:assert/strict";
import test from "node:test";
import * as plc from "@did-plc/lib";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { eq } from "drizzle-orm";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { publishRetainedReturn } from "../../dist/src/features/pds-migration/publish-retained-return.mjs";
import { fixture } from "../support/migration-fixture.mjs";

for (const fault of [
  "target-changed-after-verification",
  "plc-changed-after-verification",
]) {
  test(`${fault} prevents placement after bulk verification`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.notEqual(operation.phase, "complete");
  });
}

for (const fault of [
  "source-active-after-import",
  "source-changed-after-import",
]) {
  test(`${fault} prevents target activation`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      /Source is active or changed before target activation/,
    );
    assert.equal(f.state.target.active, false);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });
}

for (const outcome of ["success", "lost-response", "foreign-head"]) {
  test(`retained return PLC publication ${outcome} uses the durable exact intent`, async (t) => {
    const f = await fixture(t);
    const previous = f.getCurrent();
    let saved;
    const signed = await f.accounts.plcSigner.signManagedMove(
      previous,
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (operation, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: operation,
          plcOpCid: cid,
        };
      },
    );
    const transfers = createActiveDidTransferStore(f.db);
    let sends = 0;
    f.accounts.plcClient.sendOperation = async (_did, op) => {
      sends++;
      f.setCurrent(op);
      if (outcome !== "success") throw new Error("lost PLC response");
    };
    const publish = () =>
      f.accounts.ownership.accountStep(
        f.row.did,
        { kind: "managed-migration", request: { targetPdsId: "pds2" } },
        async () => {
          if (!saved.authorityOperationId) {
            saved.authorityOperationId =
              f.accounts.ownership.currentClaim.operationId;
            await transfers.claim({
              did: saved.did,
              operationId: saved.id,
              transferKind: "managed",
            });
            await f.db.set("migration:history", saved.id, saved);
            await f.db.set(
              "migration:operations",
              `migrate:${saved.did}`,
              saved,
            );
          }
          return publishRetainedReturn({
            db: f.db,
            ownership: f.accounts.ownership,
            transfers,
            plcClient: f.accounts.plcClient,
            plcUrl: "https://plc.example",
            operation: saved,
          });
        },
      );
    if (outcome === "success") await publish();
    else {
      await assert.rejects(publish(), /lost PLC response/);
      if (outcome === "foreign-head") {
        const foreign = await f.accounts.plcSigner.signManagedMove(
          signed,
          { repositoryKey: f.sourceKey.did(), kemKey: undefined },
          f.hosts[0].url,
          async () => {},
        );
        f.setCurrent(foreign);
      }
      await f.recover("retry-if-safe");
      if (outcome === "foreign-head")
        await assert.rejects(publish(), /observed account state/);
      else await publish();
    }
    assert.equal(sends, 1);
    if (outcome !== "foreign-head") assert.deepEqual(f.getCurrent(), signed);
  });
}

for (const boundary of ["send", "recovery", "final-head"]) {
  test(`retained return rejects transfer replacement during ${boundary} read`, async (t) => {
    const f = await fixture(t);
    const transfers = createActiveDidTransferStore(f.db);
    let saved,
      sends = 0,
      reads = 0,
      replaceAt = Infinity;
    await f.accounts.plcSigner.signManagedMove(
      f.getCurrent(),
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (op, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: op,
          plcOpCid: cid,
        };
      },
    );
    const owner = () => ({
      did: saved.did,
      operationId: saved.id,
      transferKind: "managed",
    });
    const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
    f.accounts.plcClient.getLastOp = async (...args) => {
      const result = await getLastOp(...args);
      if (++reads === replaceAt) {
        assert.equal(await transfers.release(owner()), true);
        assert.equal(
          await transfers.claim({ ...owner(), operationId: "successor" }),
          true,
        );
      }
      return result;
    };
    f.accounts.plcClient.sendOperation = async (_did, op) => {
      sends++;
      f.setCurrent(op);
      if (boundary === "recovery") throw new Error("lost PLC response");
    };
    const publish = () =>
      f.accounts.ownership.accountStep(
        f.row.did,
        { kind: "managed-migration", request: { targetPdsId: "pds2" } },
        async () => {
          if (!saved.authorityOperationId) {
            saved.authorityOperationId =
              f.accounts.ownership.currentClaim.operationId;
            assert.equal(await transfers.claim(owner()), true);
            await f.db.set("migration:history", saved.id, saved);
            await f.db.set(
              "migration:operations",
              `migrate:${saved.did}`,
              saved,
            );
          }
          await publishRetainedReturn({
            db: f.db,
            ownership: f.accounts.ownership,
            transfers,
            plcClient: f.accounts.plcClient,
            plcUrl: "https://plc.example",
            operation: saved,
          });
        },
      );
    if (boundary === "recovery") {
      await assert.rejects(publish(), /lost PLC response/);
      await f.recover("retry-if-safe");
      replaceAt = reads + 1;
    } else replaceAt = boundary === "send" ? 2 : 3;
    await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    assert.equal(sends, boundary === "send" ? 0 : 1);
    const attempts = await f.db.read("external_operation_attempts");
    assert.equal(attempts.length, 1);
    assert.equal(
      attempts[0].state,
      boundary === "final-head"
        ? "acknowledged"
        : boundary === "recovery"
          ? "recovery-approved"
          : "dispatched",
    );
  });
}

for (const fault of [
  "missing-claim",
  "wrong-did",
  "wrong-kind",
  "wrong-authority",
  "wrong-transfer",
  "missing-transfer",
  "wrong-journal",
  "wrong-cid",
  "wrong-key",
  "wrong-endpoint",
  "wrong-signer",
]) {
  test(`retained return publication refuses ${fault} without a dispatch`, async (t) => {
    const f = await fixture(t);
    const transfers = createActiveDidTransferStore(f.db);
    const previous = f.getCurrent();
    let saved;
    await f.accounts.plcSigner.signManagedMove(
      previous,
      { repositoryKey: f.targetKey.did(), kemKey: undefined },
      f.hosts[1].url,
      async (op, _facts, cid) => {
        saved = {
          id: crypto.randomUUID(),
          did: f.row.did,
          returnIntent: {
            signingKey: f.targetKey.did(),
            targetPdsUrl: f.hosts[1].url,
          },
          plcOp: op,
          plcOpCid: cid,
        };
      },
    );
    if (fault === "wrong-signer") {
      const rogue = await Secp256k1Keypair.create({ exportable: true });
      const { sig: _sig, ...unsigned } = saved.plcOp;
      saved.plcOp = await plc.signOperation(unsigned, rogue);
      saved.plcOpCid = String(await cidForCbor(saved.plcOp));
    }
    if (fault === "wrong-cid") saved.plcOpCid = "wrong";
    if (fault === "wrong-key")
      saved.returnIntent.signingKey = f.sourceKey.did();
    if (fault === "wrong-endpoint")
      saved.returnIntent.targetPdsUrl = f.hosts[0].url;
    let sends = 0,
      reads = 0;
    f.accounts.plcClient.sendOperation = async () => {
      sends++;
    };
    const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
    f.accounts.plcClient.getLastOp = async (...args) => {
      reads++;
      return getLastOp(...args);
    };
    const publish = () =>
      publishRetainedReturn({
        db: f.db,
        transfers,
        ownership: f.accounts.ownership,
        plcClient: f.accounts.plcClient,
        plcUrl: "https://plc.example",
        operation: saved,
      });
    if (fault === "missing-claim") {
      await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    } else {
      await f.accounts.ownership.run(
        fault === "wrong-did" ? "did:plc:other" : f.row.did,
        {
          kind: fault === "wrong-kind" ? "other" : "managed-migration",
          request: {},
        },
        async () => {
          saved.authorityOperationId =
            fault === "wrong-authority"
              ? "other"
              : f.accounts.ownership.currentClaim.operationId;
          await f.db.set("migration:history", saved.id, saved);
          await f.db.set(
            "migration:operations",
            `migrate:${saved.did}`,
            fault === "wrong-journal" ? { ...saved, id: "other" } : saved,
          );
          if (fault !== "missing-transfer")
            await transfers.claim({
              did: saved.did,
              operationId: fault === "wrong-transfer" ? "other" : saved.id,
              transferKind: "managed",
            });
          if (
            [
              "wrong-did",
              "wrong-kind",
              "wrong-authority",
              "wrong-transfer",
              "missing-transfer",
              "wrong-journal",
              "wrong-cid",
            ].includes(fault)
          )
            await assert.rejects(publish(), {
              error: "OperationRecoveryRequired",
            });
          else await assert.rejects(publish());
        },
      );
    }
    assert.equal(sends, 0);
    assert.equal((await f.db.read("external_operation_attempts")).length, 0);
    if (
      [
        "missing-claim",
        "wrong-did",
        "wrong-kind",
        "wrong-authority",
        "wrong-transfer",
        "missing-transfer",
        "wrong-journal",
        "wrong-cid",
      ].includes(fault)
    )
      assert.equal(reads, 0);
  });
}

test("retained return refuses a successor claim even with an earlier uncertain attempt", async (t) => {
  const f = await fixture(t);
  const transfers = createActiveDidTransferStore(f.db);
  let saved,
    sends = 0,
    reads = 0;
  await f.accounts.plcSigner.signManagedMove(
    f.getCurrent(),
    { repositoryKey: f.targetKey.did(), kemKey: undefined },
    f.hosts[1].url,
    async (op, _facts, cid) => {
      saved = {
        id: crypto.randomUUID(),
        did: f.row.did,
        returnIntent: {
          signingKey: f.targetKey.did(),
          targetPdsUrl: f.hosts[1].url,
        },
        plcOp: op,
        plcOpCid: cid,
      };
    },
  );
  f.accounts.plcClient.sendOperation = async () => {
    sends++;
    throw new Error("uncertain");
  };
  const getLastOp = f.accounts.plcClient.getLastOp.bind(f.accounts.plcClient);
  f.accounts.plcClient.getLastOp = async (...args) => {
    reads++;
    return getLastOp(...args);
  };
  const publish = () =>
    publishRetainedReturn({
      db: f.db,
      transfers,
      ownership: f.accounts.ownership,
      plcClient: f.accounts.plcClient,
      plcUrl: "https://plc.example",
      operation: saved,
    });
  await assert.rejects(
    f.accounts.ownership.run(
      f.row.did,
      { kind: "managed-migration", request: {} },
      async () => {
        saved.authorityOperationId =
          f.accounts.ownership.currentClaim.operationId;
        await transfers.claim({
          did: saved.did,
          operationId: saved.id,
          transferKind: "managed",
        });
        await f.db.set("migration:history", saved.id, saved);
        await f.db.set("migration:operations", `migrate:${saved.did}`, saved);
        await publish();
      },
    ),
    /uncertain/,
  );
  const attempts = await f.db.read("external_operation_attempts");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "dispatched");
  // Force a distinct admission to exercise the helper's guard independently of
  // the admission store's normal prevention of a successor while pending.
  await f.db.remove(
    "operation_admissions",
    eq(f.db.tables.operation_admissions.resource, f.row.did),
  );
  const readsBefore = reads;
  await f.accounts.ownership.run(
    f.row.did,
    { kind: "managed-migration", request: { successor: true } },
    async () => {
      assert.notEqual(
        f.accounts.ownership.currentClaim.operationId,
        saved.authorityOperationId,
      );
      await assert.rejects(publish(), { error: "OperationRecoveryRequired" });
    },
  );
  assert.equal(sends, 1);
  assert.equal(reads, readsBefore);
  assert.deepEqual(await f.db.read("external_operation_attempts"), attempts);
});

for (const method of ["signManagedMove", "signManagedRepair"])
  test(`${method} crash after signed journal commit resumes exact bytes without re-signing`, async (t) => {
    const f = await fixture(t);
    if (method === "signManagedRepair") {
      f.state.failures.set("target-create-after-plc", true);
      await assert.rejects(
        f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId: "pds2",
          token: "migration-proof",
        }),
        /after PLC commit/,
      );
      await f.recover();
    }
    const signer = f.accounts.plcSigner;
    const original = signer[method].bind(signer);
    let retained;
    let signs = 0;
    signer[method] = async (...args) => {
      const persist = args.pop();
      signs++;
      return original(...args, async (signed, facts, cid) => {
        await persist(signed, facts, cid);
        retained = structuredClone(signed);
        throw new Error("fault after signed journal commit before return");
      });
    };
    if (method === "signManagedMove")
      await assert.rejects(
        f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId: "pds2",
          token: "migration-proof",
        }),
        /fault after signed journal/,
      );
    else assert.equal((await f.migration.reconcile())[0].status, "pending");
    const journal = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.deepEqual(journal.plcOp, retained);
    assert.equal(journal.sourceSigningKey, f.sourceKey.did());
    assert.equal(journal.plcOpCid, String(await cidForCbor(retained)));
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds2/com.atproto.server.createAccount",
      ).length,
      method === "signManagedMove" ? 0 : 1,
    );
    await f.reopen();
    signer[method] = async () => {
      throw new Error("must not re-sign");
    };
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    assert.deepEqual(f.getCurrent(), retained);
    assert.equal(signs, 1);
    const publications = f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.createAccount",
    ).length;
    assert.equal(publications, method === "signManagedMove" ? 1 : 2);
    await f.migration.reconcile();
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds2/com.atproto.server.createAccount",
      ).length,
      publications,
    );
  });

test("same-entryway migration preserves DID, snapshots before cutover, imports data and retains inactive source", async (t) => {
  const f = await fixture(t);
  const result = await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(result.status, "complete");
  assert.equal(result.did, f.row.did);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.notEqual(f.state.target.commit, f.state.source.commit);
  assert.equal(await f.targetSignatureValid(), true);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  assert.equal(await f.db.get("revocation", f.row.did), 2);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.ok(await f.db.get("migration:snapshots", `${operation.id}/repo`));
  assert.equal(
    operation.snapshot.importRoot,
    operation.snapshot.status.repoCommit,
  );
  assert.deepEqual(operation.retainedSource, {
    activated: false,
    repoCommit: operation.snapshot.status.repoCommit,
  });
  assert.equal(operation.sourceSigningKey, f.sourceKey.did());
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.ok(!f.state.calls.some((call) => call.includes("deleteAccount")));
});

test("a managed move names the KEM key the destination reserved", async (t) => {
  const f = await fixture(t);
  const kemKey = (await P256Keypair.create()).did();
  f.state.kem = { pds2: { body: { kemKey } } };
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, kemKey);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  const calls = f.state.calls.filter((call) =>
    call.startsWith("pds2/com.atproto.server.reserve"),
  );
  assert.deepEqual(calls.slice(0, 2), [
    "pds2/com.atproto.server.reserveSigningKey",
    "pds2/com.atproto.server.reserveKemKey",
  ]);
});

test("a retained return names the KEM key the retained host reports, not the destination's", async (t) => {
  const f = await fixture(t);
  const destinationKem = (await P256Keypair.create()).did();
  const retainedKem = (await P256Keypair.create()).did();
  f.state.kem = { pds2: { body: { kemKey: destinationKem } } };
  f.state.credentialsKem = { pds1: retainedKem, pds2: destinationKem };
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, destinationKem);
  f.newProof("pds1");
  const result = await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds1",
    token: "migration-proof",
  });
  assert.equal(result.status, "complete");
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.equal(operation.returnIntent.kemKey, retainedKem);
  assert.equal(f.getCurrent().verificationMethods.atproto, f.sourceKey.did());
  assert.equal(f.getCurrent().verificationMethods.atproto_kem, retainedKem);
  assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
});

for (const [name, reply] of [
  ["HTTP 501", { status: 501, body: {} }],
  [
    "the 0.5.36 catch-all 400 (No service configured)",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: "No service configured for com.atproto.server.reserveKemKey",
      },
    },
  ],
  [
    "XRPC MethodNotImplemented",
    { status: 400, body: { error: "MethodNotImplemented" } },
  ],
  ["404 for an unknown method", { status: 404, body: {} }],
])
  test(`a managed move to a destination answering ${name} names no KEM key`, async (t) => {
    const f = await fixture(t);
    f.state.kem = { pds2: reply };
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    assert.equal(f.getCurrent().verificationMethods.atproto_kem, undefined);
    assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  });

// These rows pin the managed path's pass-through of a destination's completed
// error (its HTTP status and code), as on main; they do not map it to a new code.
for (const [name, reply, status, code] of [
  [
    "a 5xx",
    { status: 503, body: { error: "Unavailable" } },
    503,
    "Unavailable",
  ],
  [
    "an authorization refusal",
    { status: 401, body: { error: "AuthRequired" } },
    401,
    "AuthRequired",
  ],
  [
    "a refusal",
    { status: 400, body: { error: "InvalidRequest" } },
    400,
    "InvalidRequest",
  ],
  [
    "the No-service message for a different method",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message:
          "No service configured for com.atproto.server.reserveSigningKey",
      },
    },
    400,
    "InvalidRequest",
  ],
  [
    "a 400 InvalidRequest with another message",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: 'Input must have the property "did"',
      },
    },
    400,
    "InvalidRequest",
  ],
  ["a body with no key", { status: 200, body: {} }, 503, "SchemaConflict"],
  [
    "a null key",
    { status: 200, body: { kemKey: null } },
    503,
    "SchemaConflict",
  ],
  [
    "a malformed key",
    { status: 200, body: { kemKey: "not-a-key" } },
    503,
    "SchemaConflict",
  ],
  [
    // Matches the did:key shape but does not parse as a supported key.
    "an unparseable did:key",
    { status: 200, body: { kemKey: "did:key:z1" } },
    503,
    "SchemaConflict",
  ],
])
  test(`a managed move fails closed on ${name} from reserveKemKey and publishes nothing`, async (t) => {
    const f = await fixture(t);
    f.state.kem = { pds2: reply };
    const before = f.getCurrent();
    let signings = 0;
    const sign = f.accounts.plcSigner.signManagedMove.bind(
      f.accounts.plcSigner,
    );
    f.accounts.plcSigner.signManagedMove = (...args) => {
      signings++;
      return sign(...args);
    };
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      (error) => error.status === status && error.error === code,
    );
    assert.equal(f.getCurrent(), before);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.ok(!f.state.target.exists);
    // Nothing was signed, and no signed operation or PLC intent was journaled.
    assert.equal(signings, 0);
    for (const namespace of ["migration:operations", "migration:history"])
      for (const { value } of await f.db.list(namespace)) {
        assert.equal(value.plcOp, undefined, namespace);
        assert.equal(value.plcOpCid, undefined, namespace);
        assert.equal(value.requestedPlcOp, undefined, namespace);
      }
    // Only the pre-signing probe and reservations were ever dispatched.
    assert.deepEqual(
      (await f.db.read("external_operation_attempts"))
        .map((attempt) => attempt.method)
        .sort(),
      [
        "com.atproto.admin.getAccountInfo",
        "com.atproto.server.reserveKemKey",
        "com.atproto.server.reserveSigningKey",
      ],
    );
  });

for (const registryMode of [true])
  test(`managed retained return publishes and completes with both histories (registry=${registryMode})`, async (t) => {
    const f = await fixture(t, { registryMode, initialExtraRecord: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const custody = createCustodyInventoryStorage(f.db);
    const { readCustodyObservation } =
      await import("../../dist/src/plc/observations.js");
    await custody.recordObservation(
      await readCustodyObservation(f.accounts.plcClient, f.row.did),
    );
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      String(await cidForCbor(f.getCurrent())),
    );
    const formerHead = f.state.source.commit;
    const { cid, bytes } = await f.addTargetBlob();
    await f.addTargetRecord();
    await f.deleteTargetRecord();
    await f.changeTargetRecord();
    const bHead = f.state.target.commit;
    const returnStart = f.state.calls.length;
    f.newProof("pds1");
    const result = await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    });
    assert.equal(result.status, "complete");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    const history = (await f.db.list("migration:history")).map(
      ({ value }) => value,
    );
    assert.equal(history.length, 2);
    assert.ok(history.every((item) => item.phase === "complete"));
    assert.equal(operation.returnIntent.repoCommit, formerHead);
    assert.equal(operation.returnIntent.signingKey, f.sourceKey.did());
    assert.equal(operation.retainedPublicationCid, operation.plcOpCid);
    assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
    assert.equal(f.getCurrent().verificationMethods.atproto, f.sourceKey.did());
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      operation.plcOpCid,
    );
    assert.ok(
      (await custody.getHistory(f.row.did)).some(
        (event) =>
          event.cid === operation.plcOpCid && event.kind === "observed",
      ),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.ok(f.state.source.active && !f.state.target.active);
    assert.equal(f.state.target.commit, bHead);
    assert.notEqual(f.state.source.commit, bHead);
    assert.deepEqual(f.state.source.blobs.get(cid), bytes);
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === "pds1/com.atproto.sync.getBlob").length,
      0,
    );
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === "pds1/com.atproto.sync.listBlobs").length,
      0,
    );
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.uploadBlob",
      ).length,
      2,
    );
    const repo = await f.retainedRepo();
    assert.equal(
      String(
        (await repo.getRecord("app.bsky.feed.post", "blob-on-b")).attachment
          .ref,
      ),
      cid,
    );
    assert.equal(await verifyCommitSig(repo.commit, f.sourceKey.did()), true);
    assert.equal(
      (await repo.getRecord("app.bsky.feed.post", "snapshot-record")).text,
      "modified",
    );
    assert.equal(
      (await repo.getRecord("app.bsky.feed.post", "added-on-b")).text,
      "added on B",
    );
    assert.equal(
      await repo.getRecord("app.bsky.feed.post", "deleted-away"),
      null,
    );
    assert.deepEqual(await f.db.read("active_did_transfers"), []);
  });

for (const fault of [
  "audit-mismatch",
  "custody-after-write",
  "return-release",
]) {
  test(`return custody ${fault} leaves authority unchanged and retries`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const custody = createCustodyInventoryStorage(f.db);
    const { readCustodyObservation } =
      await import("../../dist/src/plc/observations.js");
    await custody.recordObservation(
      await readCustodyObservation(f.accounts.plcClient, f.row.did),
    );
    const before = await custody.getByDid(f.row.did);
    const history = await custody.getHistory(f.row.did);
    const audit = f.accounts.plcClient.getAuditableLog;
    if (fault === "audit-mismatch")
      f.accounts.plcClient.getAuditableLog = async () =>
        (await audit()).slice(0, -1);
    else f.state.failures.set(fault, true);
    f.newProof("pds1");
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.deepEqual(await custody.getByDid(f.row.did), before);
    const after = await custody.getHistory(f.row.did);
    assert.deepEqual(
      after.filter((event) => event.kind === "observed"),
      history.filter((event) => event.kind === "observed"),
    );
    assert.equal((await f.db.read("active_did_transfers")).length, 1);
    assert.notEqual(
      (await f.db.get("migration:operations", `migrate:${f.row.did}`)).phase,
      "complete",
    );
    f.accounts.plcClient.getAuditableLog = audit;
    f.state.failures.delete(fault);
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(
      (await custody.getByDid(f.row.did)).observation.headCid,
      operation.plcOpCid,
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    assert.deepEqual(await f.db.read("active_did_transfers"), []);
  });
}

for (const fault of ["same-count replacement", "foreign PLC"]) {
  test(`return activation requalifies ${fault} after checkpoint restart`, async (t) => {
    const f = await fixture(t, { registryMode: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    await f.addTargetBlob();
    f.newProof("pds1");
    f.state.failures.set("pause-before-return-activation", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    const saved = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(saved.retainedPublicationCid, saved.plcOpCid);
    assert.equal(saved.phase, "blobs-imported");
    await f.reopen();
    if (fault === "same-count replacement") await f.replaceRetainedRecord();
    if (fault === "foreign PLC")
      f.state.failures.set("foreign-plc-before-activation", true);
    const activations = () =>
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.admin.updateSubjectStatus",
      ).length;
    const before = activations();
    const result = (await f.migration.reconcile())[0];
    assert.notEqual(result.status, "complete");
    assert.equal(activations(), before);
    assert.equal(f.state.source.active, false);
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(
      (await f.db.read("external_operation_attempts")).filter(
        (attempt) =>
          attempt.step === "target-activate" &&
          attempt.operation_id === saved.authorityOperationId,
      ).length,
      0,
    );
  });
}

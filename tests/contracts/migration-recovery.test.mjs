import assert from "node:assert/strict";
import test from "node:test";
import * as plc from "@did-plc/lib";
import { Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { fixture } from "../support/migration-fixture.mjs";

test("return activation rejects a late incomplete aggregate status", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetBlob();
  const returnStart = f.state.calls.length;
  const statuses = [];
  f.state.failures.set("late-incomplete-statuses", statuses);
  f.newProof("pds1");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    (error) => error.error === "IncompleteImport",
  );
  assert.equal(statuses.length, 2);
  assert.ok(statuses[0].importedBlobs >= statuses[0].expectedBlobs);
  assert.ok(statuses[1].importedBlobs < statuses[1].expectedBlobs);
  assert.equal(statuses[0].repoCommit, statuses[1].repoCommit);
  assert.equal(f.state.source.active, false);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  for (const method of [
    "com.atproto.admin.updateSubjectStatus",
    "com.atproto.sync.getBlob",
    "com.atproto.sync.listBlobs",
  ])
    assert.equal(
      f.state.calls
        .slice(returnStart)
        .filter((call) => call === `pds1/${method}`).length,
      0,
    );
});

test("return observes lost activation response without replay", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetBlob();
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.admin.updateSubjectStatus", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const count = () =>
    f.state.calls.filter(
      (call) => call === "pds1/com.atproto.admin.updateSubjectStatus",
    ).length;
  const before = count();
  assert.equal(f.state.source.active, true);
  await f.reopen();
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(count(), before);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

for (const interruption of ["plc-response", "resign-response"])
  test(`retained return recovers ${interruption} without replaying the applied write`, async (t) => {
    const f = await fixture(t, { registryMode: true });
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    await f.addTargetBlob();
    await f.addTargetRecord();
    let sends = 0;
    const send = f.accounts.plcClient.sendOperation;
    f.accounts.plcClient.sendOperation = async (...args) => {
      sends++;
      await send(...args);
      if (interruption === "plc-response") throw new Error("lost PLC response");
    };
    if (interruption === "resign-response")
      f.state.failures.set("pds1/com.atproto.repo.applyWrites", true);
    f.newProof("pds1");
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
    assert.equal(String(await cidForCbor(f.getCurrent())), saved.plcOpCid);
    if (interruption === "resign-response") {
      assert.equal(saved.retainedPublicationCid, saved.plcOpCid);
      assert.notEqual(f.state.source.commit, saved.snapshot.importRoot);
    } else assert.equal(saved.retainedPublicationCid, undefined);
    await f.reopen();
    await f.recover();
    assert.equal((await f.migration.reconcile())[0].status, "complete");
    assert.equal(sends, 1);
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.applyWrites",
      ).length,
      1,
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });

test("retained blob response loss requires recovery and observes the exact attempt", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const { cid, bytes } = await f.addTargetBlob();
  f.state.target.references = new Set([cid, ...f.state.target.references]);
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.uploadBlob", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const uploads = () =>
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.uploadBlob")
      .length;
  assert.equal(uploads(), 1);
  assert.deepEqual(f.state.source.blobs.get(cid), bytes);
  await f.reopen();
  assert.notEqual(
    (await f.migration.reconcile())[0].error,
    "RetainedReturnPending",
  );
  assert.equal(uploads(), 1);
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(uploads(), 2);
  const attempts = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === `import-blob:${cid}`,
  );
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "acknowledged");
});

for (const fault of ["disqualified", "lease-lost"])
  test(`retained blob ${fault} during qualification prevents POST`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const { cid } = await f.addTargetBlob();
    f.newProof("pds1");
    f.state.failures.set("watch-qualification", true);
    if (fault === "disqualified") f.state.failures.set("disqualify-blob", true);
    else f.state.failures.set("expire-blob-lease", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal(
      f.state.calls.filter(
        (call) => call === "pds1/com.atproto.repo.uploadBlob",
      ).length,
      0,
    );
    if (fault === "disqualified")
      assert.equal(
        (await f.db.read("external_operation_attempts")).filter(
          (attempt) => attempt.step === `import-blob:${cid}`,
        ).length,
        0,
      );
  });

for (const action of ["observe", "retry-if-safe"])
  test(`stock missing blob after lost response permits only ${action} recovery`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const { cid } = await f.addTargetBlob();
    f.state.target.references = new Set([cid, ...f.state.target.references]);
    f.newProof("pds1");
    f.state.failures.set("drop-blob-upload", true);
    f.state.failures.set("pds1/com.atproto.repo.uploadBlob", true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
    );
    assert.equal(f.state.source.blobs.has(cid), false);
    f.state.failures.delete("drop-blob-upload");
    await f.recover(action);
    const result = (await f.migration.reconcile())[0];
    const uploads = f.state.calls.filter(
      (call) => call === "pds1/com.atproto.repo.uploadBlob",
    ).length;
    assert.equal(uploads, action === "observe" ? 1 : 3);
    if (action === "retry-if-safe") assert.equal(result.status, "complete");
    else assert.notEqual(result.status, "complete");
  });

test("retained import response loss observes the verified root before publication", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.addTargetRecord();
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const before = f.state.calls.filter(
    (call) => call === "pds1/com.atproto.repo.importRepo",
  ).length;
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  assert.equal(operation.phase, "complete");
  assert.equal(String(await cidForCbor(f.getCurrent())), operation.plcOpCid);
  assert.equal(
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.importRepo")
      .length,
    before,
  );
});

test("retained return rejects a changed retained head before import", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  await f.replaceRetainedRecord();
  f.newProof("pds1");
  const before = f.state.calls.length;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { error: "TargetAccountExists" },
  );
  assert.ok(
    !f.state.calls.slice(before).includes("pds1/com.atproto.repo.importRepo"),
  );
  assert.ok(!f.state.source.active && f.state.target.active);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const attempts = await f.db.read("external_operation_attempts");
  assert.ok(
    !attempts.some(
      (attempt) =>
        attempt.operation_id === operation.authorityOperationId &&
        attempt.step === "import-repository",
    ),
  );
});

test("retained return refuses import when drain wins after target probe", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  f.newProof("pds1");
  f.state.failures.set("drain-return-probe", true);
  const before = f.state.calls.length;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.ok(
    !f.state.calls.slice(before).includes("pds1/com.atproto.repo.importRepo"),
  );
});

test("retained import recovers the same dispatched attempt after reopen", async (t) => {
  const f = await fixture(t, { registryMode: true });
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  f.newProof("pds1");
  f.state.failures.set("pds1/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
  );
  const pending = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === "import-repository",
  );
  assert.equal(pending.length, 2);
  assert.equal(pending[1].state, "dispatched");
  await f.reopen();
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const after = (await f.db.read("external_operation_attempts")).filter(
    (attempt) => attempt.step === "import-repository",
  );
  assert.equal(after.length, 2);
  assert.equal(after[1].id, pending[1].id);
  assert.equal(after[1].state, "acknowledged");
  assert.equal(
    f.state.calls.filter((call) => call === "pds1/com.atproto.repo.importRepo")
      .length,
    1,
  );
});

test("unobserved source deactivation prevents snapshot and target creation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("source-freeze-noop", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "SourceChanged" },
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.ok(!f.state.calls.includes("pds1/com.atproto.sync.getRepo"));
  assert.ok(!f.state.calls.includes("pds2/com.atproto.server.createAccount"));
});

test("acknowledged empty write without target signature cannot complete placement", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("empty-write-noop", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "TargetNotReady" },
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal(await f.targetSignatureValid(), false);
  assert.equal((await f.db.read("active_did_transfers")).length, 1);
});

for (const fault of ["retained-source-active", "retained-source-changed"])
  test(`retained source observation ${fault} prevents placement completion`, async (t) => {
    const f = await fixture(t);
    f.state.failures.set(fault, true);
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      { error: "SourceChanged" },
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    const operation = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.equal(operation.phase, "target-ready");
    assert.equal(operation.retainedSource, undefined);
    assert.equal((await f.db.read("active_did_transfers")).length, 1);
  });

test("lost target-create response converges after database reopen without issuing a second PLC operation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /connection loss/,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal((await f.migration.status(f.actor)).phase, "operation-ready");
  const operation = f.getCurrent();
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.deepEqual(f.getCurrent(), operation);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

test("repository or blob import response loss is retryable with the original snapshot", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /connection loss/,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal((await f.migration.status(f.actor)).phase, "target-created");
  assert.equal(f.state.target.imported, true);
  f.state.failures.set("pds2/com.atproto.repo.uploadBlob", true);
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  // The acknowledged import is observed, then the distinct blob attempt loses
  // its response and independently requires verified recovery.
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.importRepo")
      .length,
    1,
    "Recovery observes the original import instead of sending the CAR twice",
  );
});

test("PLC-only partial creation is repaired by journaling an equivalent update before retrying target creation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /after PLC commit/,
  );
  assert.equal(f.state.target.exists, false);
  const published = f.getCurrent();
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(f.getCurrent().prev, (await cidForCbor(published)).toString());
  assert.deepEqual(f.getCurrent().rotationKeys, published.rotationKeys);
  assert.deepEqual(f.getCurrent().services, published.services);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

test("unknown or foreign DIDs, invalid target and missing email proof cannot start migration", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: "did:plc:foreign",
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "Forbidden" },
  );
  await assert.rejects(
    f.migration.importAccount(
      { did: "did:plc:unknown", kind: "legacy" },
      { did: "did:plc:unknown", pdsId: "pds2", token: "migration-proof" },
    ),
    { error: "AuthorityNotManaged" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds3",
      token: "migration-proof",
    }),
    { error: "InvalidPds" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "wrong",
    }),
    /InvalidToken/,
  );
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
  assert.equal(await f.migration.status(f.actor), null);
});

test("an existing destination account is refused before any target write or source effect", async (t) => {
  const f = await fixture(t);
  f.state.target.exists = true;
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "TargetAccountExists" },
  );
  assert.equal(f.getProofUsed(), true);
  // The registry path consumes the migration proof at admission, before the
  // durable destination probe; the refusal must still precede every target
  // write and source effect, and leave the journaled operation recoverable.
  assert.equal(f.state.source.active, true);
  const status = await f.migration.status(f.actor);
  assert.deepEqual(status, {
    id: status.id,
    did: f.row.did,
    phase: "authorized",
    lastError: "TargetAccountExists",
    sourcePdsId: "pds1",
    targetPdsId: "pds2",
    updatedAt: status.updatedAt,
  });
  assert.deepEqual(
    f.state.calls.filter((call) => call.startsWith("pds2/")),
    ["pds2/com.atproto.admin.getAccountInfo"],
  );
});

test("a lost PLC authority is rejected before source deactivation", async (t) => {
  const f = await fixture(t);
  const incorrect = await plc.createUpdateOp(
    f.getCurrent(),
    f.rotation,
    (op) => ({
      ...op,
      alsoKnownAs: ["at://attacker.example.com"],
    }),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
      plcOp: incorrect,
    }),
    { error: "InvalidPlcOperation" },
  );
  // Admission consumed the proof; the malformed operation must still have been
  // rejected before any source or target effect.
  assert.equal(f.getProofUsed(), true);
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
});

test("a foreign rotation authority is rejected before source deactivation", async (t) => {
  const f = await fixture(t);
  const foreign = await Secp256k1Keypair.create({ exportable: true });
  f.setCurrent(
    await plc.createUpdateOp(f.getCurrent(), f.rotation, (op) => ({
      ...op,
      rotationKeys: [foreign.did()],
    })),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "AuthorityNotManaged" },
  );
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.target.exists, false);
});

test("a matching supplied signed PLC update is accepted and persisted unchanged", async (t) => {
  const f = await fixture(t);
  const operation = await plc.createUpdateOp(
    f.getCurrent(),
    f.rotation,
    (op) => ({
      ...op,
      verificationMethods: {
        ...op.verificationMethods,
        atproto: f.targetKey.did(),
      },
      services: {
        ...op.services,
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          // The registry reserves the non-staged PLC endpoint as the bare origin.
          endpoint: new URL(f.hosts[1].url).origin,
        },
      },
    }),
  );
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
    plcOp: operation,
  });
  assert.deepEqual(f.getCurrent(), operation);
  assert.equal(
    operation.services.atproto_pds.endpoint,
    new URL(f.hosts[1].url).origin,
  );
  assert.notEqual(operation.prev, null);
});

test("external PLC edits after partial cutover block automatic local authority commit", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.importRepo", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  f.setCurrent(
    await plc.createUpdateOp(f.getCurrent(), f.rotation, (op) => ({
      ...op,
      alsoKnownAs: ["at://changed.example.com"],
    })),
  );
  assert.equal((await f.migration.reconcile())[0].error, "IdentityChanged");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].error, "IdentityChanged");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.ok(f.state.source.exists);
});

test("lost empty-write response is acknowledged only after complete snapshot and target signature verification", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.repo.applyWrites", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" }),
    { code: "OperationRecoveryRequired" },
  );
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.applyWrites")
      .length,
    1,
  );
  assert.equal(await f.targetSignatureValid(), true);
});

test("recovery refuses a snapshot when its saved predecessor key does not verify it", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("before-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const id = `migrate:${f.row.did}`;
  const journal = await f.db.get("migration:operations", id);
  assert.equal(journal.sourceSigningKey, f.sourceKey.did());
  await f.db.set("migration:operations", id, {
    ...journal,
    sourceSigningKey: f.targetKey.did(),
  });
  await f.db.set("migration:history", journal.id, {
    ...journal,
    sourceSigningKey: f.targetKey.did(),
  });
  await f.reopen();
  await f.recover("retry-if-safe");
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("verified empty-write replay records replay-safe history and signs the unchanged saved snapshot", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("before-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  await f.recover("retry-if-safe");
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const attempts = (await f.db.read("external_operation_attempts")).filter(
    (row) => row.step === "resign-imported-root",
  );
  assert.equal(attempts.length, 2);
  assert.ok(
    attempts.some((row) => JSON.parse(row.result)?.recovery === "replay-safe"),
  );
  assert.equal(await f.targetSignatureValid(), true);
  assert.notEqual(f.state.target.commit, f.state.source.commit);
});

test("swapCommit rejects same-count replacement between snapshot observation and empty write, and recovery cannot overwrite it", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("same-count-during-empty-write", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "InvalidSwap" },
  );
  const changedCommit = f.state.target.commit;
  await f.recover("retry-if-safe");
  const recovered = (await f.migration.reconcile())[0];
  assert.equal(recovered.status, "pending");
  assert.equal(recovered.error, "OperationRecoveryRequired");
  assert.equal(f.state.target.commit, changedCommit);
  assert.equal(
    f.state.calls.filter((call) => call === "pds2/com.atproto.repo.applyWrites")
      .length,
    1,
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("completed migration reconciles its acknowledged admission after interruption without another external effect", async (t) => {
  const f = await fixture(t, { interruptCompletion: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    /Interrupted after migration local completion/,
  );
  assert.equal(
    (await f.db.get("migration:operations", `migrate:${f.row.did}`)).phase,
    "complete",
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(await f.accounts.ownership.pendingExternal(f.row.did), null);
  const before = [...f.state.calls];
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  assert.deepEqual(f.state.calls, before);
  await f.accounts.ownership.accountStep(
    f.row.did,
    { kind: "next-local-operation", request: {} },
    () => f.db.set("test:completion", f.row.did, true),
  );
  assert.equal(await f.db.get("test:completion", f.row.did), true);
});

test("stale pending managed migration journal cannot create a new operation after its saved admission completes", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  const input = { did: f.row.did, pdsId: "pds2", token: "migration-proof" };
  await assert.rejects(
    f.migration.importAccount(f.actor, input),
    /connection loss/,
  );
  const captured = Promise.withResolvers(),
    release = Promise.withResolvers();
  let paused = false;
  const list = f.db.list.bind(f.db);
  f.db.list = async (ns, ...args) => {
    const rows = await list(ns, ...args);
    if (ns === "migration:operations" && !paused) {
      paused = true;
      captured.resolve();
      await release.promise;
    }
    return rows;
  };
  const scheduler = f.migration.reconcile();
  await captured.promise;
  await f.recover();
  await f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" });
  await f.accounts.ownership.accountStep(
    f.row.did,
    { kind: "newer-local-authority", request: {} },
    () => f.db.set("test:newer", f.row.did, true),
  );
  const operations = await f.db.read("authority_operations"),
    calls = [...f.state.calls],
    head = f.getCurrent();
  release.resolve();
  assert.deepEqual(await scheduler, []);
  assert.deepEqual(await f.db.read("authority_operations"), operations);
  assert.deepEqual(f.state.calls, calls);
  assert.deepEqual(f.getCurrent(), head);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

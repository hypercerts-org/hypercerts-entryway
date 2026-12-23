import assert from "node:assert/strict";
import test from "node:test";
import { query, verifiedUser } from "../support/database-fixture.mjs";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import {
  claimSnapshot,
  day,
  did,
  endpoint,
  fixture,
  hash,
  head,
  hosts,
  hotKey,
  ordinaryAccount,
  otherDid,
  persistedVersion,
  reservedKey,
  rotationKeys,
  signed,
  source,
  sourceKey,
  sourcePredecessor,
} from "../support/incoming-arrival-storage-fixture.mjs";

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
  "releaseUnpublishedHandoff",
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
            "releaseUnpublishedHandoff",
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
            case "releaseUnpublishedHandoff":
              return arrivals.releaseUnpublishedHandoff(owner, version, {
                ...handoff,
                target: "https://plc.example.test",
              });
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

// Opens one external attempt on the arrival's claim.
async function beginAttempt(f, { step, method, intentDigest }) {
  const store = createOperationOwnershipStore(f.db);
  const receipt = await store.beginExternal(f.claim, {
    step,
    target: endpoint,
    method,
    intentDigest,
  });
  const input = {
    operationId: "op-1",
    did,
    externalAttemptId: receipt.id,
    step,
  };
  return { store, receipt, input };
}

test("generic arrival attempts settle only exact acknowledged receipts without allocation uncertainty", async () => {
  const f = await fixture();
  try {
    let version = await f.allocate((await f.prepare()).version);
    const { store, receipt, input } = await beginAttempt(f, {
      step: "incoming-creation",
      method: "com.atproto.server.createAccount",
      intentDigest: hash("e"),
    });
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
  try {
    let version = await f.allocate((await f.prepare()).version);
    const { store, receipt, input } = await beginAttempt(f, {
      step: "incoming-activation",
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: hash("f"),
    });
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
  try {
    let version = await f.allocate((await f.prepare()).version);
    const { store, receipt, input } = await beginAttempt(f, {
      step: "incoming-pause",
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: hash("f"),
    });
    await store.acknowledgeExternal(f.claim, receipt, null);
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

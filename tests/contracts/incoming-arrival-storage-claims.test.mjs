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
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import {
  claimSnapshot,
  day,
  did,
  endpoint,
  fixture,
  head,
  hotKey,
  ordinaryAccount,
  otherDid,
  persistedVersion,
  reservedKey,
  rotationKeys,
  signed,
  sourceKey,
  sourcePlcHead,
} from "../support/incoming-arrival-storage-fixture.mjs";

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

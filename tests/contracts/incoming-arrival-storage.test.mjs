import { createArrivalStorageFixture } from "../support/arrival-storage-fixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  failureTrigger,
  hasFailure,
  query,
  removeFailureTrigger,
  verifiedUser,
} from "../support/database-fixture.mjs";
import { createArrivalStorage } from "../../dist/src/database/drizzle/migration-arrival.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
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
  preparationAuthority,
  reservedKey,
  signed,
  sourceKey,
} from "../support/incoming-arrival-storage-fixture.mjs";

const publicKey = (char) => "did:key:zQ3sh".concat(char.repeat(44));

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

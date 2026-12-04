import assert from "node:assert/strict";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { eq } from "drizzle-orm";
import {
  createOperationOwnership,
  requestDigest,
} from "../../dist/src/accounts/operation-ownership.js";
import { createAccountDepartureSettlement } from "../../dist/src/database/drizzle/account-departure.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { validateAuditObservation } from "../../dist/src/plc/observations.js";
import {
  openTestDatabase,
  verifiedUser,
} from "../support/database-fixture.mjs";
import {
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";

const source = {
  id: "source",
  did: "did:web:source.example.test",
  url: "https://source.example.test/",
  internalUrl: "https://source-internal.example.test/",
};
const directoryUrl = "https://plc.example.test";
const email = "account@example.test";
const userId = "settlement-fixture-user";
const at = "2026-01-02T03:04:05.000Z";
const unqualified = { kind: "unqualified" };
const invalidAdmission = { code: "OperationNoLongerEligible" };
const { origin: sourceOrigin } = new URL(source.url);
const { origin: adminOrigin } = new URL(source.internalUrl);
const facts = ({ sig: _signature, ...unsigned }) => unsigned;

async function fixture(t, status = "active") {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [source]);
  const placement = seeded.placement();
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store, heartbeatMs: 0 });
  const registryVerifier = snapshotPdsRegistryVerifier(seeded.verifier);
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ledger = createCustodyInventoryStorage(db);
  const [hot, recovery, oldRepo, newRotation, newRepo] = await Promise.all(
    Array.from({ length: 5 }, () => Secp256k1Keypair.create()),
  );
  const handle = "account.example.test";
  const { did, op: genesis } = await plc.createOp({
    signingKey: oldRepo.did(),
    rotationKeys: [recovery.did(), hot.did()],
    handle,
    pds: sourceOrigin,
    signer: hot,
  });
  const predecessor = await plc.updateHandleOp(
    genesis,
    hot,
    "updated.example.test",
  );
  const envelope = async (operation, nullified = false) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified,
    createdAt: at,
  });
  const anchor = await envelope(genesis);
  const prior = await envelope(predecessor);
  const move = await envelope(
    await plc.signOperation(
      {
        ...facts(predecessor),
        prev: prior.cid,
        rotationKeys: [newRotation.did()],
        verificationMethods: { atproto: newRepo.did() },
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: "https://outside.example.test",
          },
        },
      },
      hot,
    ),
  );

  // Seed the real registration and signing joins with no remote calls. The
  // PLC envelopes are actually signed; admin attempt acknowledgments and the
  // independent source status observation are local fixture data only.
  const registrationOperationId = await ownership.run(
    `email:${email}`,
    {
      kind: "create",
      request: { email },
      completeOnReturn: true,
    },
    async () => {
      const claim = ownership.currentClaim;
      const steps = ["reserve-signing-key", "create-account"];
      const intent = { did };
      const intentDigest = requestDigest(intent);
      const placed = await placement.reserve(
        claim,
        "registration",
        intentDigest,
        steps,
        source.id,
      );
      const first = await placement.beginFirstDispatch(claim, placed.id, {
        step: steps[0],
        target: placed.public_target,
        method: "com.atproto.server.reserveSigningKey",
        intent,
        intentDigest,
      });
      assert.equal(first.kind, "dispatched");
      await store.acknowledgeExternal(claim, first.attempt, null);
      const second = await store.beginExternal(claim, {
        step: steps[1],
        target: placed.public_target,
        method: "com.atproto.server.createAccount",
        intentDigest,
      });
      await store.acknowledgeExternal(claim, second, null);
      await db.transact(async () => {
        await ownership.bindResource(did);
        await storage.insertAccount({
          did,
          email,
          handle,
          pdsId: placed.host_id,
          pdsRevision: placed.revision,
          pdsUrl: placed.public_target,
          status,
          emailVerified: true,
          ...(status === "deactivated"
            ? { deleteAfter: "2027-01-01T00:00:00.000Z" }
            : {}),
        });
        await db.set("operations", `create:${did}`, {
          id: `create:${did}`,
          did,
          kind: "create",
          phase: "complete",
          at,
          authorityOperationId: claim.operationId,
        });
        await db.set("registration:host-references", did, {
          operationId: claim.operationId,
          did,
          hostId: placed.host_id,
          revision: placed.revision,
          publicTarget: placed.public_target,
          internalTarget: placed.target,
          signedGenesis: genesis,
        });
        await ledger.recordSigned({
          id: `${claim.operationId}:genesis`,
          did,
          cid: anchor.cid,
          operation: facts(genesis),
          kind: "signed",
          operationId: claim.operationId,
          provenance: "entryway-authorized",
          at,
        });
      });
      return claim.operationId;
    },
  );
  const { signingEventId, signingOperationId, preSignObservation } =
    await ownership.accountStep(
      did,
      {
        kind: "plc-sign",
        request: facts(move.operation),
      },
      async () => {
        const signingOperationId = ownership.currentClaim.operationId;
        const preSignObservation = await validateAuditObservation(
          did,
          [anchor, prior],
          signingOperationId,
          directoryUrl,
        );
        await ledger.recordObservation(preSignObservation);
        const signingEventId = `${signingOperationId}:release`;
        await ledger.recordSigned({
          id: signingEventId,
          did,
          cid: move.cid,
          operation: facts(move.operation),
          kind: "signed",
          operationId: signingOperationId,
          provenance: "entryway-authorized",
          at,
        });
        return { signingEventId, signingOperationId, preSignObservation };
      },
    );
  await db.transact(async () => {
    await verifiedUser(db, userId, email);
    await db.insert("account_bindings", { did, user_id: userId });
    await db.insert("backup_emails", {
      did,
      email: "backup@example.test",
      created_at: at,
    });
    await db.insert("email_claims", {
      did,
      email: "backup@example.test",
      purpose: "backup",
    });
    await db.insert("email_claims", {
      did,
      email: "pending@example.test",
      purpose: "pending",
    });
    await db.set("security:versions", did, 3);
    await db.set("oauth:grant-generations", did, "old-approval");
    await db.set("legacy:passwords", did, { revision: "old-password" });
  });

  // Synthetic independent observations; the verifier never calls PLC or PDS.
  const completeEvidence = async (expected, audit = [anchor, prior, move]) => {
    const beforeReadAtMs = await db.databaseTime();
    const observation = await validateAuditObservation(
      did,
      audit,
      expected.claim.operationId,
      directoryUrl,
    );
    const inactiveReadAtMs = await db.databaseTime();
    const afterReadAtMs = await db.databaseTime();
    return {
      did,
      hostingGeneration: expected.hostingGeneration,
      custody: {
        kind: "cooperative-plc-sign",
        registrationOperationId,
        placementAnchorCid: anchor.cid,
        signingEventId,
        signingOperationId,
        preSignObservationId: preSignObservation.id,
        predecessorCid: prior.cid,
        moveCid: move.cid,
        observation,
      },
      inactive: {
        method: "com.atproto.admin.getAccountInfo",
        did,
        hostId: source.id,
        effectiveRevision: 1,
        serviceDid: source.did,
        requestOrigin: adminOrigin,
        verifierPolicyGeneration: expected.source.verifierPolicyGeneration,
        verifierPolicyFingerprint: expected.source.verifierPolicyFingerprint,
        deactivatedAt: at,
      },
      bracket: {
        headBefore: observation.snapshot.headCid,
        headAfter: observation.snapshot.headCid,
        beforeReadAtMs,
        inactiveReadAtMs,
        afterReadAtMs,
      },
    };
  };
  const build = (verify) =>
    createAccountDepartureSettlement(
      { db, ownership, directoryUrl, placement, registryVerifier },
      verify,
    );
  const whereDid = eq(db.tables.accounts.did, did);
  const updateAccount = (values) => db.update("accounts", values, whereDid);
  const snapshot = async () => {
    const tables = [
      "accounts",
      "account_departures",
      "custody_observations",
      "custody_operations",
      "custody_history",
      "migration_custody_inventory",
      "account_bindings",
      "backup_emails",
      "email_claims",
      "handle_claims",
      "key_value_state",
    ];
    const snapshots = await Promise.all(
      tables.map(async (table) => [
        table,
        (await db.read(table)).sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right)),
        ),
      ]),
    );
    return Object.fromEntries(snapshots);
  };
  return {
    db,
    did,
    ledger,
    anchor,
    prior,
    move,
    preSignObservation,
    build,
    completeEvidence,
    updateAccount,
    snapshot,
  };
}

for (const first of ["publication", "inactivity"]) {
  test(`${first} first: one half cannot settle; both settle exactly once`, async (t) => {
    const f = await fixture(
      t,
      first === "publication" ? "active" : "deactivated",
    );
    const observations = new Set([first]);
    let verificationCalls = 0;
    const settlement = f.build(async (expected, admit) => {
      verificationCalls++;
      if (observations.size === 2)
        await admit(await f.completeEvidence(expected));
    });
    assert.deepEqual(Object.keys(settlement).sort(), [
      "observeAndSettle",
      "readDeparture",
    ]);
    const initial = await f.snapshot();
    assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
    assert.deepEqual(await f.snapshot(), initial);
    observations.add(first === "publication" ? "inactivity" : "publication");
    const applied = await settlement.observeAndSettle(f.did);
    assert.equal(applied.kind, "applied");
    const { record } = applied;
    assert.equal(record.move_cid, f.move.cid);
    assert.equal(record.hosting_generation, 1);
    assert.equal(record.proof_version, 4);
    assert.equal(
      (await f.ledger.getByDid(f.did)).observation.eventId,
      record.observation_id,
    );
    const committed = await f.snapshot();
    const [account] = committed.accounts;
    assert.equal(account.status, "departed");
    assert.equal(JSON.parse(account.data).status, "departed");
    assert.ok(!("deleteAfter" in JSON.parse(account.data)));
    assert.deepEqual(committed.account_bindings, []);
    assert.deepEqual(committed.backup_emails, []);
    assert.equal(await f.db.get("legacy:passwords", f.did), null);
    assert.deepEqual(committed.handle_claims, initial.handle_claims);
    assert.deepEqual(
      committed.email_claims,
      initial.email_claims.filter(({ purpose }) => purpose !== "pending"),
    );
    // Treat the previous reply as lost. No new claim, verifier or cutoff.
    const operations = (await f.db.read("authority_operations")).length;
    assert.deepEqual(await settlement.observeAndSettle(f.did), {
      kind: "already-settled",
      record,
    });
    assert.deepEqual(await settlement.readDeparture(f.did, 1), record);
    assert.deepEqual(await f.snapshot(), committed);
    assert.equal((await f.db.read("authority_operations")).length, operations);
    assert.equal(verificationCalls, 2);
  });
}

test("strict one-use callback declines wrong evidence and changes to captured local source", async (t) => {
  const f = await fixture(t);
  const cases = [
    ["only publication", (evidence) => delete evidence.inactive],
    ["only inactivity", (evidence) => delete evidence.custody],
    [
      "wrong DID",
      (evidence) => {
        evidence.inactive.did = source.did;
      },
    ],
    [
      "wrong origin",
      (evidence) => {
        evidence.inactive.requestOrigin = sourceOrigin;
      },
    ],
    [
      "wrong revision",
      (evidence) => {
        evidence.inactive.effectiveRevision++;
      },
    ],
    [
      "wrong policy",
      (evidence) => {
        evidence.inactive.verifierPolicyFingerprint = "wrong";
      },
    ],
    [
      "ambiguous status",
      (evidence) => {
        evidence.inactive.takenDown = true;
      },
    ],
    [
      "wrong signer receipt",
      (evidence) => {
        evidence.custody.signingEventId = `${evidence.custody.registrationOperationId}:genesis`;
      },
    ],
    [
      "mismatched bracket head",
      (evidence) => {
        evidence.bracket.headAfter = f.prior.cid;
      },
    ],
    [
      "stale bracket",
      (evidence, expected) => {
        evidence.bracket.beforeReadAtMs = expected.capturedAtMs - 1;
      },
    ],
  ];
  for (const [label, change] of cases) {
    const baseline = await f.snapshot();
    const settlement = f.build(async (expected, admit) => {
      const valid = await f.completeEvidence(expected);
      const invalid = structuredClone(valid);
      change(invalid, expected);
      await assert.rejects(admit(invalid), invalidAdmission, label);
      await assert.rejects(admit(valid), invalidAdmission, label);
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), baseline, label);
  }
  const unpublished = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected, [f.anchor, f.prior]));
  });
  assert.deepEqual(await unpublished.observeAndSettle(f.did), unqualified);
  const currentSourceChanged = f.build(async (expected, admit) => {
    const evidence = await f.completeEvidence(expected);
    const host = f.db.tables.pds_hosts;
    await f.db.update(
      "pds_hosts",
      { lifecycle_version: expected.source.lifecycleVersion + 1 },
      eq(host.id, source.id),
    );
    await admit(evidence);
  });
  const baseline = await f.snapshot();
  assert.deepEqual(
    await currentSourceChanged.observeAndSettle(f.did),
    unqualified,
  );
  assert.deepEqual(await f.snapshot(), baseline);
});

test("receipt failure after evidence and cutoff writes rolls back both stores", async (t) => {
  const f = await fixture(t, "deactivated");
  const before = await f.snapshot();
  let injected = false;
  const insert = f.db.insert;
  const fault = t.mock.method(f.db, "insert", async (...args) => {
    await insert(...args);
    if (args[0] !== "account_departures") return;
    assert.equal((await f.db.read("account_departures")).length, 1);
    assert.equal((await f.db.read("accounts"))[0].status, "departed");
    assert.equal(await f.db.get("security:versions", f.did), 4);
    assert.deepEqual(await f.db.read("account_bindings"), []);
    assert.equal(
      (await f.ledger.getByDid(f.did)).observation.eventId,
      args[1].observation_id,
    );
    injected = true;
    throw new Error("fixture failure after receipt insert");
  });
  const settlement = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  await assert.rejects(
    settlement.observeAndSettle(f.did),
    /fixture failure after receipt insert/,
  );
  assert.ok(injected);
  assert.deepEqual(await f.snapshot(), before);
  fault.mock.restore();
  assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
});

test("departed without a receipt and live with a same-generation receipt fail closed", async (t) => {
  const f = await fixture(t);
  let verified = 0;
  const settlement = f.build(async (expected, admit) => {
    verified++;
    await admit(await f.completeEvidence(expected));
  });
  const [live] = await f.db.read("accounts");
  for (const payloadStatus of ["active", "departed"]) {
    await f.updateAccount({
      status: "departed",
      data: JSON.stringify({ ...JSON.parse(live.data), status: payloadStatus }),
    });
    const before = await f.snapshot();
    await assert.rejects(settlement.observeAndSettle(f.did), {
      code: "IdentityConflict",
    });
    assert.deepEqual(await f.snapshot(), before);
  }
  assert.equal(verified, 0);
  assert.equal(await settlement.readDeparture(f.did, 1), null);
  await f.updateAccount({ status: live.status, data: live.data });
  const settled = await settlement.observeAndSettle(f.did);
  assert.equal(settled.kind, "applied");
  await f.updateAccount({ status: live.status, data: live.data });
  const before = await f.snapshot();
  await assert.rejects(settlement.observeAndSettle(f.did), {
    code: "IdentityConflict",
  });
  assert.deepEqual(await settlement.readDeparture(f.did, 1), settled.record);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(verified, 1);
});

test("old evidence and callback cannot touch replacement authority after same-host rollover", async (t) => {
  const f = await fixture(t);
  let evidence, expired, committedEvidence, committedAdmission;
  const [live] = await f.db.read("accounts");
  const noAdmission = f.build(async (expected, admit) => {
    evidence = await f.completeEvidence(expected);
    expired = admit;
  });
  assert.deepEqual(await noAdmission.observeAndSettle(f.did), unqualified);
  const staleEvidence = f.build(async (_expected, admit) => {
    await admit(evidence);
  });
  assert.deepEqual(await staleEvidence.observeAndSettle(f.did), unqualified);
  const fresh = f.build(async (expected, admit) => {
    committedEvidence = await f.completeEvidence(expected);
    committedAdmission = admit;
    await admit(committedEvidence);
  });
  const settled = await fresh.observeAndSettle(f.did);
  assert.equal(settled.kind, "applied");
  // Test storage only: no return admission or second-generation proof lane.
  await f.db.transact(async () => {
    await f.updateAccount({
      hosting_generation: 2,
      status: live.status,
      data: live.data,
    });
    await f.db.insert("account_bindings", { did: f.did, user_id: userId });
    await f.db.set("legacy:passwords", f.did, {
      revision: "replacement-password",
    });
  });
  const replacement = await f.snapshot();
  await assert.rejects(expired(evidence), invalidAdmission);
  await assert.rejects(committedAdmission(committedEvidence), invalidAdmission);
  assert.deepEqual(await staleEvidence.observeAndSettle(f.did), unqualified);
  assert.deepEqual(await fresh.readDeparture(f.did, 1), settled.record);
  assert.equal(await fresh.readDeparture(f.did, 2), null);
  assert.deepEqual(await f.snapshot(), replacement);
});

test("a verifier that returns with admission in flight cannot leave a settlement behind", async (t) => {
  const f = await fixture(t);
  const before = await f.snapshot();
  const settlement = f.build(async (expected, admit) => {
    const evidence = await f.completeEvidence(expected);
    void admit(evidence);
  });
  assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
  assert.deepEqual(await f.snapshot(), before);
});

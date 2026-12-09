import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { and, eq, sql } from "drizzle-orm";
import {
  createOperationOwnership,
  requestDigest,
} from "../../dist/src/accounts/operation-ownership.js";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountDepartureSettlement } from "../../dist/src/database/drizzle/account-departure.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import { validateAuditObservation } from "../../dist/src/plc/observations.js";
import {
  query,
  testDatabaseConfiguration,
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
const unrelated = {
  id: "unrelated",
  did: "did:web:unrelated.example.test",
  url: "https://unrelated.example.test/",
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

async function fixture(
  t,
  status = "active",
  {
    managedEdit,
    crossRoleAtMove,
    dropRecoveryBeforeMove = false,
    restoreRecoveryAtMove,
    kemAtMove,
    kemRole,
    managedKem = true,
    earlierKem,
    managedCustom = false,
    customMethodAtMove,
  } = {},
) {
  const configuration = await testDatabaseConfiguration();
  const db = await openDatabase(configuration);
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [source, unrelated]);
  const placement = seeded.placement();
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store, heartbeatMs: 0 });
  const registryVerifier = snapshotPdsRegistryVerifier(seeded.verifier);
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ledger = createCustodyInventoryStorage(db);
  const [
    hot,
    recovery,
    oldRepo,
    newRotation,
    newRepo,
    kem,
    otherKem,
    formerCustom,
  ] = await Promise.all(
    Array.from({ length: 8 }, () => Secp256k1Keypair.create()),
  );
  const handle = "account.example.test";
  const { did, op: genesis } = await plc.createOp({
    signingKey: oldRepo.did(),
    rotationKeys: [recovery.did(), hot.did()],
    handle,
    pds: sourceOrigin,
    signer: hot,
  });
  const envelope = async (operation, nullified = false) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified,
    createdAt: at,
  });
  const anchor = await envelope(genesis);
  const managedHistory = [anchor];
  if (managedEdit || earlierKem) {
    const intermediate = {
      ...facts(genesis),
      prev: anchor.cid,
      ...(managedEdit === "alias-removal" ? { alsoKnownAs: [] } : {}),
    };
    if (managedEdit === "repository")
      intermediate.verificationMethods = { atproto: newRepo.did() };
    if (managedEdit === "endpoint")
      intermediate.services = {
        atproto_pds: {
          ...intermediate.services.atproto_pds,
          endpoint: "https://different-source.example.test",
        },
      };
    if (earlierKem)
      intermediate.verificationMethods = {
        ...intermediate.verificationMethods,
        atproto_kem: kem.did(),
      };
    managedHistory.push(
      await envelope(await plc.signOperation(intermediate, hot)),
    );
  }
  const predecessor = await plc.signOperation(
    {
      ...facts(genesis),
      prev: managedHistory.at(-1).cid,
      ...(dropRecoveryBeforeMove ? { rotationKeys: [hot.did()] } : {}),
      alsoKnownAs: ["at://updated.example.test"],
      ...(managedKem || managedCustom
        ? {
            verificationMethods: {
              ...facts(genesis).verificationMethods,
              ...(managedKem ? { atproto_kem: kem.did() } : {}),
              ...(managedCustom ? { custom: formerCustom.did() } : {}),
            },
          }
        : {}),
    },
    hot,
  );
  const prior = await envelope(predecessor);
  managedHistory.push(prior);
  // A key the managed host held, which the move names in another role.
  let moveRepository = newRepo.did();
  if (crossRoleAtMove === "repository") moveRepository = hot.did();
  if (kemRole === "repository") moveRepository = kem.did();
  if (restoreRecoveryAtMove === "repository") moveRepository = recovery.did();
  const movedKem = {
    retained: kem.did(),
    replaced: otherKem.did(),
    "repository-key-as-kem": oldRepo.did(),
    "rotation-key-as-kem": hot.did(),
  }[kemAtMove];
  const movedCustom = {
    formerKem: kem.did(),
    hot: hot.did(),
    oldRepo: oldRepo.did(),
    formerCustom: formerCustom.did(),
    destination: otherKem.did(),
  }[customMethodAtMove];
  const move = await envelope(
    await plc.signOperation(
      {
        ...facts(predecessor),
        prev: prior.cid,
        rotationKeys: [
          crossRoleAtMove === "rotation" ? oldRepo.did() : newRotation.did(),
          ...(kemRole === "rotation" ? [kem.did()] : []),
          ...(restoreRecoveryAtMove === "rotation" ? [recovery.did()] : []),
        ],
        verificationMethods: {
          atproto: moveRepository,
          ...(movedKem ? { atproto_kem: movedKem } : {}),
          ...(movedCustom ? { custom: movedCustom } : {}),
        },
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
          at: new Date(at),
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
      // The signup observed the genesis it signed, as the product does.
      await ledger.recordObservation(
        await validateAuditObservation(
          did,
          [anchor],
          claim.operationId,
          directoryUrl,
        ),
      );
      return claim.operationId;
    },
  );
  // Each earlier update of the managed history that Entryway's issuance would
  // sign was signed for the holder too. An alias edit that leaves no handle is
  // not issuable, so it stays an entry the directory published alone.
  for (const [index, entry] of managedHistory.slice(1).entries()) {
    if (managedEdit === "alias-removal" && index === 0) continue;
    await ownership.accountStep(
      did,
      { kind: "plc-sign", request: facts(entry.operation) },
      async () => {
        const operationId = ownership.currentClaim.operationId;
        await ledger.recordObservation(
          await validateAuditObservation(
            did,
            managedHistory.slice(0, index + 1),
            operationId,
            directoryUrl,
          ),
        );
        await ledger.recordSigned({
          id: `${operationId}:release`,
          did,
          cid: entry.cid,
          operation: facts(entry.operation),
          kind: "signed",
          operationId,
          provenance: "entryway-authorized",
          at,
        });
      },
    );
  }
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
          managedHistory,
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
  const completeEvidence = async (
    expected,
    audit = [...managedHistory, move],
    clock = db,
  ) => {
    const beforeReadAtMs = await clock.databaseTime();
    const observation = await validateAuditObservation(
      did,
      audit,
      expected.claim.operationId,
      directoryUrl,
    );
    const inactiveReadAtMs = await clock.databaseTime();
    const afterReadAtMs = await clock.databaseTime();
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
  const build = (verify, connection = db, coordinator = ownership) =>
    createAccountDepartureSettlement(
      {
        db: connection,
        ownership: coordinator,
        directoryUrl,
        placement: seeded.placement(connection),
        registryVerifier,
      },
      verify,
    );
  const openPeer = async () => {
    assert.equal(configuration.backend, "postgresql");
    const peer = await openDatabase(configuration);
    t.after(() => peer.close());
    return peer;
  };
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
    seeded,
    ledger,
    managedHistory,
    anchor,
    prior,
    move,
    formerKem: kem.did(),
    destinationKem: otherKem.did(),
    formerHot: hot.did(),
    formerRepo: oldRepo.did(),
    formerCustom: formerCustom.did(),
    preSignObservation,
    registrationOperationId,
    signingOperationId,
    signingEventId,
    build,
    openPeer,
    store,
    envelope,
    suffix: {
      fleet: () => plc.updatePdsOp(move.operation, newRotation, sourceOrigin),
      retiredRepo: () =>
        plc.updateAtprotoKeyOp(move.operation, newRotation, oldRepo.did()),
      retiredRotation: () =>
        plc.updateRotationKeysOp(move.operation, newRotation, [
          newRotation.did(),
          hot.did(),
        ]),
      earlierRotation: () =>
        plc.updateRotationKeysOp(move.operation, newRotation, [
          newRotation.did(),
          recovery.did(),
        ]),
      earlierRotationAsRepo: () =>
        plc.updateAtprotoKeyOp(move.operation, newRotation, recovery.did()),
      retiredRepoAsRotation: () =>
        plc.updateRotationKeysOp(move.operation, newRotation, [oldRepo.did()]),
      retiredRotationAsRepo: () =>
        plc.updateAtprotoKeyOp(move.operation, newRotation, hot.did()),
      harmless: () =>
        plc.updateHandleOp(move.operation, newRotation, "outside.example.test"),
      formerKem: () =>
        plc.signOperation(
          {
            ...facts(move.operation),
            prev: move.cid,
            verificationMethods: {
              ...facts(move.operation).verificationMethods,
              atproto_kem: kem.did(),
            },
          },
          newRotation,
        ),
      customFormerKem: () =>
        plc.signOperation(
          {
            ...facts(move.operation),
            prev: move.cid,
            verificationMethods: {
              ...facts(move.operation).verificationMethods,
              custom: kem.did(),
            },
          },
          newRotation,
        ),
      customHot: () =>
        plc.signOperation(
          {
            ...facts(move.operation),
            prev: move.cid,
            verificationMethods: {
              ...facts(move.operation).verificationMethods,
              custom: hot.did(),
            },
          },
          newRotation,
        ),
      customOldRepo: () =>
        plc.signOperation(
          {
            ...facts(move.operation),
            prev: move.cid,
            verificationMethods: {
              ...facts(move.operation).verificationMethods,
              custom: oldRepo.did(),
            },
          },
          newRotation,
        ),
      tombstone: () => plc.tombstoneOp(move.cid, newRotation),
      replacementBranch: () =>
        plc.updateHandleOp(predecessor, recovery, "recovered.example.test"),
    },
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
    assert.deepEqual(
      Object.keys(settlement).sort((a, b) => Number(a > b) - Number(a < b)),
      ["observeAndSettle", "readDeparture"],
    );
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
      "invalid backend timestamp",
      (evidence) => {
        evidence.inactive.deactivatedAt = "2026-02-31T03:04:05Z";
      },
    ],
    [
      "unknown audit projection field",
      (evidence) => {
        evidence.custody.observation.verified = true;
      },
    ],
    [
      "wrong directory",
      (evidence) => {
        evidence.custody.observation.directory =
          "https://unrelated.example.test";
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

test("admission is reserved during input copying, even when the first input is malformed", async (t) => {
  const f = await fixture(t);
  const before = await f.snapshot();
  const transactions = t.mock.method(f.db, "transact");
  const settlement = f.build(async (expected, admit) => {
    const valid = await f.completeEvidence(expected);
    const transactionCount = transactions.mock.callCount();
    let nested;
    let nestedInputRead = false;
    const first = admit({
      get did() {
        nested = admit({
          get did() {
            nestedInputRead = true;
            return f.did;
          },
        });
        void nested.catch(() => undefined);
        return f.did;
      },
    });
    assert.ok(nested, "copy evaluated the first input's accessor");
    await assert.rejects(first, invalidAdmission);
    await assert.rejects(nested, invalidAdmission);
    assert.equal(nestedInputRead, false, "second input was never inspected");
    await assert.rejects(admit(valid), invalidAdmission);
    assert.equal(transactions.mock.callCount(), transactionCount);
  });
  assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
  assert.deepEqual(await f.snapshot(), before);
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
  await f.updateAccount({ status: "departed", data: live.data });
  const contradictory = await f.snapshot();
  await assert.rejects(settlement.observeAndSettle(f.did), {
    code: "IdentityConflict",
  });
  assert.deepEqual(await settlement.readDeparture(f.did, 1), settled.record);
  assert.deepEqual(await f.snapshot(), contradictory);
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
  const bypass = f.build(async () => {});
  const beforeBypass = await f.snapshot();
  // Extra JS arguments are not an admission channel, even with full evidence.
  assert.deepEqual(await bypass.observeAndSettle(f.did, evidence), unqualified);
  assert.deepEqual(await f.snapshot(), beforeBypass);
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

test("a still-open verifier cannot settle after a same-host generation change", async (t) => {
  const f = await fixture(t);
  const [live] = await f.db.read("accounts");
  let replacement;
  const settlement = f.build(async (expected, admit) => {
    assert.equal(expected.hostingGeneration, 1);
    const evidence = await f.completeEvidence(expected);
    // Test-only storage fault: replace the incarnation before admission without
    // ending the current lease. No actual generation-2 producer is in scope.
    await f.db.transact(async () => {
      await f.updateAccount({ hosting_generation: 2 });
      await f.db.set("legacy:passwords", f.did, {
        revision: "replacement-password",
      });
    });
    replacement = await f.snapshot();
    assert.equal(replacement.accounts[0].pds_id, live.pds_id);
    await f.store.assertActive(expected.claim);
    await assert.rejects(admit(evidence), invalidAdmission);
  });
  assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
  assert.deepEqual(await f.snapshot(), replacement);
  assert.equal(await settlement.readDeparture(f.did, 1), null);
  assert.equal(await settlement.readDeparture(f.did, 2), null);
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

test("refuses a changed binding, proof generation, or retained custody baseline", async (t) => {
  const f = await fixture(t);
  for (const [label, change] of [
    [
      "binding",
      () =>
        f.db.remove(
          "account_bindings",
          eq(f.db.tables.account_bindings.did, f.did),
        ),
    ],
    ["proof", () => f.db.set("security:versions", f.did, 8)],
    [
      "custody",
      (evidence) => f.ledger.recordObservation(evidence.custody.observation),
    ],
  ]) {
    let changed;
    const settlement = f.build(async (expected, admit) => {
      const evidence = await f.completeEvidence(expected);
      await change(evidence);
      changed = await f.snapshot();
      await assert.rejects(admit(evidence), invalidAdmission, label);
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), changed, label);
    assert.equal(await settlement.readDeparture(f.did, 1), null);
  }
});

test("requires exact native and cooperative signing provenance, not fixture or mismatched facts", async (t) => {
  const f = await fixture(t);
  const { db, did, signingEventId } = f;
  const { custody_history: history, custody_operations: operations } =
    db.tables;
  const whereEvent = eq(history.id, signingEventId);
  const whereMove = eq(operations.cid, f.move.cid);
  const genesis = await db.get("registration:host-references", did);
  for (const [label, corrupt, restore] of [
    [
      "wrong signing event kind",
      () => db.update("custody_history", { kind: "submitted" }, whereEvent),
      () => db.update("custody_history", { kind: "signed" }, whereEvent),
    ],
    [
      "fixture provenance",
      () => db.update("custody_history", { provenance: "fixture" }, whereEvent),
      () =>
        db.update(
          "custody_history",
          { provenance: "entryway-authorized" },
          whereEvent,
        ),
    ],
    [
      "wrong unsigned operation facts",
      () =>
        db.update(
          "custody_operations",
          { operation: canonicalJson(facts(f.prior.operation)) },
          whereMove,
        ),
      () =>
        db.update(
          "custody_operations",
          { operation: canonicalJson(facts(f.move.operation)) },
          whereMove,
        ),
    ],
    [
      "wrong signed native genesis",
      () =>
        db.set("registration:host-references", did, {
          ...genesis,
          signedGenesis: f.prior.operation,
        }),
      () => db.set("registration:host-references", did, genesis),
    ],
  ]) {
    await corrupt();
    const before = await f.snapshot();
    const settlement = f.build(async (expected, admit) => {
      await assert.rejects(
        admit(await f.completeEvidence(expected)),
        invalidAdmission,
        label,
      );
    });
    assert.deepEqual(
      await settlement.observeAndSettle(did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), before, label);
    await restore();
  }
  const control = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  assert.equal((await control.observeAndSettle(did)).kind, "applied");
});

test("malformed retained pre-sign JSON refuses admission without exposing its contents", async (t) => {
  const f = await fixture(t);
  const { db, did, preSignObservation } = f;
  assert.equal(
    await db.update(
      "custody_observations",
      { value: "malformed-private-fixture-marker" },
      eq(db.tables.custody_observations.id, preSignObservation.id),
    ),
    1,
  );
  const before = await f.snapshot();
  const settlement = f.build(async (expected, admit) => {
    await assert.rejects(admit(await f.completeEvidence(expected)), (error) => {
      assert.equal(error.code, invalidAdmission.code);
      assert.equal(error.message, "Departure evidence did not qualify");
      assert.equal(error.cause, undefined);
      return true;
    });
  });
  assert.deepEqual(await settlement.observeAndSettle(did), unqualified);
  assert.deepEqual(await f.snapshot(), before);
});

for (const managedEdit of ["alias-removal", "repository", "endpoint"]) {
  test(`managed history: ${managedEdit}`, async (t) => {
    const f = await fixture(t, "active", { managedEdit });
    const before = await f.snapshot();
    const settlement = f.build(async (expected, admit) => {
      const evidence = await f.completeEvidence(expected);
      if (managedEdit === "alias-removal") {
        assert.deepEqual(
          evidence.custody.observation.entries[1].operation.alsoKnownAs,
          [],
        );
        await admit(evidence);
      } else {
        await assert.rejects(admit(evidence), invalidAdmission);
      }
    });
    const result = await settlement.observeAndSettle(f.did);
    if (managedEdit === "alias-removal") {
      assert.equal(result.kind, "applied");
      assert.equal(result.record.move_cid, f.move.cid);
    } else {
      assert.deepEqual(result, unqualified);
      assert.deepEqual(await f.snapshot(), before);
    }
  });
}

for (const crossRoleAtMove of ["rotation", "repository"]) {
  test(`signed move cannot retain predecessor authority in its ${crossRoleAtMove} role`, async (t) => {
    const f = await fixture(t, "active", { crossRoleAtMove });
    const before = await f.snapshot();
    const settlement = f.build(async (expected, admit) => {
      await assert.rejects(
        admit(await f.completeEvidence(expected)),
        invalidAdmission,
      );
    });
    assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
    assert.deepEqual(await f.snapshot(), before);
  });
}

/** Settle `options` through a verifier that keeps the keys named by the last
 * three entries of the lineage: the entry before the predecessor, the
 * predecessor and the move. Each is read as its verification methods, with its
 * rotation keys beside them. */
async function kemSettlement(t, options) {
  const f = await fixture(t, "active", options);
  const before = await f.snapshot();
  const read = {};
  const settlement = f.build(async (expected, admit) => {
    const evidence = await f.completeEvidence(expected);
    const keys = (entry) => ({
      ...entry.operation.verificationMethods,
      rotationKeys: entry.operation.rotationKeys,
    });
    const [earlier, former, move] = evidence.custody.observation.entries
      .slice(-3)
      .map(keys);
    Object.assign(read, { earlier, former, move });
    await admit(evidence);
  });
  return { f, before, read, result: await settlement.observeAndSettle(f.did) };
}

test("a departure settles when the move names the destination's KEM key or none", async (t) => {
  for (const kemAtMove of ["replaced", "removed"]) {
    const { f, read, result } = await kemSettlement(t, { kemAtMove });
    assert.equal(read.former.atproto_kem, f.formerKem);
    assert.equal(
      read.move.atproto_kem,
      kemAtMove === "replaced" ? f.destinationKem : undefined,
    );
    assert.equal(result.kind, "applied");
  }
});

test("a departure settles when the move names a KEM key and the account had none", async (t) => {
  const { f, read, result } = await kemSettlement(t, {
    kemAtMove: "replaced",
    managedKem: false,
  });
  assert.equal(read.former.atproto_kem, undefined);
  assert.equal(read.move.atproto_kem, f.destinationKem);
  assert.equal(result.kind, "applied");
});

test("no key the account held on the managed host outlives the move, in any role", async (t) => {
  const refused = (label, options, named) =>
    t.test(label, async (sub) => {
      const { f, before, read, result } = await kemSettlement(sub, options);
      await named(f, read);
      assert.deepEqual(result, unqualified, label);
      assert.deepEqual(await f.snapshot(), before, label);
    });
  await refused(
    "the move keeps the KEM key",
    { kemAtMove: "retained" },
    (f, { move }) => assert.equal(move.atproto_kem, f.formerKem),
  );
  // The entry before the predecessor named the key and the predecessor
  // dropped it: the move cannot name it again.
  await refused(
    "an earlier update named the KEM key",
    { earlierKem: true, managedKem: false, kemAtMove: "retained" },
    (f, { earlier, former, move }) => {
      assert.equal(earlier.atproto_kem, f.formerKem);
      assert.equal(former.atproto_kem, undefined);
      assert.equal(move.atproto_kem, f.formerKem);
    },
  );
  await refused(
    "the KEM key is the move's repository key",
    { kemAtMove: "removed", kemRole: "repository" },
    (f, { move }) => assert.equal(move.atproto, f.formerKem),
  );
  await refused(
    "the KEM key is among the move's rotation keys",
    { kemAtMove: "removed", kemRole: "rotation" },
    (f, { move }) => assert.ok(move.rotationKeys.includes(f.formerKem)),
  );
  await refused(
    "the repository key is the move's KEM key",
    { kemAtMove: "repository-key-as-kem" },
    (f, { former, move }) => {
      assert.equal(move.atproto_kem, former.atproto);
      assert.notEqual(move.atproto_kem, move.atproto);
    },
  );
  await refused(
    "a rotation key is the move's KEM key",
    { kemAtMove: "rotation-key-as-kem" },
    (f, { former, move }) => {
      assert.ok(former.rotationKeys.includes(move.atproto_kem));
      assert.ok(!move.rotationKeys.includes(move.atproto_kem));
    },
  );
  for (const [customMethodAtMove, expectedKey] of [
    ["formerKem", (f) => f.formerKem],
    ["hot", (f) => f.formerHot],
    ["oldRepo", (f) => f.formerRepo],
  ]) {
    await refused(
      `retired ${customMethodAtMove} placed under custom verification method at move`,
      { kemAtMove: "removed", customMethodAtMove },
      (f, { move }) => assert.equal(move.custom, expectedKey(f)),
    );
  }
  await refused(
    "retired pre-move custom verification method key retained at move",
    {
      kemAtMove: "removed",
      managedCustom: true,
      customMethodAtMove: "formerCustom",
    },
    (f, { former, move }) => {
      assert.equal(former.custom, f.formerCustom);
      assert.equal(move.custom, f.formerCustom);
    },
  );
  await t.test(
    "brand-new destination key under custom verification method settles",
    async (sub) => {
      const { f, read, result } = await kemSettlement(sub, {
        kemAtMove: "removed",
        customMethodAtMove: "destination",
      });
      assert.equal(read.move.custom, f.destinationKem);
      assert.equal(result.kind, "applied");
    },
  );
});

test("a signed suffix may extend but cannot replace the move or restore old authority", async (t) => {
  const f = await fixture(t);
  const before = await f.snapshot();
  for (const [label, buildSuffix] of Object.entries(f.suffix)) {
    if (label === "harmless") continue;
    const branch = label === "replacementBranch";
    const audit = [
      f.anchor,
      f.prior,
      branch ? { ...f.move, nullified: true } : f.move,
      await f.envelope(await buildSuffix()),
    ];
    const settlement = f.build(async (expected, admit) => {
      await assert.rejects(
        admit(await f.completeEvidence(expected, audit)),
        invalidAdmission,
        label,
      );
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), before, label);
  }
  const head = await f.envelope(await f.suffix.harmless());
  const control = f.build(async (expected, admit) => {
    await admit(
      await f.completeEvidence(expected, [f.anchor, f.prior, f.move, head]),
    );
  });
  const result = await control.observeAndSettle(f.did);
  assert.equal(result.kind, "applied");
  assert.equal(result.record.move_cid, f.move.cid);
  assert.equal(result.record.head_after_cid, head.cid);
});

test(
  "renewal does not extend the captured evidence deadline",
  { timeout: 15_000 },
  async (t) => {
    const f = await fixture(t);
    const ownership = createOperationOwnership({
      store: f.store,
      heartbeatMs: 0,
      leaseMs: 1_000,
    });
    const before = await f.snapshot();
    const settlement = f.build(
      async (expected, admit) => {
        const expires = await f.store.renew(expected.claim, 120_000);
        assert.ok(expires > expected.notAfterMs);
        const evidence = await f.completeEvidence(expected);
        assert.ok(evidence.bracket.afterReadAtMs < expected.notAfterMs);
        // Bounded poll on the database clock until it passes the captured deadline.
        const pollUntil = Date.now() + 5_000;
        while ((await f.db.databaseTime()) < expected.notAfterMs) {
          assert.ok(
            Date.now() < pollUntil,
            "database clock did not pass captured deadline",
          );
          await delay(25, undefined, { signal: t.signal });
        }
        assert.ok((await f.db.databaseTime()) >= expected.notAfterMs);
        await f.store.assertActive(expected.claim);
        await assert.rejects(admit(evidence), invalidAdmission);
      },
      f.db,
      ownership,
    );
    assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
    assert.deepEqual(await f.snapshot(), before);
  },
);

test("dropped pre-move rotation key cannot be restored at move or in a suffix", async (t) => {
  for (const role of ["rotation", "repository"]) {
    const f = await fixture(t, "active", {
      dropRecoveryBeforeMove: true,
      restoreRecoveryAtMove: role,
    });
    const before = await f.snapshot();
    const settlement = f.build(async (expected, admit) => {
      await assert.rejects(
        admit(await f.completeEvidence(expected)),
        invalidAdmission,
        role,
      );
    });
    assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
    assert.deepEqual(await f.snapshot(), before);
  }
  const f = await fixture(t, "active", { dropRecoveryBeforeMove: true });
  const before = await f.snapshot();
  for (const [label, buildSuffix] of [
    ["earlierRotation", f.suffix.earlierRotation],
    ["earlierRotationAsRepo", f.suffix.earlierRotationAsRepo],
  ]) {
    const audit = [
      f.anchor,
      f.prior,
      f.move,
      await f.envelope(await buildSuffix()),
    ];
    const settlement = f.build(async (expected, admit) => {
      await assert.rejects(
        admit(await f.completeEvidence(expected, audit)),
        invalidAdmission,
        label,
      );
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), before, label);
  }
  const control = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  assert.equal((await control.observeAndSettle(f.did)).kind, "applied");
});

test("broken prev chain in observation or pre-sign returns unqualified instead of throwing", async (t) => {
  const f = await fixture(t);
  const before = await f.snapshot();
  const unknownPrev =
    "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const cancelledBranch = await f.envelope(
    await f.suffix.replacementBranch(),
    true,
  );
  const cases = [
    [
      "surviving entry with wrong prev",
      undefined,
      (evidence) => {
        evidence.custody.observation.entries[2].operation.prev = f.anchor.cid;
      },
    ],
    [
      "nullified entry with unknown prev",
      [f.anchor, f.prior, cancelledBranch, f.move],
      (evidence) => {
        const nullified = evidence.custody.observation.entries.find(
          (entry) => entry.nullified,
        );
        nullified.operation.prev = unknownPrev;
      },
    ],
  ];
  for (const [label, audit, mutate] of cases) {
    const settlement = f.build(async (expected, admit) => {
      const evidence = await f.completeEvidence(expected, audit);
      mutate(evidence);
      await assert.rejects(admit(evidence), invalidAdmission, label);
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    assert.deepEqual(await f.snapshot(), before, label);
  }
  const brokenPreSign = structuredClone(f.preSignObservation);
  brokenPreSign.entries[1].operation.prev = unknownPrev;
  await f.db.update(
    "custody_observations",
    { value: canonicalJson(brokenPreSign) },
    eq(f.db.tables.custody_observations.id, f.preSignObservation.id),
  );
  const preSignBefore = await f.snapshot();
  const settlement = f.build(async (expected, admit) => {
    await assert.rejects(
      admit(await f.completeEvidence(expected)),
      invalidAdmission,
    );
  });
  assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
  assert.deepEqual(await f.snapshot(), preSignBefore);
});

test("post-commit verifier throw still returns applied without failing the operation", async (t) => {
  for (const [label, postCommit] of [
    [
      "generic error",
      () => {
        throw new Error("post-commit verifier cleanup failed");
      },
    ],
    [
      "UnqualifiedDeparture via duplicate admit",
      async (admit, evidence) => {
        await admit(evidence);
      },
    ],
  ]) {
    const f = await fixture(t);
    let committed;
    const settlement = f.build(async (expected, admit) => {
      const evidence = await f.completeEvidence(expected);
      committed = await admit(evidence);
      await postCommit(admit, evidence);
    });
    const result = await settlement.observeAndSettle(f.did);
    assert.deepEqual(result, { kind: "applied", record: committed }, label);
    const [op] = await f.db.read("authority_operations", {
      where: eq(
        f.db.tables.authority_operations.id,
        committed.settlement_operation_id,
      ),
    });
    assert.equal(op.state, "complete", label);
    assert.equal(op.last_error_code, null, label);
  }
});

test("refuses invalid, missing, deleted, or provisioning DIDs, non-integer generations, and inherited claims even when settled", async (t) => {
  const f = await fixture(t);
  const ownership = createOperationOwnership({
    store: f.store,
    heartbeatMs: 0,
  });
  let verified = 0;
  const settlement = f.build(
    async (expected, admit) => {
      verified++;
      await admit(await f.completeEvidence(expected));
    },
    f.db,
    ownership,
  );
  const [live] = await f.db.read("accounts");
  for (const badDid of [
    "",
    "not-a-did",
    "did:web:example.test",
    null,
    123,
    { toString: () => f.did },
    `did:plc:${"a".repeat(24)}`,
  ])
    assert.deepEqual(await settlement.observeAndSettle(badDid), unqualified);
  for (const badGeneration of [
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "1",
  ])
    assert.equal(await settlement.readDeparture(f.did, badGeneration), null);
  for (const ineligibleStatus of ["deleted", "provisioning"]) {
    await f.updateAccount({
      status: ineligibleStatus,
      data: JSON.stringify({
        ...JSON.parse(live.data),
        status: ineligibleStatus,
      }),
    });
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      ineligibleStatus,
    );
  }
  assert.equal(verified, 0);
  await f.updateAccount({ status: live.status, data: live.data });
  const applied = await settlement.observeAndSettle(f.did);
  assert.equal(applied.kind, "applied");
  assert.deepEqual(await settlement.readDeparture(f.did, 1), applied.record);
  assert.equal(await settlement.readDeparture(f.did, 1.5), null);
  await ownership.run(
    f.did,
    { kind: "status", request: { status: "deactivated" } },
    async () => {
      await assert.rejects(settlement.observeAndSettle(f.did), {
        code: "OperationScopeMismatch",
      });
    },
  );
});

test("cannot inherit or take over pending status work, or settle during a DID transfer", async (t) => {
  const f = await fixture(t);
  const ownership = createOperationOwnership({
    store: f.store,
    heartbeatMs: 0,
  });
  const settlement = f.build(
    () => assert.fail("conflicting work reached the verifier"),
    f.db,
    ownership,
  );
  const independent = f.build(() =>
    assert.fail("pending status reached the verifier"),
  );
  const before = await f.snapshot();
  const transferCases = [
    [
      "active_did_transfers",
      () =>
        f.db.insert("active_did_transfers", {
          did: f.did,
          operation_id: "fixture-transfer",
          transfer_kind: "managed",
        }),
      () =>
        f.db.remove(
          "active_did_transfers",
          eq(f.db.tables.active_did_transfers.did, f.did),
        ),
    ],
    [
      "arrivals",
      () =>
        f.db.insert("arrivals", {
          operation_id: "fixture-arrival",
          did: f.did,
          did_root: f.did,
          claim_operation_id: "fixture-arrival-claim",
          active: 1,
          user_id: userId,
          email,
          handle: "account.example.test",
          pds_id: source.id,
          endpoint: sourceOrigin,
          source_plc_head: f.prior.cid,
          source_predecessor: "{}",
          source_facts: "{}",
          approved_rotation_keys: "[]",
          version: 1,
          generation: 1,
          created_at: 1,
          updated_at: 1,
        }),
      () =>
        f.db.remove(
          "arrivals",
          eq(f.db.tables.arrivals.operation_id, "fixture-arrival"),
        ),
    ],
    [
      "migration_reservations",
      () =>
        f.db.insert("migration_reservations", {
          workflow_id: "fixture-reservation",
          did: f.did,
          handle: "account.example.test",
          email,
          user_id: userId,
          session_id: "fixture-session",
          target_pds_id: source.id,
          target_pds_url: source.url,
          target_pds_revision: 1,
          state: "reserved",
          created_at: at,
        }),
      () =>
        f.db.remove(
          "migration_reservations",
          eq(
            f.db.tables.migration_reservations.workflow_id,
            "fixture-reservation",
          ),
        ),
    ],
    [
      "migration_workflow",
      () =>
        f.db.insert("migration_workflow", {
          id: "fixture-workflow",
          did: f.did,
          active_did: f.did,
          authority_operation_id: f.signingOperationId,
          version: 1,
          value: "{}",
        }),
      () =>
        f.db.remove(
          "migration_workflow",
          eq(f.db.tables.migration_workflow.id, "fixture-workflow"),
        ),
    ],
  ];
  for (const [label, insertBlock, removeBlock] of transferCases) {
    await insertBlock();
    assert.deepEqual(
      await settlement.observeAndSettle(f.did),
      unqualified,
      label,
    );
    await removeBlock();
  }
  await ownership.run(
    f.did,
    { kind: "status", request: { status: "deactivated" } },
    async () => {
      const claim = ownership.currentClaim;
      const attempt = await f.store.beginExternal(claim, {
        step: "deactivate-account",
        method: "com.atproto.server.deactivateAccount",
        target: sourceOrigin,
        intentDigest: claim.requestDigest,
      });
      await f.store.acknowledgeExternal(claim, attempt, null);
      await assert.rejects(settlement.observeAndSettle(f.did), {
        code: "OperationScopeMismatch",
      });
    },
  );
  const admissions = await f.db.read("operation_admissions");
  assert.equal(admissions.length, 1);
  assert.equal(admissions[0].resource, f.did);
  await assert.rejects(independent.observeAndSettle(f.did), {
    code: "OperationPending",
  });
  assert.deepEqual(await f.db.read("operation_admissions"), admissions);
  assert.deepEqual(await f.snapshot(), before);
});

test(
  "PostgreSQL peers fence an expired verifier and recheck a raced receipt after acquisition",
  {
    skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
    timeout: 20_000,
  },
  async (t) => {
    const f = await fixture(t);
    const peer = await f.openPeer();
    const peerStore = createOperationOwnershipStore(peer);
    const makeOwner = (store, workerId) =>
      createOperationOwnership({ store, workerId, heartbeatMs: 0 });
    const backend = (db) =>
      query(db, "SELECT pg_backend_pid() AS pid", [], "get");
    assert.notEqual((await backend(f.db)).pid, (await backend(peer)).pid);
    const before = await f.snapshot();
    const oldReady = Promise.withResolvers();
    const oldResume = Promise.withResolvers();
    const currentReady = Promise.withResolvers();
    const currentResume = Promise.withResolvers();
    const rereadReady = Promise.withResolvers();
    const rereadResume = Promise.withResolvers();
    const paused = (ready, run) =>
      Promise.race([
        ready.promise,
        run.then(() =>
          assert.fail("worker exited before reaching its barrier"),
        ),
      ]);
    let staleError;
    const old = f.build(
      async (expected, admit) => {
        const evidence = await f.completeEvidence(expected);
        oldReady.resolve(expected.claim);
        await oldResume.promise;
        try {
          await admit(evidence);
        } catch (error) {
          staleError = error.code;
          throw error;
        }
      },
      f.db,
      makeOwner(f.store, "old-settlement-worker"),
    );
    let currentCalls = 0;
    const current = f.build(
      async (expected, admit) => {
        currentCalls++;
        currentReady.resolve(expected.claim);
        await currentResume.promise;
        await admit(await f.completeEvidence(expected, undefined, peer));
      },
      peer,
      makeOwner(peerStore, "current-settlement-worker"),
    );
    // Pause only the caller's scheduling between the real preflight and the real
    // SQL acquisition. Neither admission, fencing nor the receipt read is mocked.
    const rereader = f.build(
      () => assert.fail("raced receipt reran the verifier"),
      f.db,
      makeOwner(
        {
          ...f.store,
          async acquire(request) {
            rereadReady.resolve();
            await rereadResume.promise;
            return f.store.acquire(request);
          },
        },
        "receipt-rereader",
      ),
    );
    const runs = [];
    const start = (settlement) => {
      const run = settlement.observeAndSettle(f.did);
      runs.push(run);
      void run.catch(() => undefined);
      return run;
    };
    try {
      const oldRun = start(old);
      const expired = await paused(oldReady, oldRun);
      await assert.rejects(current.observeAndSettle(f.did), {
        code: "OperationPending",
      });
      assert.equal(currentCalls, 0);
      const changed = await peer.update(
        "authority_operations",
        { lease_expires_at: 0 },
        eq(peer.tables.authority_operations.id, expired.operationId),
      );
      assert.equal(changed, 1);
      await assert.rejects(peerStore.assertActive(expired), {
        code: "OperationLeaseLost",
      });
      const receiptRun = start(rereader);
      await paused(rereadReady, receiptRun);
      const currentRun = start(current);
      const live = await paused(currentReady, currentRun);
      assert.notEqual(live.operationId, expired.operationId);
      assert.notEqual(live.attemptId, expired.attemptId);
      assert.equal(live.attempt, 1);
      assert.equal(live.resumed, false);
      oldResume.resolve();
      await assert.rejects(oldRun, { code: "OperationLeaseLost" });
      assert.equal(staleError, "OperationLeaseLost");
      await peerStore.assertActive(live);
      assert.deepEqual(await f.snapshot(), before);
      currentResume.resolve();
      const applied = await currentRun;
      assert.equal(applied.kind, "applied");
      assert.equal(applied.record.settlement_operation_id, live.operationId);
      assert.equal(applied.record.settlement_attempt_id, live.attemptId);
      assert.equal(applied.record.settlement_fence, live.fence);
      const committed = await f.snapshot();
      rereadResume.resolve();
      assert.deepEqual(await receiptRun, {
        kind: "already-settled",
        record: applied.record,
      });
      assert.deepEqual(await f.snapshot(), committed);
      assert.deepEqual(committed.account_departures, [applied.record]);
      assert.equal(
        committed.custody_observations.length,
        before.custody_observations.length + 1,
      );
      assert.equal(await peer.get("security:versions", f.did), 4);
      assert.equal(currentCalls, 1);
    } finally {
      oldResume.resolve();
      currentResume.resolve();
      rereadResume.resolve();
      await Promise.allSettled(runs);
    }
  },
);

/** The reference proof of one host, as association and retirement run it. */
const referenceProof = (f, hostId, refusing) =>
  f.db.transact(() => assertNoPdsHostReferences(f.db, hostId, refusing));

test("the signature and the settlement are evidence the reference proof reads", async (t) => {
  const f = await fixture(t);
  const refused = { message: /^PdsEnrollmentReferencesExist$/ };
  // The signed move alone names no host: the account is still placed on its own.
  await referenceProof(f, unrelated.id);
  await assert.rejects(referenceProof(f, source.id), refused);
  const settlement = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
  // The receipt and the departed row name the source host as a retention
  // reference: refused as every other retained copy, until a release covers it.
  await referenceProof(f, unrelated.id);
  await assert.rejects(referenceProof(f, source.id), refused);
  await referenceProof(f, source.id, new Set(["placement"]));
});

test("reference proof accepts settled departures with successor ops, nullified branches, and pre-move third-party edits while rejecting unclaimed custody", async (t) => {
  const refused = { message: /^PdsEnrollmentReferencesExist$/ };
  const unmapped = { message: /^PdsEnrollmentReferencesUnmapped$/ };

  await t.test("post-move external successor op", async (st) => {
    const f = await fixture(st);
    const successor = await f.envelope(await f.suffix.harmless());
    const settlement = f.build(async (expected, admit) => {
      await admit(
        await f.completeEvidence(expected, [
          ...f.managedHistory,
          f.move,
          successor,
        ]),
      );
    });
    assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
    await referenceProof(f, unrelated.id);
    await assert.rejects(referenceProof(f, source.id), refused);
    await referenceProof(f, source.id, new Set(["placement"]));
  });

  await t.test(
    "nullified superseded branch alongside surviving move",
    async (st) => {
      const f = await fixture(st);
      const superseded = await f.envelope(
        await f.suffix.replacementBranch(),
        true,
      );
      const successor = await f.envelope(await f.suffix.harmless());
      const settlement = f.build(async (expected, admit) => {
        await admit(
          await f.completeEvidence(expected, [
            ...f.managedHistory,
            superseded,
            f.move,
            successor,
          ]),
        );
      });
      assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
      await referenceProof(f, unrelated.id);
      await assert.rejects(referenceProof(f, source.id), refused);
      await referenceProof(f, source.id, new Set(["placement"]));
    },
  );

  await t.test("pre-move third-party edit (alias-removal)", async (st) => {
    const f = await fixture(st, "active", { managedEdit: "alias-removal" });
    const settlement = f.build(async (expected, admit) => {
      await admit(await f.completeEvidence(expected));
    });
    assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
    await referenceProof(f, unrelated.id);
    await assert.rejects(referenceProof(f, source.id), refused);
    await referenceProof(f, source.id, new Set(["placement"]));
  });

  await t.test(
    "unclaimed custody_operations row still fails closed",
    async (st) => {
      const f = await fixture(st);
      const settlement = f.build(async (expected, admit) => {
        await admit(await f.completeEvidence(expected));
      });
      assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
      await assert.rejects(
        f.db.transact(async () => {
          await f.db.insert("custody_operations", {
            did: f.did,
            cid: "bafyreistraysignedoperationthatnoeventcites0000000000000000",
            operation: JSON.stringify({
              ...facts(f.move.operation),
              prev: f.move.cid,
            }),
          });
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        unmapped,
      );
      await referenceProof(f, unrelated.id);
    },
  );
});

test("a departure receipt attached to another decoded operation kind fails closed", async (t) => {
  const f = await fixture(t);
  const settlement = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  const { record } = await settlement.observeAndSettle(f.did);
  const unmapped = { message: /^PdsEnrollmentReferencesUnmapped$/ };
  const { account_departures } = f.db.tables;
  const receipt = eq(account_departures.did, f.did);
  const [settlementOp] = await f.db.read("authority_operations", {
    where: eq(
      f.db.tables.authority_operations.id,
      record.settlement_operation_id,
    ),
  });
  // Insert completed unreserved operations of other decoded kinds that have
  // no evidence of their own, plus reuse the existing `create` and `plc-sign`.
  const otherKinds = [
    ["create", f.registrationOperationId],
    ["plc-sign", f.signingOperationId],
    ["handle", "decoded-handle-op"],
    ["status", "decoded-status-op"],
    ["custody-observe", "decoded-observe-op"],
  ];
  for (const [kind, targetOpId] of otherKinds) {
    await t.test(`receipt attached to ${kind}`, () =>
      assert.rejects(
        f.db.transact(async () => {
          if (
            targetOpId !== f.registrationOperationId &&
            targetOpId !== f.signingOperationId
          ) {
            await f.db.insert("authority_operations", {
              ...settlementOp,
              id: targetOpId,
              kind,
            });
          }
          // Re-point the receipt to the other decoded operation and strip the
          // settlement operation's own observation/history so only the receipt
          // attachment is tested.
          await f.db.update(
            "account_departures",
            { settlement_operation_id: targetOpId },
            receipt,
          );
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        unmapped,
      ),
    );
  }
  await referenceProof(f, unrelated.id);
});

test("a departed account row without a matching decoded receipt fails closed", async (t) => {
  const f = await fixture(t);
  const refused = { message: /^PdsEnrollmentReferencesExist$/ };
  const unmapped = { message: /^PdsEnrollmentReferencesUnmapped$/ };
  const [live] = await f.db.read("accounts");
  const departedData = JSON.stringify({
    ...JSON.parse(live.data),
    status: "departed",
  });
  await f.db.transact(async () => {
    await f.updateAccount({ status: "departed", data: departedData });
    // Unrelated host fails closed as unmapped; source with retention released
    // also fails closed as unmapped; source with all kinds refusing answers Exist.
    await assert.rejects(
      assertNoPdsHostReferences(f.db, unrelated.id),
      unmapped,
    );
    await assert.rejects(
      assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
      unmapped,
    );
    await assert.rejects(assertNoPdsHostReferences(f.db, source.id), refused);
    // Mismatched JSON status ("departed") on an "active" account row fails closed.
    await f.updateAccount({ status: "active", data: departedData });
    await assert.rejects(
      assertNoPdsHostReferences(f.db, unrelated.id),
      unmapped,
    );
    // Restore inside transaction before returning cleanly.
    await f.updateAccount({ status: live.status, data: live.data });
  });
  await referenceProof(f, unrelated.id);
});

test("a receipt read without the settlement that wrote it keeps the authority unmapped", async (t) => {
  const f = await fixture(t);
  const settlement = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  const { record } = await settlement.observeAndSettle(f.did);
  const {
    account_departures,
    accounts,
    authority_operations,
    custody_observations,
  } = f.db.tables;
  const receipt = eq(account_departures.did, f.did);
  const operation = (id) => eq(authority_operations.id, id);
  const unmapped = { message: /^PdsEnrollmentReferencesUnmapped$/ };
  const [accountRow] = await f.db.read("accounts", {
    where: eq(accounts.did, f.did),
  });
  for (const [piece, alter] of Object.entries({
    "the settlement's observation names another operation": async () => {
      const where = eq(custody_observations.id, record.observation_id);
      const [row] = await f.db.read("custody_observations", { where });
      await f.db.update(
        "custody_observations",
        {
          value: JSON.stringify({
            ...JSON.parse(row.value),
            operationId: record.signing_operation_id,
          }),
        },
        where,
      );
    },
    "the receipt names another observation": () =>
      f.db.update(
        "account_departures",
        { observation_id: record.pre_sign_observation_id },
        receipt,
      ),
    "the receipt left the lineage it was settled on": () =>
      f.db.update(
        "account_departures",
        { head_before_cid: record.predecessor_cid },
        receipt,
      ),
    "the receipt swaps placement anchor and predecessor CIDs": () =>
      f.db.update(
        "account_departures",
        {
          placement_anchor_cid: record.predecessor_cid,
          predecessor_cid: record.placement_anchor_cid,
        },
        receipt,
      ),
    "the receipt points move_cid to the genesis anchor": () =>
      f.db.update(
        "account_departures",
        { move_cid: record.placement_anchor_cid },
        receipt,
      ),
    "the receipt's source_host_id disagrees with the account": async () => {
      const [sourceHost] = await f.db.read("pds_hosts", {
        where: eq(f.db.tables.pds_hosts.id, source.id),
      });
      const [sourceRev] = await f.db.read("pds_host_revisions", {
        where: eq(f.db.tables.pds_host_revisions.host_id, source.id),
      });
      const [sourceAssoc] = await f.db.read("pds_host_enrollment_events", {
        where: eq(f.db.tables.pds_host_enrollment_events.host_id, source.id),
      });
      const third = {
        id: "third",
        did: "did:web:third.example.test",
        publicUrl: "https://third.example.test/",
        internalUrl: "https://third-internal.example.test/",
      };
      await f.db.insert("pds_hosts", { ...sourceHost, id: third.id });
      await f.db.insert("pds_host_revisions", {
        ...sourceRev,
        host_id: third.id,
        service_did: third.did,
        public_url: third.publicUrl,
        internal_url: third.internalUrl,
      });
      await f.db.insert("pds_host_enrollment_events", {
        ...sourceAssoc,
        id: `${sourceAssoc.id}-third`,
        host_id: third.id,
      });
      await f.db.update(
        "account_departures",
        {
          source_host_id: third.id,
          source_service_did: third.did,
          source_plc_endpoint: new URL(third.publicUrl).origin,
          inactive_request_origin: new URL(third.internalUrl).origin,
        },
        receipt,
      );
    },
    "the receipt's source_service_did disagrees with the revision": () =>
      f.db.update(
        "account_departures",
        { source_service_did: unrelated.did },
        receipt,
      ),
    "the receipt's source_service_did is malformed": () =>
      f.db.update(
        "account_departures",
        { source_service_did: "not-a-did" },
        receipt,
      ),
    "the receipt's source_plc_endpoint disagrees with the revision": () =>
      f.db.update(
        "account_departures",
        { source_plc_endpoint: "https://unrelated.example.test" },
        receipt,
      ),
    "the receipt's source_plc_endpoint is malformed": () =>
      f.db.update(
        "account_departures",
        { source_plc_endpoint: "not-a-url" },
        receipt,
      ),
    "the receipt's inactive_request_origin disagrees with the revision": () =>
      f.db.update(
        "account_departures",
        { inactive_request_origin: "https://unrelated.example.test" },
        receipt,
      ),
    "the receipt's inactive_request_origin is malformed": () =>
      f.db.update(
        "account_departures",
        { inactive_request_origin: "not-a-url" },
        receipt,
      ),
    "the receipt's revision was never associated": () =>
      f.db.remove(
        "pds_host_enrollment_events",
        sql`host_id = ${source.id} AND revision = ${record.source_effective_revision}`,
      ),
    "the receipt's registration_operation_id points to another operation": () =>
      f.db.update(
        "account_departures",
        { registration_operation_id: record.signing_operation_id },
        receipt,
      ),
    "the receipt's pre_sign_observation_id points to another observation": () =>
      f.db.update(
        "account_departures",
        { pre_sign_observation_id: record.observation_id },
        receipt,
      ),
    "the account row is not departed": () =>
      f.updateAccount({
        status: "active",
        data: JSON.stringify({
          ...JSON.parse(accountRow.data),
          status: "active",
        }),
      }),
    "the account row's JSON status disagrees with departed": () =>
      f.updateAccount({
        data: JSON.stringify({
          ...JSON.parse(accountRow.data),
          status: "active",
        }),
      }),
    "the account row's hosting_generation disagrees with the receipt": () =>
      f.updateAccount({ hosting_generation: 2 }),
    "the receipt's move was released by another kind of operation": () =>
      f.db.update(
        "authority_operations",
        { kind: "status" },
        operation(record.signing_operation_id),
      ),
    "the settlement is not complete": () =>
      f.db.update(
        "authority_operations",
        { state: "running" },
        operation(record.settlement_operation_id),
      ),
    "a second receipt shares the settlement operation": () =>
      f.db.insert("account_departures", {
        ...record,
        hosting_generation: 2,
        source_host_id: unrelated.id,
      }),
  }))
    await t.test(piece, () =>
      assert.rejects(
        f.db.transact(async () => {
          await alter();
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        unmapped,
      ),
    );
  // Every change was rolled back with its transaction.
  await referenceProof(f, unrelated.id);
});

test("departureSettlement checks and emits distinct source_saved_revision aliases", async (t) => {
  const f = await fixture(t);
  const settlement = f.build(async (expected, admit) => {
    await admit(await f.completeEvidence(expected));
  });
  assert.equal((await settlement.observeAndSettle(f.did)).kind, "applied");
  const { pds_host_revisions, pds_host_enrollment_events, account_departures } =
    f.db.tables;
  const [rev1] = await f.db.read("pds_host_revisions", {
    where: eq(pds_host_revisions.host_id, source.id),
  });
  const [assoc1] = await f.db.read("pds_host_enrollment_events", {
    where: eq(pds_host_enrollment_events.host_id, source.id),
  });
  // Promote source to revision 2 with a new internal URL while the account's
  // saved revision stays at 1 (retaining revision 1's older internal URL).
  const rev2Internal = "https://source-internal-v2.example.test/";
  await f.db.transact(async () => {
    await f.db.insert("pds_host_revisions", {
      ...rev1,
      revision: 2,
      internal_url: rev2Internal,
    });
    await f.db.insert("pds_host_enrollment_events", {
      ...assoc1,
      id: `${assoc1.id}-promote-2`,
      revision: 2,
      kind: "promote",
    });
    await f.db.update(
      "account_departures",
      {
        source_effective_revision: 2,
        inactive_request_origin: new URL(rev2Internal).origin,
      },
      eq(account_departures.did, f.did),
    );
  });
  // Unrelated host still passes cleanly with saved=1, effective=2.
  await referenceProof(f, unrelated.id);
  // A candidate whose internal URL aliases revision 1's older internal URL is
  // refused as PdsEnrollmentReferencesExist via source_saved_revision.
  await assert.rejects(
    f.db.transact(async () => {
      await f.db.update(
        "pds_host_revisions",
        { internal_url: rev1.internal_url },
        eq(pds_host_revisions.host_id, unrelated.id),
      );
      await assertNoPdsHostReferences(f.db, unrelated.id);
    }),
    { message: /^PdsEnrollmentReferencesExist$/ },
  );
  // If saved revision 1 loses its association event, reference proof fails closed.
  await assert.rejects(
    f.db.transact(async () => {
      await f.db.remove(
        "pds_host_enrollment_events",
        eq(pds_host_enrollment_events.id, assoc1.id),
      );
      await assertNoPdsHostReferences(f.db, unrelated.id);
    }),
    { message: /^PdsEnrollmentReferencesUnmapped$/ },
  );
});

async function laneFixture(
  t,
  {
    userKeyAtGenesis = true,
    userKeyAddedPreMove = false,
    dropUserKeyBeforeMove = false,
    userKeyAsPreMoveCustom = false,
    includeHistoricalManagedKey = false,
    moveSigner = "hot",
    moveCustodyKind = "cooperative-plc-sign",
    moveRotationKeys,
    moveVerificationMethods,
    moveEndpoint = "https://outside.example.test",
  } = {},
) {
  const configuration = await testDatabaseConfiguration();
  const db = await openDatabase(configuration);
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [source, unrelated]);
  const placement = seeded.placement();
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store, heartbeatMs: 0 });
  const registryVerifier = snapshotPdsRegistryVerifier(seeded.verifier);
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ledger = createCustodyInventoryStorage(db);
  const [
    hot,
    offline,
    userRecovery,
    historicalOffline,
    oldRepo,
    newRotation,
    newRepo,
    oldKem,
    newKem,
    stranger,
  ] = await Promise.all(
    Array.from({ length: 10 }, () => Secp256k1Keypair.create()),
  );
  const handle = "lane.example.test";
  const genesisKeys = [
    ...(userKeyAtGenesis ? [userRecovery.did()] : []),
    offline.did(),
    hot.did(),
  ];
  const { did, op: genesis } = await plc.createOp({
    signingKey: oldRepo.did(),
    rotationKeys: genesisKeys,
    handle,
    pds: sourceOrigin,
    signer: hot,
  });
  const envelope = async (operation, nullified = false) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified,
    createdAt: at,
  });
  const anchor = await envelope(genesis);
  const priorRotationKeys = [
    ...(userKeyAtGenesis && !dropUserKeyBeforeMove ? [userRecovery.did()] : []),
    ...(userKeyAddedPreMove ? [userRecovery.did()] : []),
    ...(includeHistoricalManagedKey ? [historicalOffline.did()] : []),
    offline.did(),
    hot.did(),
  ];
  const predecessorOp = await plc.signOperation(
    {
      ...facts(genesis),
      prev: anchor.cid,
      rotationKeys: priorRotationKeys,
      verificationMethods: {
        atproto: oldRepo.did(),
        atproto_kem: oldKem.did(),
        ...(userKeyAsPreMoveCustom ? { custom: userRecovery.did() } : {}),
      },
    },
    hot,
  );
  const prior = await envelope(predecessorOp);
  const managedHistory = [anchor, prior];

  const signers = {
    hot,
    offline,
    user: userRecovery,
    historicalOffline,
    stranger,
  };
  const keys = {
    hot: hot.did(),
    offline: offline.did(),
    user: userRecovery.did(),
    historicalOffline: historicalOffline.did(),
    oldRepo: oldRepo.did(),
    newRotation: newRotation.did(),
    newRepo: newRepo.did(),
    oldKem: oldKem.did(),
    newKem: newKem.did(),
  };
  const moveOp = await plc.signOperation(
    {
      ...facts(predecessorOp),
      prev: prior.cid,
      rotationKeys: moveRotationKeys
        ? moveRotationKeys(keys)
        : [newRotation.did(), userRecovery.did()],
      verificationMethods: moveVerificationMethods
        ? moveVerificationMethods(keys)
        : { atproto: newRepo.did(), atproto_kem: newKem.did() },
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: moveEndpoint,
        },
      },
    },
    signers[moveSigner],
  );
  const move = await envelope(moveOp);

  const registrationOperationId = await ownership.run(
    `email:${email}`,
    { kind: "create", request: { email }, completeOnReturn: true },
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
          status: "active",
          emailVerified: true,
          genesisRotationKeys: genesisKeys,
          ...(userKeyAtGenesis ? { recoveryKey: userRecovery.did() } : {}),
        });
        await db.set("operations", `create:${did}`, {
          id: `create:${did}`,
          did,
          kind: "create",
          phase: "complete",
          at: new Date(at),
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
      await ledger.recordObservation(
        await validateAuditObservation(
          did,
          [anchor],
          claim.operationId,
          directoryUrl,
        ),
      );
      return claim.operationId;
    },
  );

  let cooperativeIds = null;
  if (moveCustodyKind === "cooperative-plc-sign") {
    cooperativeIds = await ownership.accountStep(
      did,
      { kind: "plc-sign", request: facts(move.operation) },
      async () => {
        const signingOperationId = ownership.currentClaim.operationId;
        const preSignObservation = await validateAuditObservation(
          did,
          managedHistory,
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
  }

  await db.transact(async () => {
    await verifiedUser(db, userId, email);
    await db.insert("account_bindings", { did, user_id: userId });
    await db.set("security:versions", did, 2);
  });

  const evidenceFor = async (
    expected,
    { audit = [...managedHistory, move], signedMoveOverride } = {},
  ) => {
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
      custody:
        moveCustodyKind === "cooperative-plc-sign"
          ? {
              kind: "cooperative-plc-sign",
              registrationOperationId,
              placementAnchorCid: anchor.cid,
              signingEventId: cooperativeIds.signingEventId,
              signingOperationId: cooperativeIds.signingOperationId,
              preSignObservationId: cooperativeIds.preSignObservation.id,
              predecessorCid: prior.cid,
              moveCid: move.cid,
              observation,
            }
          : {
              kind: "user-key-signed",
              registrationOperationId,
              placementAnchorCid: anchor.cid,
              predecessorCid: prior.cid,
              moveCid: move.cid,
              signedMove: signedMoveOverride ?? move.operation,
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

  const managedRotationKeys = [
    offline.did(),
    hot.did(),
    ...(includeHistoricalManagedKey ? [historicalOffline.did()] : []),
  ];

  const settle = (verify) =>
    createAccountDepartureSettlement(
      {
        db,
        ownership,
        directoryUrl,
        placement: seeded.placement(db),
        registryVerifier,
        managedRotationKeys,
      },
      verify,
    );

  return {
    db,
    did,
    keys,
    anchor,
    prior,
    move,
    managedHistory,
    envelope,
    evidenceFor,
    settle,
    signers,
  };
}

test("D-8 Lane (a): cooperative departure keeping an attributed user recovery key settles and passes reference proof", async (t) => {
  for (const [label, options] of [
    ["genesis user recovery key kept alongside destination key", {}],
    [
      "genesis user recovery key kept as sole post-move rotation key",
      { moveRotationKeys: (k) => [k.user] },
    ],
    [
      "user recovery key added after genesis kept in post-move rotationKeys",
      { userKeyAtGenesis: false, userKeyAddedPreMove: true },
    ],
  ]) {
    await t.test(label, async (sub) => {
      const f = await laneFixture(sub, options);
      const settlement = f.settle(async (expected, admit) => {
        await admit(await f.evidenceFor(expected));
      });
      const result = await settlement.observeAndSettle(f.did);
      assert.equal(result.kind, "applied");
      assert.equal(result.record.custody_kind, "cooperative-plc-sign");
      assert.equal(result.record.signer_key, null);
      assert.ok(result.record.signing_operation_id);
      await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
      await f.db.transact(() =>
        assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
      );
    });
  }
});

test("D-8 Lane (a) negative cases: managed keys, dropped user keys, and verification-method roles are refused", async (t) => {
  for (const [label, options] of [
    [
      "retains operator offline key in rotationKeys",
      { moveRotationKeys: (k) => [k.newRotation, k.offline] },
    ],
    [
      "retains Entryway hot key in rotationKeys",
      { moveRotationKeys: (k) => [k.newRotation, k.hot] },
    ],
    [
      "retains historical managed key in rotationKeys",
      {
        includeHistoricalManagedKey: true,
        moveRotationKeys: (k) => [k.newRotation, k.historicalOffline],
      },
    ],
    [
      "places user recovery key in verificationMethods.atproto",
      {
        moveRotationKeys: (k) => [k.newRotation],
        moveVerificationMethods: (k) => ({ atproto: k.user }),
      },
    ],
    [
      "places user recovery key in verificationMethods.atproto_kem",
      {
        moveRotationKeys: (k) => [k.newRotation],
        moveVerificationMethods: (k) => ({
          atproto: k.newRepo,
          atproto_kem: k.user,
        }),
      },
    ],
    [
      "restores a user recovery key dropped before the move",
      { dropUserKeyBeforeMove: true },
    ],
    [
      "keeps a key that also appeared in pre-move verificationMethods",
      { userKeyAsPreMoveCustom: true },
    ],
    [
      "retains pre-move KEM key alongside kept user recovery key",
      {
        moveVerificationMethods: (k) => ({
          atproto: k.newRepo,
          atproto_kem: k.oldKem,
        }),
      },
    ],
    [
      "points at an associated fleet host endpoint",
      { moveEndpoint: new URL(unrelated.url).origin },
    ],
  ]) {
    await t.test(label, async (sub) => {
      const f = await laneFixture(sub, options);
      const settlement = f.settle(async (expected, admit) => {
        await assert.rejects(
          admit(await f.evidenceFor(expected)),
          invalidAdmission,
          label,
        );
      });
      assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
      assert.equal(await settlement.readDeparture(f.did, 1), null);
    });
  }
});

test("D-8 Lane (b): user-key-signed departure settles atomically, passes reference proof, and fails closed on receipt tampering", async (t) => {
  for (const [label, options] of [
    [
      "genesis user recovery key signs move and stays in post-move rotationKeys",
      { moveSigner: "user", moveCustodyKind: "user-key-signed" },
    ],
    [
      "genesis user recovery key signs move and retires itself for destination key",
      {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation],
      },
    ],
    [
      "post-genesis added user key signs move under exclusion-based attribution",
      {
        userKeyAtGenesis: false,
        userKeyAddedPreMove: true,
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
      },
    ],
  ]) {
    await t.test(label, async (sub) => {
      const f = await laneFixture(sub, options);
      const settlement = f.settle(async (expected, admit) => {
        await admit(await f.evidenceFor(expected));
      });
      const result = await settlement.observeAndSettle(f.did);
      assert.equal(result.kind, "applied");
      assert.equal(result.record.custody_kind, "user-key-signed");
      assert.equal(result.record.signer_key, f.keys.user);
      assert.equal(result.record.signing_operation_id, null);
      assert.equal(result.record.signing_event_id, null);
      assert.equal(result.record.pre_sign_observation_id, null);
      assert.deepEqual(await f.db.read("account_bindings"), []);
      await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
      await assert.rejects(
        f.db.transact(() => assertNoPdsHostReferences(f.db, source.id)),
        { message: /^PdsEnrollmentReferencesExist$/ },
      );
      await f.db.transact(() =>
        assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
      );
    });
  }

  // Tampering with a settled user-key-signed receipt fails reference proof closed.
  const f = await laneFixture(t, {
    moveSigner: "user",
    moveCustodyKind: "user-key-signed",
  });
  const settlement = f.settle(async (expected, admit) => {
    await admit(await f.evidenceFor(expected));
  });
  const settled = await settlement.observeAndSettle(f.did);
  assert.equal(settled.kind, "applied");
  const whereReceipt = eq(f.db.tables.account_departures.did, f.did);
  for (const [label, override] of [
    ["malformed signer_key", { signer_key: "not-a-did-key" }],
    [
      "signer_key not in predecessor rotationKeys",
      { signer_key: f.keys.newRotation },
    ],
    [
      "signer_key is genesis operator offline key",
      { signer_key: f.keys.offline },
    ],
    ["signer_key is genesis Entryway hot key", { signer_key: f.keys.hot }],
    [
      "signer_key is predecessor repository key",
      { signer_key: f.keys.oldRepo },
    ],
  ]) {
    await t.test(`tampered user-key-signed receipt (${label})`, async () => {
      await assert.rejects(
        f.db.transact(async () => {
          await f.db.update("account_departures", override, whereReceipt);
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        { message: /^PdsEnrollmentReferencesUnmapped$/ },
        label,
      );
    });
  }

  // Consistently rewrite both custody_operations and the matching entry in
  // custody_observations so assertObservation passes and assertUserKeySignedProvenance
  // alone must catch the forged lineage/custody facts.
  const rewriteObservedOp = async (db, did, observationId, cid, mutate) => {
    const [opRow] = await db.read("custody_operations", {
      where: and(
        eq(db.tables.custody_operations.did, did),
        eq(db.tables.custody_operations.cid, cid),
      ),
    });
    const [obsRow] = await db.read("custody_observations", {
      where: eq(db.tables.custody_observations.id, observationId),
    });
    const updatedOp = mutate(JSON.parse(opRow.operation));
    const updatedObs = JSON.parse(obsRow.value);
    updatedObs.entries = updatedObs.entries.map((entry) =>
      entry.cid === cid ? { ...entry, operation: updatedOp } : entry,
    );
    await db.update(
      "custody_operations",
      { operation: canonicalJson(updatedOp) },
      and(
        eq(db.tables.custody_operations.did, did),
        eq(db.tables.custody_operations.cid, cid),
      ),
    );
    await db.update(
      "custody_observations",
      { value: JSON.stringify(updatedObs) },
      eq(db.tables.custody_observations.id, observationId),
    );
  };

  for (const [label, mutateMove] of [
    [
      "move_cid still points at source_plc_endpoint",
      (op) => ({
        ...op,
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: sourceOrigin,
          },
        },
      }),
    ],
    [
      "move_cid points at an associated managed fleet host",
      (op) => ({
        ...op,
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: new URL(unrelated.url).origin,
          },
        },
      }),
    ],
    [
      "move_cid retains Entryway hot key in rotationKeys",
      (op) => ({ ...op, rotationKeys: [...op.rotationKeys, f.keys.hot] }),
    ],
    [
      "move_cid retains operator offline key in rotationKeys",
      (op) => ({ ...op, rotationKeys: [...op.rotationKeys, f.keys.offline] }),
    ],
    [
      "move_cid places pre-move rotation key in verificationMethods",
      (op) => ({
        ...op,
        verificationMethods: {
          ...op.verificationMethods,
          custom: f.keys.user,
        },
      }),
    ],
  ]) {
    await t.test(`forged user-key-signed receipt (${label})`, async () => {
      await assert.rejects(
        f.db.transact(async () => {
          await rewriteObservedOp(
            f.db,
            f.did,
            settled.record.observation_id,
            f.move.cid,
            mutateMove,
          );
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        { message: /^PdsEnrollmentReferencesUnmapped$/ },
        label,
      );
    });
  }

  await t.test(
    "forged user-key-signed receipt (signer key appeared only in an earlier pre-move op verificationMethods)",
    async (sub) => {
      const f2 = await laneFixture(sub, {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
      });
      // Build a 4-op chain [anchor, intermediate, prior2, move2] where
      // intermediate is clean at settlement and later mutated to hold the
      // signer key in verificationMethods (absent from prior2).
      const intermediateOp = await plc.signOperation(
        {
          ...facts(f2.anchor.operation),
          prev: f2.anchor.cid,
          verificationMethods: {
            atproto: f2.keys.oldRepo,
            atproto_kem: f2.keys.oldKem,
          },
        },
        f2.signers.hot,
      );
      const intermediate = await f2.envelope(intermediateOp);
      const prior2Op = await plc.signOperation(
        {
          ...facts(f2.prior.operation),
          prev: intermediate.cid,
        },
        f2.signers.hot,
      );
      const prior2 = await f2.envelope(prior2Op);
      const move2Op = await plc.signOperation(
        {
          ...facts(f2.move.operation),
          prev: prior2.cid,
        },
        f2.signers.user,
      );
      const move2 = await f2.envelope(move2Op);
      const s2 = f2.settle(async (expected, admit) => {
        const base = await f2.evidenceFor(expected, {
          audit: [f2.anchor, intermediate, prior2, move2],
          signedMoveOverride: move2.operation,
        });
        await admit({
          ...base,
          custody: {
            ...base.custody,
            predecessorCid: prior2.cid,
            moveCid: move2.cid,
          },
        });
      });
      const r2 = await s2.observeAndSettle(f2.did);
      assert.equal(r2.kind, "applied");
      await f2.db.transact(() =>
        assertNoPdsHostReferences(f2.db, unrelated.id),
      );

      await assert.rejects(
        f2.db.transact(async () => {
          await rewriteObservedOp(
            f2.db,
            f2.did,
            r2.record.observation_id,
            intermediate.cid,
            (op) => ({
              ...op,
              verificationMethods: {
                ...op.verificationMethods,
                custom: f2.keys.user,
              },
            }),
          );
          await assertNoPdsHostReferences(f2.db, unrelated.id);
        }),
        { message: /^PdsEnrollmentReferencesUnmapped$/ },
      );
    },
  );

  await t.test(
    "forged user-key-signed receipt (signer key recorded as managed in migration_custody_inventory)",
    async () => {
      await assert.rejects(
        f.db.transact(async () => {
          const [invRow] = await f.db.read("migration_custody_inventory", {
            where: eq(f.db.tables.migration_custody_inventory.did, f.did),
          });
          const inventory = JSON.parse(invRow.value);
          inventory.keys = [
            ...inventory.keys.filter((item) => item.purpose !== "entryway-plc"),
            {
              keyReference: f.keys.user,
              purpose: "entryway-plc",
              custodian: "entryway",
              algorithm: "secp256k1",
              fingerprint: `sha256:${createHash("sha256").update(f.keys.user).digest("hex")}`,
              lifecycle: "active",
              provenance: "configured-public-reference",
            },
          ];
          await f.db.update(
            "migration_custody_inventory",
            { value: JSON.stringify(inventory) },
            eq(f.db.tables.migration_custody_inventory.did, f.did),
          );
          await assertNoPdsHostReferences(f.db, unrelated.id);
        }),
        { message: /^PdsEnrollmentReferencesUnmapped$/ },
      );
    },
  );
});

test("D-8 Lane (b) negative cases: operator-offline-signed, hot-signed, forged, or key-retaining moves are refused", async (t) => {
  for (const [label, options, evidenceOverride] of [
    [
      "operator offline key signs move (MUST NOT settle as user-key-signed)",
      {
        moveSigner: "offline",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation],
      },
    ],
    [
      "historical managed operator offline key signs move",
      {
        includeHistoricalManagedKey: true,
        moveSigner: "historicalOffline",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation],
      },
    ],
    [
      "Entryway hot key signs move submitted as user-key-signed",
      {
        moveSigner: "hot",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation],
      },
    ],
    [
      "user-key-signed move retains operator offline key",
      {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation, k.offline],
      },
    ],
    [
      "user-key-signed move retains Entryway hot key",
      {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
        moveRotationKeys: (k) => [k.newRotation, k.hot],
      },
    ],
    [
      "user-key-signed move retains pre-move KEM key",
      {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
        moveVerificationMethods: (k) => ({
          atproto: k.newRepo,
          atproto_kem: k.oldKem,
        }),
      },
    ],
    [
      "user-key-signed move points to an associated fleet host",
      {
        moveSigner: "user",
        moveCustodyKind: "user-key-signed",
        moveEndpoint: new URL(unrelated.url).origin,
      },
    ],
    [
      "signedMove payload tampered (CID mismatch)",
      { moveSigner: "user", moveCustodyKind: "user-key-signed" },
      (f) => ({
        signedMoveOverride: {
          ...f.move.operation,
          alsoKnownAs: ["at://tampered.example.test"],
        },
      }),
    ],
    [
      "signedMove signed by a key outside predecessor.rotationKeys",
      { moveSigner: "user", moveCustodyKind: "user-key-signed" },
      async (f) => ({
        signedMoveOverride: await plc.signOperation(
          facts(f.move.operation),
          f.signers.stranger,
        ),
      }),
    ],
  ]) {
    await t.test(label, async (sub) => {
      const f = await laneFixture(sub, options);
      const override = evidenceOverride ? await evidenceOverride(f) : {};
      const settlement = f.settle(async (expected, admit) => {
        await assert.rejects(
          admit(await f.evidenceFor(expected, override)),
          invalidAdmission,
          label,
        );
      });
      assert.deepEqual(await settlement.observeAndSettle(f.did), unqualified);
      assert.equal(await settlement.readDeparture(f.did, 1), null);
    });
  }
});

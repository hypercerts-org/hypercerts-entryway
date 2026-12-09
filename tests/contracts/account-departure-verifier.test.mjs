import assert from "node:assert/strict";
import test from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { eq } from "drizzle-orm";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  createPlcGenesis,
  recordDeparturePlcSign,
  seedDepartureRegistration,
  seedDepartureUserState,
  unsignedFacts as facts,
} from "../support/departure-settlement-fixture.mjs";
import {
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";

const source = {
  id: "source",
  did: "did:web:source.example.test",
  url: "https://source.example.test/",
  internalUrl: "https://source-internal.example.test/",
  adminPassword: "source-secret-admin-password",
};
const unrelated = {
  id: "unrelated",
  did: "did:web:unrelated.example.test",
  url: "https://unrelated.example.test/",
  internalUrl: "https://unrelated-internal.example.test/",
  adminPassword: "unrelated-secret-admin-password",
};
const directoryUrl = "https://plc.example.test";
const email = "departing@example.test";
const userId = "verifier-fixture-user";
const at = "2026-01-02T03:04:05.000Z";
const deactivatedAt = "2026-01-02T04:05:06.000Z";
const { origin: sourceOrigin } = new URL(source.url);
const { origin: sourceInternalOrigin } = new URL(source.internalUrl);
const expectedBasicAuth = `Basic ${Buffer.from(`admin:${source.adminPassword}`).toString("base64")}`;

async function fixture(
  t,
  {
    status = "active",
    includePlcSign = true,
    retainKemAtMove = false,
    retainRotationAtMove = false,
  } = {},
) {
  const configuration = await testDatabaseConfiguration();
  const db = await openDatabase(configuration);
  t.after(() => db.close());

  const seeded = await seedRegistry(db, [source, unrelated]);
  const placement = seeded.placement(db);
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store, heartbeatMs: 0 });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ledger = createCustodyInventoryStorage(db);

  const [hot, recovery, oldRepo, newRotation, newRepo, kem, otherKem] =
    await Promise.all([
      Secp256k1Keypair.create({ exportable: true }),
      Secp256k1Keypair.create(),
      Secp256k1Keypair.create(),
      Secp256k1Keypair.create(),
      Secp256k1Keypair.create(),
      Secp256k1Keypair.create(),
      Secp256k1Keypair.create(),
    ]);

  const config = {
    plcRecoveryKeyDid: recovery.did(),
    plcRotationKeyHex: Buffer.from(await hot.export()).toString("hex"),
    plcUrl: directoryUrl,
    handleDomains: [".example.test"],
    operationLease: { heartbeatMs: 0 },
  };

  const handle = "account.example.test";
  const { did, genesis, envelope, anchor } = await createPlcGenesis({
    signingKey: oldRepo.did(),
    rotationKeys: [recovery.did(), hot.did()],
    handle,
    pds: sourceOrigin,
    signer: hot,
    at,
  });
  const predecessor = await plc.signOperation(
    {
      ...facts(genesis),
      prev: anchor.cid,
      alsoKnownAs: ["at://updated.example.test"],
      verificationMethods: {
        ...facts(genesis).verificationMethods,
        atproto_kem: kem.did(),
      },
    },
    hot,
  );
  const prior = await envelope(predecessor);
  const managedHistory = [anchor, prior];

  const move = await envelope(
    await plc.signOperation(
      {
        ...facts(predecessor),
        prev: prior.cid,
        rotationKeys: [
          newRotation.did(),
          ...(retainRotationAtMove ? [hot.did()] : []),
        ],
        verificationMethods: {
          atproto: newRepo.did(),
          atproto_kem: retainKemAtMove ? kem.did() : otherKem.did(),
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
  const postMoveHandleUpdate = await envelope(
    await plc.updateHandleOp(
      move.operation,
      newRotation,
      "outside.example.test",
    ),
  );

  // Seed real registration and (optionally) cooperative plc-sign history.
  await seedDepartureRegistration({
    db,
    ownership,
    placement,
    store,
    storage,
    ledger,
    sourceId: source.id,
    did,
    email,
    handle,
    status,
    genesis,
    anchor,
    directoryUrl,
    at,
  });

  if (includePlcSign) {
    // Earlier managed plc-sign update on the source PDS before the move.
    await recordDeparturePlcSign({
      ownership,
      ledger,
      did,
      entry: prior,
      priorAudit: [anchor],
      directoryUrl,
      at,
    });
    // Cooperative departure move plc-sign release.
    await recordDeparturePlcSign({
      ownership,
      ledger,
      did,
      entry: move,
      priorAudit: managedHistory,
      directoryUrl,
      at,
    });
  }

  await seedDepartureUserState({ db, userId, email, did, at });

  const pdsCalls = [];
  const plcCalls = [];
  let activePdsReply = () =>
    Response.json({
      did,
      handle,
      indexedAt: at,
      deactivatedAt,
    });
  let activePlcReply = () => [...managedHistory, move];

  const accounts = await createAccounts({
    db,
    config,
    ownership,
    placement,
    registryVerifier: seeded.verifier,
    registryTransport: async (url, options, verifier, maxBytes) => {
      const parsed = new URL(url);
      pdsCalls.push({
        url: parsed.href,
        origin: parsed.origin,
        pathname: parsed.pathname,
        did: parsed.searchParams.get("did"),
        method: options.method,
        authorization: options.headers?.authorization,
        hasVerifier: Boolean(verifier),
        maxBytes,
      });
      return activePdsReply({
        url: parsed,
        options,
        callIndex: pdsCalls.length,
      });
    },
  });

  accounts.plcClient.getAuditableLog = async (targetDid) => {
    plcCalls.push({ did: targetDid, callIndex: plcCalls.length + 1 });
    return activePlcReply({ did: targetDid, callIndex: plcCalls.length });
  };

  const snapshot = async () => {
    const tables = [
      "accounts",
      "account_departures",
      "account_departure_holds",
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
    const entries = await Promise.all(
      tables.map(async (table) => [
        table,
        (await db.read(table)).sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right)),
        ),
      ]),
    );
    return Object.fromEntries(entries);
  };

  return {
    db,
    did,
    accounts,
    ledger,
    anchor,
    prior,
    move,
    managedHistory,
    postMoveHandleUpdate,
    pdsCalls,
    plcCalls,
    snapshot,
    setPdsReply(fn) {
      activePdsReply = fn;
    },
    setPlcReply(fn) {
      activePlcReply = fn;
    },
  };
}

for (const mode of ["observeDeparture", "reconcile"]) {
  test(`qualified cooperative departure settles atomically via ${mode} and is idempotent`, async (t) => {
    const f = await fixture(t);
    const initial = await f.snapshot();
    const initialExternalAttempts = (
      await f.db.read("external_operation_attempts")
    ).length;

    assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), [
      f.did,
    ]);

    let record;
    if (mode === "observeDeparture") {
      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "applied");
      record = result.record;
    } else {
      const results = await f.accounts.reconcile();
      assert.deepEqual(
        results.filter((item) => item.id === `departure:${f.did}`),
        [{ id: `departure:${f.did}`, status: "complete" }],
      );
      record = await f.accounts.readDeparture(f.did, 1);
      assert.ok(record);
    }

    // Verify pinned internalUrl + Basic auth on the single PDS read and two PLC reads.
    assert.equal(f.plcCalls.length, 2);
    assert.equal(f.pdsCalls.length, 1);
    assert.equal(f.pdsCalls[0].origin, sourceInternalOrigin);
    assert.equal(
      f.pdsCalls[0].pathname,
      "/xrpc/com.atproto.admin.getAccountInfo",
    );
    assert.equal(f.pdsCalls[0].did, f.did);
    assert.equal(f.pdsCalls[0].method, "GET");
    assert.equal(f.pdsCalls[0].authorization, expectedBasicAuth);
    assert.equal(f.pdsCalls[0].hasVerifier, true);
    assert.equal(f.pdsCalls[0].maxBytes, 1024 * 1024);

    // Zero external_operation_attempts written for read-only departure verification.
    assert.equal(
      (await f.db.read("external_operation_attempts")).length,
      initialExternalAttempts,
    );

    // Verify atomic state transition, immutable receipt, and credential cutoff.
    assert.equal(record.did, f.did);
    assert.equal(record.hosting_generation, 1);
    assert.equal(record.move_cid, f.move.cid);
    assert.equal(record.inactive_request_origin, sourceInternalOrigin);
    assert.equal(record.inactive_deactivated_at, deactivatedAt);
    assert.equal(record.proof_version, 4);
    assert.ok(
      !JSON.stringify(record).includes(source.adminPassword),
      "receipt must never leak admin password",
    );

    const committed = await f.snapshot();
    const [account] = committed.accounts;
    assert.equal(account.status, "departed");
    assert.equal(JSON.parse(account.data).status, "departed");
    assert.deepEqual(committed.account_bindings, []);
    assert.deepEqual(committed.backup_emails, []);
    assert.equal(await f.db.get("legacy:passwords", f.did), null);
    assert.equal(await f.db.get("security:versions", f.did), 4);
    assert.notEqual(
      await f.db.get("oauth:grant-generations", f.did),
      "old-approval",
    );
    assert.deepEqual(committed.handle_claims, initial.handle_claims);
    assert.deepEqual(
      committed.email_claims,
      initial.email_claims.filter(({ purpose }) => purpose !== "pending"),
    );

    // Reference proof: unrelated host passes; source host is retained copy only.
    await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
    await assert.rejects(
      f.db.transact(() => assertNoPdsHostReferences(f.db, source.id)),
      { message: /^PdsEnrollmentReferencesExist$/ },
    );
    await f.db.transact(() =>
      assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
    );

    // Second observeDeparture is idempotent (already-settled) with no network calls;
    // departed account is excluded from future reconcile candidates.
    assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
    assert.deepEqual(await f.accounts.observeDeparture(f.did), {
      kind: "already-settled",
      record,
    });
    assert.deepEqual(await f.accounts.reconcile(), []);
    assert.equal(f.plcCalls.length, 2);
    assert.equal(f.pdsCalls.length, 1);
    assert.deepEqual(await f.snapshot(), committed);
  });
}

for (const [label, reply] of [
  [
    "source PDS still active",
    (did) => () =>
      Response.json({
        did,
        handle: "account.example.test",
        indexedAt: at,
      }),
  ],
  [
    "source PDS returns 404",
    () => () => Response.json({ error: "NotFound" }, { status: 404 }),
  ],
  [
    "source PDS returns 400 AccountNotFound",
    () => () => Response.json({ error: "AccountNotFound" }, { status: 400 }),
  ],
]) {
  test(`partial move (${label}) persists a departure hold without revoking credentials`, async (t) => {
    const f = await fixture(t);
    f.setPdsReply(reply(f.did));
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.did, f.did);
    assert.equal(result.hold.hosting_generation, 1);
    assert.equal(result.hold.source_host_id, source.id);
    assert.equal(result.hold.source_revision, 1);
    assert.equal(result.hold.reason, "source-pds-not-deactivated");
    assert.equal(result.hold.observed_head_cid, f.move.cid);
    assert.equal(f.plcCalls.length, 1);
    assert.equal(f.pdsCalls.length, 1);

    const after = await f.snapshot();
    assert.deepEqual(after.account_departure_holds, [result.hold]);
    assert.deepEqual(
      { ...after, account_departure_holds: [] },
      before,
      "accounts, credentials, bindings, and custody must remain untouched",
    );
    assert.equal(await f.accounts.readDeparture(f.did, 1), null);
    assert.deepEqual(await f.accounts.readDepartureHold(f.did, 1), result.hold);
    assert.deepEqual(
      await f.accounts.readCurrentDepartureHold(f.did),
      result.hold,
    );

    // Reference proof: unrelated host passes; source host stays blocked as a placement.
    await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
    await assert.rejects(
      f.db.transact(() =>
        assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
      ),
      { message: /^PdsEnrollmentReferencesExist$/ },
    );

    // Holds never auto-resolve or auto-settle even if source PDS later deactivates.
    f.setPdsReply(() =>
      Response.json({
        did: f.did,
        handle: "account.example.test",
        indexedAt: at,
        deactivatedAt,
      }),
    );
    assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
    assert.deepEqual(await f.accounts.observeDeparture(f.did), {
      kind: "held",
      hold: result.hold,
    });
    assert.equal(f.plcCalls.length, 1);
    assert.equal(f.pdsCalls.length, 1);
  });
}

test("bracket mismatch (PLC head moved between before and after reads) persists a departure hold without revoking credentials", async (t) => {
  const f = await fixture(t);
  f.setPlcReply(({ callIndex }) =>
    callIndex === 1
      ? [...f.managedHistory, f.move]
      : [...f.managedHistory, f.move, f.postMoveHandleUpdate],
  );
  const before = await f.snapshot();

  const result = await f.accounts.observeDeparture(f.did);
  assert.equal(result.kind, "held");
  assert.equal(result.hold.reason, "plc-bracket-mismatch");
  assert.equal(result.hold.observed_head_cid, f.postMoveHandleUpdate.cid);
  assert.equal(f.plcCalls.length, 2);
  assert.equal(f.pdsCalls.length, 1);
  const after = await f.snapshot();
  assert.deepEqual(after.account_departure_holds, [result.hold]);
  assert.deepEqual({ ...after, account_departure_holds: [] }, before);
});

for (const [label, options] of [
  ["retains former KEM key", { retainKemAtMove: true }],
  ["retains former rotation key", { retainRotationAtMove: true }],
]) {
  test(`non-qualifying move (${label}) persists a departure hold without revoking credentials`, async (t) => {
    const f = await fixture(t, options);
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "departure-evidence-unqualified");
    assert.equal(result.hold.observed_head_cid, f.move.cid);
    assert.equal(f.plcCalls.length, 2);
    assert.equal(f.pdsCalls.length, 1);
    const after = await f.snapshot();
    assert.deepEqual(after.account_departure_holds, [result.hold]);
    assert.deepEqual({ ...after, account_departure_holds: [] }, before);
    assert.equal(await f.accounts.readDeparture(f.did, 1), null);
  });
}

test("ordinary active and deactivated accounts with no departure signal return unqualified and write no hold", async (t) => {
  await t.test("ordinary active account", async (st) => {
    const f = await fixture(st);
    f.setPlcReply(() => [...f.managedHistory]);
    f.setPdsReply(() =>
      Response.json({
        did: f.did,
        handle: "account.example.test",
        indexedAt: at,
      }),
    );
    const before = await f.snapshot();
    assert.deepEqual(await f.accounts.observeDeparture(f.did), {
      kind: "unqualified",
    });
    assert.equal(f.plcCalls.length, 1);
    assert.equal(f.pdsCalls.length, 1);
    assert.deepEqual(await f.snapshot(), before);
    assert.equal(await f.accounts.readCurrentDepartureHold(f.did), null);
  });

  await t.test("ordinary deactivated account", async (st) => {
    const f = await fixture(st, { status: "deactivated" });
    f.setPlcReply(() => [...f.managedHistory]);
    const before = await f.snapshot();
    assert.deepEqual(await f.accounts.observeDeparture(f.did), {
      kind: "unqualified",
    });
    assert.equal(f.plcCalls.length, 1);
    assert.equal(f.pdsCalls.length, 0);
    assert.deepEqual(await f.snapshot(), before);
    assert.equal(await f.accounts.readCurrentDepartureHold(f.did), null);
  });
});

test("partial move (source PDS deactivated while PLC still points at managed host) persists a hold and reconciles as held", async (t) => {
  const f = await fixture(t);
  f.setPlcReply(() => [...f.managedHistory]);
  const before = await f.snapshot();

  const results = await f.accounts.reconcile();
  assert.deepEqual(
    results.filter((item) => item.id === `departure:${f.did}`),
    [{ id: `departure:${f.did}`, status: "held" }],
  );
  const hold = await f.accounts.readCurrentDepartureHold(f.did);
  assert.ok(hold);
  assert.equal(hold.reason, "source-pds-deactivated-without-plc-move");
  assert.equal(hold.observed_head_cid, f.prior.cid);
  const after = await f.snapshot();
  assert.deepEqual({ ...after, account_departure_holds: [] }, before);
  // Once held, subsequent reconcile passes do not re-poll PLC or PDS.
  assert.deepEqual(await f.accounts.reconcile(), []);
  assert.equal(f.plcCalls.length, 1);
  assert.equal(f.pdsCalls.length, 1);
});

test("non-qualifying account classes (moved/returned, incoming arrival, user-signed) persist a hold on departure signal without revoking credentials", async (t) => {
  await t.test(
    "moved or returned account (hosting_generation > 1)",
    async (st) => {
      const f = await fixture(st);
      await f.db.update(
        "accounts",
        { hosting_generation: 2 },
        eq(f.db.tables.accounts.did, f.did),
      );
      // Active on managed host writes no hold.
      f.setPlcReply(() => [...f.managedHistory]);
      f.setPdsReply(() =>
        Response.json({
          did: f.did,
          handle: "account.example.test",
          indexedAt: at,
        }),
      );
      const before = await f.snapshot();
      assert.deepEqual(await f.accounts.observeDeparture(f.did), {
        kind: "unqualified",
      });
      assert.deepEqual(await f.snapshot(), before);

      // PLC departure signal persists a hold on generation 2.
      f.setPlcReply(() => [...f.managedHistory, f.move]);
      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "held");
      assert.equal(result.hold.hosting_generation, 2);
      assert.equal(result.hold.reason, "non-initial-hosting-generation");
      assert.equal(result.hold.observed_head_cid, f.move.cid);
      const after = await f.snapshot();
      assert.deepEqual({ ...after, account_departure_holds: [] }, before);
    },
  );

  await t.test("incoming arrival (missing registration anchor)", async (st) => {
    const f = await fixture(st, { includePlcSign: false });
    await f.db.delete("registration:host-references", f.did);
    const before = await f.snapshot();

    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "missing-registration-anchor");
    assert.equal(result.hold.observed_head_cid, f.move.cid);
    const after = await f.snapshot();
    assert.deepEqual({ ...after, account_departure_holds: [] }, before);
  });

  await t.test(
    "user-signed departure (no Entryway plc-sign release)",
    async (st) => {
      const f = await fixture(st, { includePlcSign: false });
      const before = await f.snapshot();

      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "held");
      assert.equal(result.hold.reason, "unverified-cooperative-release");
      assert.equal(result.hold.observed_head_cid, f.move.cid);
      const after = await f.snapshot();
      assert.deepEqual({ ...after, account_departure_holds: [] }, before);
    },
  );
});

test("transient PLC and PDS outages surface as pending in reconcile without mutating authority or leaving stuck claims", async (t) => {
  await t.test("PLC 503 CustodyEvidenceUnavailable", async (st) => {
    const f = await fixture(st);
    f.setPlcReply(() => {
      throw new plc.PlcClientError(
        503,
        { message: "Service Unavailable" },
        "PLC temporarily unavailable",
      );
    });
    const before = await f.snapshot();

    const results = await f.accounts.reconcile();
    assert.deepEqual(results, [
      {
        id: `departure:${f.did}`,
        status: "pending",
        error: "CustodyEvidenceUnavailable",
      },
    ]);
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await f.db.read("operation_admissions"), []);

    // Recovery on the next reconcile succeeds cleanly.
    f.setPlcReply(() => [...f.managedHistory, f.move]);
    const recovered = await f.accounts.reconcile();
    assert.deepEqual(recovered, [
      { id: `departure:${f.did}`, status: "complete" },
    ]);
    assert.equal((await f.db.read("accounts"))[0].status, "departed");
  });

  await t.test("source PDS 503 outage", async (st) => {
    const f = await fixture(st);
    f.setPdsReply(() =>
      Response.json({ error: "UpstreamUnavailable" }, { status: 503 }),
    );
    const before = await f.snapshot();

    const results = await f.accounts.reconcile();
    assert.deepEqual(results, [
      {
        id: `departure:${f.did}`,
        status: "pending",
        error: "UpstreamUnavailable",
      },
    ]);
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await f.db.read("operation_admissions"), []);
  });
});

for (const [label, extra] of [
  ["top-level password", { password: "leaked-password" }],
  ["top-level accessJwt", { accessJwt: "eyJ.leaked.jwt" }],
  [
    "nested privateKey in relatedRecords",
    { relatedRecords: [{ privateKey: "leaked-key" }] },
  ],
]) {
  test(`credential-bearing source PDS getAccountInfo response (${label}) is rejected fail-closed`, async (t) => {
    const f = await fixture(t);
    f.setPdsReply(() =>
      Response.json({
        did: f.did,
        handle: "account.example.test",
        indexedAt: at,
        deactivatedAt,
        ...extra,
      }),
    );
    const before = await f.snapshot();

    await assert.rejects(f.accounts.observeDeparture(f.did), (error) => {
      assert.equal(error.code, "AccountUnavailable");
      assert.ok(
        !error.message.includes(source.adminPassword),
        "error must not leak admin password",
      );
      return true;
    });
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await f.db.read("operation_admissions"), []);
  });
}

test("deactivated account with deleteAfter settles cleanly and strips deleteAfter", async (t) => {
  const f = await fixture(t, { status: "deactivated" });
  const [beforeAccount] = await f.db.read("accounts");
  assert.equal(beforeAccount.status, "deactivated");
  assert.equal(
    JSON.parse(beforeAccount.data).deleteAfter,
    "2027-01-01T00:00:00.000Z",
  );
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), [
    f.did,
  ]);

  const result = await f.accounts.observeDeparture(f.did);
  assert.equal(result.kind, "applied");
  assert.equal(result.record.did, f.did);
  assert.equal(result.record.hosting_generation, 1);
  assert.equal(result.record.move_cid, f.move.cid);
  assert.equal(result.record.inactive_deactivated_at, deactivatedAt);

  const [afterAccount] = await f.db.read("accounts");
  const afterPayload = JSON.parse(afterAccount.data);
  assert.equal(afterAccount.status, "departed");
  assert.equal(afterPayload.status, "departed");
  assert.equal("deleteAfter" in afterPayload, false);
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
  assert.deepEqual(await f.accounts.observeDeparture(f.did), {
    kind: "already-settled",
    record: result.record,
  });
});

for (const [label, reply] of [
  [
    "mismatched did",
    () =>
      Response.json({
        did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        handle: "account.example.test",
        indexedAt: at,
        deactivatedAt,
      }),
  ],
  [
    "offset-less deactivatedAt",
    (did) =>
      Response.json({
        did,
        handle: "account.example.test",
        indexedAt: at,
        deactivatedAt: "2026-01-02T04:05:06",
      }),
  ],
  [
    "empty deactivatedAt",
    (did) =>
      Response.json({
        did,
        handle: "account.example.test",
        indexedAt: at,
        deactivatedAt: "",
      }),
  ],
]) {
  test(`invalid source PDS getAccountInfo response (${label}) is rejected fail-closed`, async (t) => {
    const f = await fixture(t);
    f.setPdsReply(() => reply(f.did));
    const before = await f.snapshot();

    await assert.rejects(f.accounts.observeDeparture(f.did), (error) => {
      assert.equal(error.code, "AccountUnavailable");
      assert.equal(error.status, 502);
      assert.ok(
        !error.message.includes(source.adminPassword),
        "error must not leak admin password",
      );
      return true;
    });
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(await f.db.read("operation_admissions"), []);
  });
}

test("active account whose PLC head has not moved and source PDS stays active skips pre-sign observation reads and writes no hold", async (t) => {
  const f = await fixture(t);
  f.setPlcReply(() => [...f.managedHistory]);
  f.setPdsReply(() =>
    Response.json({
      did: f.did,
      handle: "account.example.test",
      indexedAt: at,
    }),
  );
  const before = await f.snapshot();
  const readTables = [];
  const originalRead = f.db.read;
  f.db.read = (table, options) => {
    readTables.push(table);
    return originalRead(table, options);
  };
  try {
    const result = await f.accounts.observeDeparture(f.did);
    assert.deepEqual(result, { kind: "unqualified" });
  } finally {
    f.db.read = originalRead;
  }
  assert.equal(f.plcCalls.length, 1);
  assert.equal(f.pdsCalls.length, 1);
  assert.ok(
    !readTables.includes("custody_observations"),
    `expected deferred pre-sign observation read to be skipped, saw tables: ${readTables.join(", ")}`,
  );
  assert.deepEqual(await f.snapshot(), before);
});

test("account without a plc-sign operation is not nominated by listCooperativeDepartureCandidates", async (t) => {
  const f = await fixture(t, { includePlcSign: false });
  const before = await f.snapshot();

  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
  assert.deepEqual(await f.accounts.reconcile(), []);
  assert.equal(f.plcCalls.length, 0);
  assert.equal(f.pdsCalls.length, 0);
  assert.deepEqual(await f.snapshot(), before);
});

test("unfinished hold operation after crash is nominated and completed on retry without stranding unrelated hosts", async (t) => {
  const f = await fixture(t);
  f.setPdsReply(() =>
    Response.json({
      did: f.did,
      handle: "account.example.test",
      indexedAt: at,
    }),
  );

  const initial = await f.accounts.observeDeparture(f.did);
  assert.equal(initial.kind, "held");
  const holdOpId = initial.hold.operation_id;

  // Simulate worker crash after recordHold committed before accountStep completed.
  await f.db.transact(async () => {
    await f.db.update(
      "authority_operations",
      { state: "running", pending: false, lease_expires_at: 0 },
      eq(f.db.tables.authority_operations.id, holdOpId),
    );
    await f.db.insert("operation_admissions", {
      resource: f.did,
      operation_id: holdOpId,
    });
  });

  // Unfinished hold operation fails closed on unrelated host proof and stays nominated.
  await assert.rejects(
    f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id)),
    { message: "PdsEnrollmentReferencesUnmapped" },
  );
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), [
    f.did,
  ]);

  // Reconciliation recovers the stranded hold operation without making new PLC/PDS calls.
  const plcCallsBefore = f.plcCalls.length;
  const pdsCallsBefore = f.pdsCalls.length;
  const reconciled = await f.accounts.reconcile();
  assert.deepEqual(
    reconciled.filter((entry) => entry.id === `departure:${f.did}`),
    [{ id: `departure:${f.did}`, status: "held" }],
  );
  assert.equal(f.plcCalls.length, plcCallsBefore);
  assert.equal(f.pdsCalls.length, pdsCallsBefore);

  const [completedOp] = await f.db.read("authority_operations", {
    where: eq(f.db.tables.authority_operations.id, holdOpId),
  });
  assert.equal(completedOp.state, "complete");
  assert.equal(completedOp.pending, false);
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);

  // Unrelated host now decodes cleanly while the source host remains blocked.
  await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
  await assert.rejects(
    f.db.transact(() =>
      assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
    ),
    { message: "PdsEnrollmentReferencesExist" },
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { eq } from "drizzle-orm";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { createProtocolRouting } from "../../dist/src/http/protocol-authentication.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { IN_FLIGHT_MOVE_DEFER_MS } from "../../dist/src/plc/departure-key-policy.js";
import { createOpportunisticDepartureObserver } from "../../dist/src/plc/opportunistic-departure.js";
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
    userRecoveryAtGenesis = false,
    keepUserRecoveryAtMove = false,
    moveSigner = "hot",
    historicalHotInConfig = false,
    historicalOfflineInConfig = false,
    keepHistoricalKeyAtMove = false,
    genesisEndpoint = sourceOrigin,
    includePreMoveVerificationKeyInRotation = false,
    opportunisticDepartureCooldownMs = 60_000,
    opportunisticDepartureClock,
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

  const [
    hot,
    recovery,
    userRecovery,
    historicalHot,
    historicalOffline,
    oldRepo,
    newRotation,
    newRepo,
    kem,
    otherKem,
  ] = await Promise.all([
    Secp256k1Keypair.create({ exportable: true }),
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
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
    ...(historicalHotInConfig
      ? { historicalPlcRotationKeyDids: [historicalHot.did()] }
      : {}),
    ...(historicalOfflineInConfig
      ? { historicalPlcRecoveryKeyDids: [historicalOffline.did()] }
      : {}),
    plcUrl: directoryUrl,
    handleDomains: [".example.test"],
    operationLease: { heartbeatMs: 0 },
  };

  const handle = "account.example.test";
  const genesisRotationKeys = [
    ...(userRecoveryAtGenesis ? [userRecovery.did()] : []),
    recovery.did(),
    hot.did(),
  ];
  const { did, genesis, envelope, anchor } = await createPlcGenesis({
    signingKey: oldRepo.did(),
    rotationKeys: genesisRotationKeys,
    handle,
    pds: genesisEndpoint,
    signer: hot,
    at,
  });
  const predecessor = await plc.signOperation(
    {
      ...facts(genesis),
      prev: anchor.cid,
      rotationKeys: [
        ...(userRecoveryAtGenesis ? [userRecovery.did()] : []),
        ...(includePreMoveVerificationKeyInRotation ? [oldRepo.did()] : []),
        ...(historicalHotInConfig ? [historicalHot.did()] : []),
        ...(historicalOfflineInConfig ? [historicalOffline.did()] : []),
        recovery.did(),
        hot.did(),
      ],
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

  const signerKeypair =
    {
      hot,
      offline: recovery,
      user: userRecovery,
      oldRepo,
      historicalHot,
      historicalOffline,
    }[moveSigner] ?? hot;
  const move = await envelope(
    await plc.signOperation(
      {
        ...facts(predecessor),
        prev: prior.cid,
        rotationKeys: [
          newRotation.did(),
          ...(keepUserRecoveryAtMove ? [userRecovery.did()] : []),
          ...(retainRotationAtMove ? [hot.did()] : []),
          ...(keepHistoricalKeyAtMove && historicalHotInConfig
            ? [historicalHot.did()]
            : []),
          ...(keepHistoricalKeyAtMove && historicalOfflineInConfig
            ? [historicalOffline.did()]
            : []),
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
      signerKeypair,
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
    opportunisticDepartureCooldownMs,
    ...(opportunisticDepartureClock ? { opportunisticDepartureClock } : {}),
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
    oldRepo,
    newRepo,
    userRecoveryDid: userRecovery.did(),
    offlineDid: recovery.did(),
    hotDid: hot.did(),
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

const sourceStillActive = (f) => () =>
  Response.json({
    did: f.did,
    handle: "account.example.test",
    indexedAt: at,
  });

test("reconcile during a cooperative move's timing window defers, then settles once the source PDS deactivates", async (t) => {
  const f = await fixture(t);
  // The tool has just submitted the Entryway-signed operation; the source PDS
  // is not yet deactivated.
  const recentMove = { ...f.move, createdAt: new Date().toISOString() };
  f.setPlcReply(() => [...f.managedHistory, recentMove]);
  f.setPdsReply(sourceStillActive(f));
  const before = await f.snapshot();

  assert.deepEqual(
    (await f.accounts.reconcile()).filter(
      (item) => item.id === `departure:${f.did}`,
    ),
    [
      {
        id: `departure:${f.did}`,
        status: "deferred",
        reason: "source-pds-not-deactivated",
      },
    ],
  );
  assert.equal(await f.accounts.readCurrentDepartureHold(f.did), null);
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), [
    f.did,
  ]);
  const during = await f.snapshot();
  assert.deepEqual(during.accounts, before.accounts);

  // The tool deactivates the source; the next pass settles the departure.
  f.setPdsReply(() =>
    Response.json({
      did: f.did,
      handle: "account.example.test",
      indexedAt: at,
      deactivatedAt,
    }),
  );
  assert.deepEqual(
    (await f.accounts.reconcile()).filter(
      (item) => item.id === `departure:${f.did}`,
    ),
    [{ id: `departure:${f.did}`, status: "complete" }],
  );
  assert.equal((await f.db.read("accounts"))[0].status, "departed");
  assert.ok(await f.accounts.readDeparture(f.did, 1));
  assert.notDeepEqual(before.account_bindings, []);
  assert.deepEqual((await f.snapshot()).account_bindings, []);
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
  assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
});

for (const [label, offsetMs] of [
  ["older than", -IN_FLIGHT_MOVE_DEFER_MS - 60_000],
  ["dated further ahead than", IN_FLIGHT_MOVE_DEFER_MS + 60_000],
]) {
  test(`reconcile holds a cooperative move ${label} the in-flight window whose source PDS is still active`, async (t) => {
    const f = await fixture(t);
    const outsideWindow = {
      ...f.move,
      createdAt: new Date(Date.now() + offsetMs).toISOString(),
    };
    f.setPlcReply(() => [...f.managedHistory, outsideWindow]);
    f.setPdsReply(sourceStillActive(f));

    assert.deepEqual(
      (await f.accounts.reconcile()).filter(
        (item) => item.id === `departure:${f.did}`,
      ),
      [{ id: `departure:${f.did}`, status: "held" }],
    );
    const hold = await f.accounts.readCurrentDepartureHold(f.did);
    assert.equal(hold.reason, "source-pds-not-deactivated");
    assert.equal((await f.db.read("accounts"))[0].status, "active");
    assert.deepEqual(await f.accounts.listCooperativeDepartureCandidates(), []);
  });
}

/** `f.accounts` with every departure check started by a request recorded. */
function recordDepartureChecks(f) {
  const dids = [];
  const pending = [];
  const accounts = {
    ...f.accounts,
    maybeObserveDeparture(did) {
      dids.push(did);
      const check = f.accounts.maybeObserveDeparture(did);
      pending.push(check);
      return check;
    },
  };
  return { accounts, dids, pending };
}

/** Service-token authentication against a directory whose document already
 * names the destination's repository key and host, so only the retained-source
 * lookup can accept the former key. `last()` is the most recent request. */
async function serviceAuthentication(
  f,
  { endpoint = "https://outside.example.test", accounts = f.accounts } = {},
) {
  const serviceDid = "did:web:entryway.example.test";
  f.accounts.plcClient.getDocument = async () =>
    plc.formatDidDoc({
      did: f.did,
      alsoKnownAs: [],
      rotationKeys: [],
      verificationMethods: { atproto: f.newRepo.did() },
      services: endpoint
        ? { atproto_pds: { type: "AtprotoPersonalDataServer", endpoint } }
        : {},
    });
  const routing = await createProtocolRouting({
    app: {},
    db: f.db,
    config: {
      issuer: "https://entryway.example.test",
      serviceDid,
      adminPassword: "admin-password",
    },
    accounts,
    accountAccess: {},
    oauth: { provider: {}, stores: {} },
    legacy: {},
  });
  let lastRequest;
  return {
    last: () => lastRequest,
    nameHost(next) {
      endpoint = next;
    },
    serviceRequest: async (keypair, lxm) => {
      const jwt = await createServiceJwt({
        iss: f.did,
        aud: serviceDid,
        lxm,
        keypair,
      });
      lastRequest = { headers: { authorization: `Bearer ${jwt}` }, body: {} };
      return routing.authenticate(lastRequest, lxm);
    },
  };
}

test("a retained source deactivates its own account with the former repository key only after the DID left the fleet", async (t) => {
  const f = await fixture(t);
  const { serviceRequest, last } = await serviceAuthentication(f);
  const deactivate = "com.atproto.server.deactivateAccount";
  const refused = { status: 401, error: "InvalidToken" };

  // Head on the managed host: the former key is never substituted.
  f.setPlcReply(() => [...f.managedHistory]);
  await assert.rejects(serviceRequest(f.oldRepo, deactivate), refused);

  // Head moved to the destination: only the deactivation verifies, and only
  // with the key of the last operation on the managed host.
  f.setPlcReply(() => [...f.managedHistory, f.move]);
  const account = await serviceRequest(f.oldRepo, deactivate);
  assert.equal(account.did, f.did);
  // The route re-checks this key under the status lock.
  assert.equal(last().auth.retainedSource, f.oldRepo.did());
  assert.equal(last().auth.service, true);
  await assert.rejects(
    serviceRequest(f.oldRepo, "com.atproto.server.getSession"),
    refused,
  );
  await assert.rejects(
    serviceRequest(await Secp256k1Keypair.create(), deactivate),
    refused,
  );
  // The destination's current key still verifies through the normal path.
  assert.equal((await serviceRequest(f.newRepo, deactivate)).did, f.did);
  assert.equal(last().auth.retainedSource, undefined);
  // A departed account never takes the former key.
  assert.equal((await f.accounts.observeDeparture(f.did)).kind, "applied");
  await assert.rejects(serviceRequest(f.oldRepo, deactivate), refused);
});

const outsideFleet = {
  status: 401,
  error: "InvalidToken",
  message: "The DID document does not name a PDS of this Entryway",
};

test("once a DID names an outside PDS its key only deactivates, and a refusal still finds the departure", async (t) => {
  const f = await fixture(t);
  f.setPlcReply(() => [...f.managedHistory, f.move]);
  const checks = recordDepartureChecks(f);
  const { serviceRequest, last } = await serviceAuthentication(f, checks);
  const createAppPassword = "com.atproto.server.createAppPassword";

  const deactivated = await serviceRequest(
    f.newRepo,
    "com.atproto.server.deactivateAccount",
  );
  assert.equal(deactivated.did, f.did);
  assert.equal(last().auth.service, true);
  assert.deepEqual(checks.dids, []);

  await assert.rejects(
    serviceRequest(f.newRepo, "com.atproto.identity.submitPlcOperation"),
    outsideFleet,
  );
  assert.deepEqual(checks.dids, []);

  await assert.rejects(
    serviceRequest(f.newRepo, createAppPassword),
    outsideFleet,
  );
  assert.deepEqual(checks.dids, [f.did]);
  assert.equal((await checks.pending[0]).kind, "applied");
  await assert.rejects(serviceRequest(f.newRepo, createAppPassword), {
    status: 401,
    error: "AccountNotFound",
  });
});

test("a service token needs a DID document that names a host of the fleet", async (t) => {
  const f = await fixture(t);
  // The background check sees an unmoved DID and leaves the account alone.
  f.setPlcReply(() => [...f.managedHistory]);
  const checks = recordDepartureChecks(f);
  const { serviceRequest, nameHost } = await serviceAuthentication(f, checks);
  const getSession = () =>
    serviceRequest(f.newRepo, "com.atproto.server.getSession");

  for (const endpoint of [
    sourceOrigin,
    source.url,
    "https://SOURCE.example.test:443",
    // A managed move names the target before the account row does.
    new URL(unrelated.url).origin,
  ]) {
    nameHost(endpoint);
    assert.equal((await getSession()).did, f.did, endpoint);
  }
  for (const endpoint of [
    `${sourceOrigin}.outside.example.test`,
    `${sourceOrigin}/pds`,
    "http://source.example.test",
    null,
  ]) {
    nameHost(endpoint);
    await assert.rejects(getSession(), outsideFleet, String(endpoint));
  }
  await Promise.all(checks.pending);
});

test("a retained-source deactivation is unavailable while the audit log cannot be read, and refused when the log says otherwise", async (t) => {
  const f = await fixture(t);
  const { serviceRequest } = await serviceAuthentication(f);
  const request = () =>
    serviceRequest(f.oldRepo, "com.atproto.server.deactivateAccount");
  const unavailable = { status: 503, error: "UpstreamUnavailable" };
  const refused = { status: 401, error: "InvalidToken" };

  for (const status of [500, 503, 429, 408])
    await t.test(`directory answers ${status}`, async () => {
      f.setPlcReply(() => {
        throw new plc.PlcClientError(status, {}, "private upstream text");
      });
      await assert.rejects(request(), unavailable);
    });
  await t.test("directory connection fails", async () => {
    f.setPlcReply(() => {
      throw Object.assign(new Error("connect"), {
        cause: { code: "ECONNREFUSED" },
      });
    });
    await assert.rejects(request(), unavailable);
  });
  await t.test("directory does not know the account", async () => {
    f.setPlcReply(() => {
      throw new plc.PlcClientError(404, {}, "DID not registered");
    });
    await assert.rejects(request(), refused);
  });
  await t.test("directory history is invalid", async () => {
    f.setPlcReply(() => [{ not: "an audit entry" }]);
    await assert.rejects(request(), refused);
  });
  await t.test("directory history does not match", async () => {
    f.setPlcReply(() => [...f.managedHistory]);
    await assert.rejects(request(), refused);
  });
  await t.test(
    "the same request is accepted once the log is readable",
    async () => {
      f.setPlcReply(() => [...f.managedHistory, f.move]);
      assert.equal((await request()).did, f.did);
    },
  );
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
    "unrecorded hot-key move (no Entryway plc-sign release)",
    async (st) => {
      const f = await fixture(st, { includePlcSign: false, moveSigner: "hot" });
      const before = await f.snapshot();

      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "held");
      assert.equal(result.hold.reason, "unqualified-departure-signer");
      assert.equal(result.hold.observed_head_cid, f.move.cid);
      const after = await f.snapshot();
      assert.deepEqual({ ...after, account_departure_holds: [] }, before);
    },
  );

  await t.test(
    "operator-offline-key-signed departure stays held (never settles as user-key-signed)",
    async (st) => {
      const f = await fixture(st, {
        includePlcSign: false,
        userRecoveryAtGenesis: true,
        moveSigner: "offline",
      });
      const before = await f.snapshot();

      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "held");
      assert.equal(result.hold.reason, "unqualified-departure-signer");
      assert.equal(result.hold.observed_head_cid, f.move.cid);
      assert.equal(f.pdsCalls.length, 0);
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

test("D-8 Lane (a) verifier: cooperative departure keeping user recovery key settles via observeDeparture and passes reference proof", async (t) => {
  const f = await fixture(t, {
    userRecoveryAtGenesis: true,
    keepUserRecoveryAtMove: true,
    includePlcSign: true,
    moveSigner: "hot",
  });
  const result = await f.accounts.observeDeparture(f.did);
  assert.equal(result.kind, "applied");
  assert.equal(result.record.custody_kind, "cooperative-plc-sign");
  assert.equal(result.record.signer_key, null);
  assert.ok(result.record.signing_operation_id);
  assert.equal((await f.db.read("accounts"))[0].status, "departed");
  assert.deepEqual(await f.db.read("account_bindings"), []);
  await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
  await f.db.transact(() =>
    assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
  );
});

test("D-8 Lane (b) verifier: user-key-signed departure settles atomically on demand, revokes credentials, and is idempotent", async (t) => {
  const f = await fixture(t, {
    userRecoveryAtGenesis: true,
    keepUserRecoveryAtMove: true,
    includePlcSign: false,
    moveSigner: "user",
  });
  const result = await f.accounts.observeDeparture(f.did);
  assert.equal(result.kind, "applied");
  assert.equal(result.record.custody_kind, "user-key-signed");
  assert.equal(result.record.signer_key, f.userRecoveryDid);
  assert.equal(result.record.signing_operation_id, null);
  assert.equal(result.record.signing_event_id, null);
  assert.equal(result.record.pre_sign_observation_id, null);
  assert.equal(f.plcCalls.length, 2);
  assert.equal(f.pdsCalls.length, 1);

  const [account] = await f.db.read("accounts");
  assert.equal(account.status, "departed");
  assert.deepEqual(await f.db.read("account_bindings"), []);
  assert.equal(await f.db.get("legacy:passwords", f.did), null);

  await f.db.transact(() => assertNoPdsHostReferences(f.db, unrelated.id));
  await assert.rejects(
    f.db.transact(() => assertNoPdsHostReferences(f.db, source.id)),
    { message: /^PdsEnrollmentReferencesExist$/ },
  );
  await f.db.transact(() =>
    assertNoPdsHostReferences(f.db, source.id, new Set(["placement"])),
  );

  // Second call returns already-settled with zero additional PLC/PDS calls.
  assert.deepEqual(await f.accounts.observeDeparture(f.did), {
    kind: "already-settled",
    record: result.record,
  });
  assert.equal(f.plcCalls.length, 2);
  assert.equal(f.pdsCalls.length, 1);
});

test("D-8 Lane (b) verifier: partial user-key-signed move and non-initial generation stay held", async (t) => {
  await t.test("source PDS still active holds cleanly", async (st) => {
    const f = await fixture(st, {
      userRecoveryAtGenesis: true,
      includePlcSign: false,
      moveSigner: "user",
    });
    f.setPdsReply(() =>
      Response.json({
        did: f.did,
        handle: "account.example.test",
        indexedAt: at,
      }),
    );
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "source-pds-not-deactivated");
    assert.deepEqual(
      { ...(await f.snapshot()), account_departure_holds: [] },
      before,
    );
  });

  await t.test("hosting_generation > 1 holds cleanly", async (st) => {
    const f = await fixture(st, {
      userRecoveryAtGenesis: true,
      includePlcSign: false,
      moveSigner: "user",
    });
    await f.db.update(
      "accounts",
      { hosting_generation: 2 },
      eq(f.db.tables.accounts.did, f.did),
    );
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "non-initial-hosting-generation");
    assert.deepEqual(
      { ...(await f.snapshot()), account_departure_holds: [] },
      before,
    );
  });
});

test("Option 2A opportunistic auth-path trigger debounces, contains PLC outages, and settles silent user-key-signed exits", async (t) => {
  let now = 1_000_000;
  const f = await fixture(t, {
    userRecoveryAtGenesis: true,
    keepUserRecoveryAtMove: true,
    includePlcSign: false,
    moveSigner: "user",
    opportunisticDepartureCooldownMs: 60_000,
    opportunisticDepartureClock: () => now,
  });

  // 1. Ordinary active account: lock-free probe sees unchanged PLC, writes no
  //    operations or holds, and debounces repeat calls within cooldown.
  f.setPlcReply(() => [...f.managedHistory]);
  const opsBefore = (await f.db.read("authority_operations")).length;
  assert.deepEqual(await f.accounts.maybeObserveDeparture(f.did), {
    kind: "unchanged",
  });
  assert.equal(f.plcCalls.length, 1);
  assert.equal(f.pdsCalls.length, 0);
  assert.equal((await f.db.read("authority_operations")).length, opsBefore);
  assert.deepEqual(await f.accounts.maybeObserveDeparture(f.did), {
    kind: "cooldown",
  });
  assert.equal(f.plcCalls.length, 1);

  // 2. Transient PLC 503 outage after cooldown: triggered automatically by BOTH
  //    Bearer and DPoP protocol authentication without manual maybeObserveDeparture
  //    calls, contained cleanly without throwing or disrupting authentication.
  now += 61_000;
  f.setPlcReply(() => {
    throw new plc.PlcClientError(503, {}, "PLC down");
  });
  const {
    accounts: wrappedAccounts,
    dids: triggeredDids,
    pending: pendingTriggers,
  } = recordDepartureChecks(f);
  const routing = await createProtocolRouting({
    app: {},
    db: f.db,
    config: {
      issuer: "https://entryway.example.test",
      serviceDid: "did:web:entryway.example.test",
      adminPassword: "admin-password",
    },
    accounts: wrappedAccounts,
    accountAccess: {},
    oauth: {
      provider: {
        nextDpopNonce: () => "nonce-1",
        authenticateRequest: async () => ({
          sub: f.did,
          jti: "tok-1",
          aud: source.did,
          scope: "atproto",
          iat: Math.floor(Date.now() / 1000),
        }),
      },
      stores: {
        readToken: async () => ({ data: { did: f.did } }),
      },
    },
    legacy: {
      verifyAccess: async () => ({
        account: { did: f.did },
        scope: "com.atproto.access",
      }),
    },
  });
  const authenticatedBearer = await routing.authenticate(
    {
      headers: {
        authorization: `Bearer ${Buffer.from(JSON.stringify({ typ: "at+jwt" })).toString("base64url")}.e30.sig`,
      },
      body: {},
    },
    "com.atproto.server.getSession",
  );
  assert.equal(authenticatedBearer.did, f.did);
  assert.deepEqual(triggeredDids, [f.did]);
  assert.deepEqual(await pendingTriggers.shift(), { kind: "error-contained" });
  assert.equal(f.plcCalls.length, 2);

  // DPoP authentication branch also triggers maybeObserveDeparture automatically.
  now += 61_000;
  const authenticatedDpop = await routing.authenticate(
    {
      method: "GET",
      originalUrl: "/xrpc/com.atproto.server.getSession",
      headers: { authorization: "DPoP dpop-token" },
      res: { set() {} },
      body: {},
    },
    "com.atproto.server.getSession",
  );
  assert.equal(authenticatedDpop.did, f.did);
  assert.deepEqual(triggeredDids, [f.did, f.did]);
  assert.deepEqual(await pendingTriggers.shift(), { kind: "error-contained" });
  assert.equal(f.plcCalls.length, 3);
  assert.equal((await f.db.read("accounts"))[0].status, "active");

  // deactivateAccount does not trigger opportunistic departure before deactivation runs.
  now += 61_000;
  await routing.authenticate(
    {
      headers: {
        authorization: `Bearer ${Buffer.from(JSON.stringify({ typ: "at+jwt" })).toString("base64url")}.e30.sig`,
      },
      body: {},
    },
    "com.atproto.server.deactivateAccount",
  );
  assert.equal(triggeredDids.length, 2);

  // 3. Silent user-key-signed departure detected after cooldown settles atomically.
  now += 61_000;
  f.setPlcReply(() => [...f.managedHistory, f.move]);
  const settled = await f.accounts.maybeObserveDeparture(f.did);
  assert.equal(settled.kind, "applied");
  assert.equal(settled.record.custody_kind, "user-key-signed");
  assert.equal(settled.record.signer_key, f.userRecoveryDid);
  assert.equal((await f.db.read("accounts"))[0].status, "departed");
});

test("historical managed PLC keys from config are excluded as user signers and forbidden in post-move rotationKeys", async (t) => {
  await t.test("historical hot key signing move is held", async (st) => {
    const f = await fixture(st, {
      includePlcSign: false,
      historicalHotInConfig: true,
      moveSigner: "historicalHot",
    });
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "unqualified-departure-signer");
    assert.deepEqual(
      { ...(await f.snapshot()), account_departure_holds: [] },
      before,
    );
  });

  await t.test("historical offline key signing move is held", async (st) => {
    const f = await fixture(st, {
      includePlcSign: false,
      historicalOfflineInConfig: true,
      moveSigner: "historicalOffline",
    });
    const before = await f.snapshot();
    const result = await f.accounts.observeDeparture(f.did);
    assert.equal(result.kind, "held");
    assert.equal(result.hold.reason, "unqualified-departure-signer");
    assert.deepEqual(
      { ...(await f.snapshot()), account_departure_holds: [] },
      before,
    );
  });

  await t.test(
    "cooperative move retaining historical offline key is held",
    async (st) => {
      const f = await fixture(st, {
        includePlcSign: true,
        historicalOfflineInConfig: true,
        keepHistoricalKeyAtMove: true,
        moveSigner: "hot",
      });
      const before = await f.snapshot();
      const result = await f.accounts.observeDeparture(f.did);
      assert.equal(result.kind, "held");
      assert.equal(result.hold.reason, "departure-evidence-unqualified");
      assert.deepEqual(
        { ...(await f.snapshot()), account_departure_holds: [] },
        before,
      );
    },
  );

  await t.test(
    "createAccounts fails closed on non-array or malformed historical PLC key config",
    async (st) => {
      const configuration = await testDatabaseConfiguration();
      const db = await openDatabase(configuration);
      st.after(() => db.close());
      const seeded = await seedRegistry(db, [source]);
      const hot = await Secp256k1Keypair.create({ exportable: true });
      const recovery = await Secp256k1Keypair.create();
      const baseConfig = {
        plcRecoveryKeyDid: recovery.did(),
        plcRotationKeyHex: Buffer.from(await hot.export()).toString("hex"),
        plcUrl: directoryUrl,
        handleDomains: [".example.test"],
        operationLease: { heartbeatMs: 0 },
      };
      for (const override of [
        { historicalPlcRotationKeyDids: "not-an-array" },
        { historicalPlcRecoveryKeyDids: { bad: true } },
        { historicalPlcRotationKeyDids: ["not-a-did-key"] },
        { historicalPlcRecoveryKeyDids: ["not-a-did-key"] },
      ]) {
        await assert.rejects(
          createAccounts({
            db,
            config: { ...baseConfig, ...override },
            placement: seeded.placement(db),
            registryVerifier: seeded.verifier,
          }),
          { code: "InvalidPlcConfiguration" },
        );
      }
    },
  );
});

test("opportunistic departure observer enforces maxInFlight cap, cleans up inFlight on sync throw, and handles backward clock steps", async () => {
  const didA = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const didB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const didC = "did:plc:cccccccccccccccccccccccc";
  const deferred = () => {
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  // 1. maxInFlight cap + deduplication of already-in-flight DID.
  const gates = new Map([
    [didA, deferred()],
    [didB, deferred()],
    [didC, deferred()],
  ]);
  let now = 1_000_000;
  let queryCalls = 0;
  const observer = createOpportunisticDepartureObserver({
    queries: {
      readActiveManagedPlcEndpoint: (did) => {
        queryCalls += 1;
        return gates.get(did).promise;
      },
    },
    plcClient: {},
    observeDeparture: async () => ({ kind: "unqualified" }),
    cooldownMs: 60_000,
    maxInFlight: 2,
    now: () => now,
  });

  const pendingA = observer(didA);
  const pendingA2 = observer(didA);
  assert.strictEqual(pendingA, pendingA2);
  const pendingB = observer(didB);
  assert.deepEqual(await observer(didC), { kind: "saturated" });

  gates.get(didA).resolve(null);
  assert.deepEqual(await pendingA, { kind: "skipped" });

  // Once a slot frees up, didC can run immediately (was not put in cooldown).
  const pendingC = observer(didC);
  gates.get(didB).resolve(null);
  gates.get(didC).resolve(null);
  assert.deepEqual(await pendingB, { kind: "skipped" });
  assert.deepEqual(await pendingC, { kind: "skipped" });
  assert.equal(queryCalls, 3);

  // 2. Backward clock step does not wedge the DID in cooldown.
  now -= 10_000;
  gates.set(didA, deferred());
  const backwardRun = observer(didA);
  gates.get(didA).resolve(null);
  assert.deepEqual(await backwardRun, { kind: "skipped" });
  assert.equal(queryCalls, 4);

  // 3. Synchronous throw inside queries cleans up inFlight and never leaks capacity.
  let syncCalls = 0;
  let syncNow = 2_000_000;
  const syncObserver = createOpportunisticDepartureObserver({
    queries: {
      readActiveManagedPlcEndpoint: () => {
        syncCalls += 1;
        if (syncCalls === 1) throw new Error("sync boom");
        return Promise.resolve(null);
      },
    },
    plcClient: {},
    observeDeparture: async () => ({ kind: "unqualified" }),
    cooldownMs: 60_000,
    maxInFlight: 1,
    now: () => syncNow,
  });

  assert.deepEqual(await syncObserver(didA), { kind: "error-contained" });
  // Capacity slot was released (another DID is not saturated).
  assert.deepEqual(await syncObserver(didB), { kind: "skipped" });
  // After cooldown, didA runs fresh rather than returning a leaked inFlight promise.
  syncNow += 61_000;
  assert.deepEqual(await syncObserver(didA), { kind: "skipped" });
  assert.equal(syncCalls, 3);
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

test("legacy trailing-slash PDS endpoint in PLC documents is recognized as unchanged and settles cleanly on departure", async (t) => {
  let now = 1_700_000_000_000;
  const f = await fixture(t, {
    genesisEndpoint: source.url, // https://source.example.test/
    userRecoveryAtGenesis: true,
    keepUserRecoveryAtMove: true,
    includePlcSign: false,
    moveSigner: "user",
    opportunisticDepartureCooldownMs: 60_000,
    opportunisticDepartureClock: () => now,
  });

  // Unchanged PLC with trailing slash must NOT persist an unqualified-plc-lineage hold.
  f.setPlcReply(() => [...f.managedHistory]);
  assert.deepEqual(await f.accounts.maybeObserveDeparture(f.did), {
    kind: "unchanged",
  });
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
  assert.equal((await f.db.read("accounts"))[0].status, "active");

  // Real departure from trailing-slash genesis settles cleanly to departed.
  now += 61_000;
  f.setPlcReply(() => [...f.managedHistory, f.move]);
  const settled = await f.accounts.maybeObserveDeparture(f.did);
  assert.equal(settled.kind, "applied");
  assert.equal(settled.record.custody_kind, "user-key-signed");
  assert.equal((await f.db.read("accounts"))[0].status, "departed");
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
});

test("opportunistic auth-path trigger defers transient source-pds-not-deactivated without persisting a sticky hold", async (t) => {
  let now = 1_700_000_000_000;
  const f = await fixture(t, {
    userRecoveryAtGenesis: true,
    keepUserRecoveryAtMove: true,
    includePlcSign: false,
    moveSigner: "user",
    opportunisticDepartureCooldownMs: 60_000,
    opportunisticDepartureClock: () => now,
  });

  // Mid-move timing window: PLC moved away, source PDS is still active.
  f.setPdsReply(() =>
    Response.json({
      did: f.did,
      handle: "account.example.test",
      indexedAt: at,
    }),
  );
  const midMove = await f.accounts.maybeObserveDeparture(f.did);
  assert.equal(midMove.kind, "deferred");
  assert.equal(midMove.reason, "source-pds-not-deactivated");
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
  assert.equal((await f.db.read("accounts"))[0].status, "active");

  // Once the source PDS finishes deactivating, settlement succeeds cleanly.
  now += 61_000;
  f.setPdsReply(() =>
    Response.json({
      did: f.did,
      handle: "account.example.test",
      indexedAt: at,
      deactivatedAt,
    }),
  );
  const settled = await f.accounts.maybeObserveDeparture(f.did);
  assert.equal(settled.kind, "applied");
  assert.equal((await f.db.read("accounts"))[0].status, "departed");
  assert.deepEqual(await f.db.read("account_departure_holds"), []);
});

test("move signed by a pre-move verification key listed in rotationKeys is excluded as a user signer and held", async (t) => {
  const f = await fixture(t, {
    includePlcSign: false,
    includePreMoveVerificationKeyInRotation: true,
    moveSigner: "oldRepo",
  });
  const before = await f.snapshot();
  const result = await f.accounts.observeDeparture(f.did);
  assert.equal(result.kind, "held");
  assert.equal(result.hold.reason, "unqualified-departure-signer");
  assert.equal(f.pdsCalls.length, 0);
  assert.deepEqual(
    { ...(await f.snapshot()), account_departure_holds: [] },
    before,
  );
});

import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
} from "../../dist/src/authentication/password-crypto.mjs";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createAuthorityPhase } from "../../dist/src/database/drizzle/authority-phase.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createPdsKeyRotationStore } from "../../dist/src/database/drizzle/pds-key-rotation.js";
import { createPdsImportStore } from "../../dist/src/database/drizzle/pds-import.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { PdsImportError } from "../../dist/src/database/pds-import.port.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import {
  createAdminOperations,
  mapAdminHttpError,
} from "../../dist/src/features/admin/operations.js";
import { HttpError } from "../../dist/src/http/http-error.mjs";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const CREATED_AT = "2026-01-01T00:00:00.000Z";
const CONFIRMED_AT = "2026-01-02T03:04:05.000Z";

function plcDid(seed) {
  let value = seed;
  let suffix = "";
  for (let i = 0; i < 24; i += 1) {
    suffix = BASE32_ALPHABET[value & 31] + suffix;
    value = Math.floor(value / 32);
  }
  return `did:plc:${suffix}`;
}

function makeAccount(seed, overrides = {}) {
  return {
    did: plcDid(seed),
    handle: `user-${seed}.example.test`,
    email: `user-${seed}@example.test`,
    emailConfirmedAt: CONFIRMED_AT,
    status: "active",
    createdAt: CREATED_AT,
    ...overrides,
  };
}

async function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-pds-import-"));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const registry = createPdsRegistry(db, keys, () => trust);
  const checks = createPdsOutboundCheckStore(
    db,
    () => trust,
    () => "policy",
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const health = createPdsHealthStore(db);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => trust,
    () => "policy",
  );
  const authorityPhase = createAuthorityPhase(db, lifecycle, async () => {});
  const accountStorage = createAccountStorage(db, async () => true);
  const importStore = createPdsImportStore(db, accountStorage);
  const rotations = createPdsKeyRotationStore(db, keys);
  // An import cannot complete until a rotation key is stored for its host.
  const storeRotationKey = async (hostId) => {
    const pair = await Secp256k1Keypair.create({ exportable: true });
    return rotations.setKey(
      hostId,
      {
        privateKeyHex: Buffer.from(await pair.export()).toString("hex"),
        publicKey: pair.did(),
      },
      null,
    );
  };
  return {
    rotations,
    storeRotationKey,
    db,
    registry,
    checks,
    enrollment,
    authorityPhase,
    importStore,
    accountStorage,
  };
}

async function stageAndPassCheck(fixture, hostId, order = 1) {
  const outboundPassword = randomBytes(32).toString("base64url");
  const inboundToken = randomBytes(32).toString("base64url");
  await fixture.registry.stageHostWithCredentials(
    {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example.test`,
        publicUrl: `https://${hostId}.example.test/`,
        internalUrl: `https://${hostId}-internal.example.test/`,
        order,
      },
      credentials: { outboundPassword, inboundToken },
    },
    0,
    `stage-${hostId}`,
  );
  const attempt = await fixture.checks.begin(hostId, 1);
  const receipt = await fixture.checks.complete(hostId, 1, attempt.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  return { receipt, outboundPassword, inboundToken };
}

async function enrollExistingStockHost(
  fixture,
  {
    hostId = "host-a",
    order = 1,
    exportDigest = DIGEST_A,
    expectedAccountCount,
    trustUnconfirmedEmails,
  },
) {
  const { receipt, outboundPassword, inboundToken } = await stageAndPassCheck(
    fixture,
    hostId,
    order,
  );
  const attestInput = {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: `attest-${hostId}`,
    onboardingMode: "existing-stock",
    exportDigest,
    expectedAccountCount,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
    ...(trustUnconfirmedEmails === undefined ? {} : { trustUnconfirmedEmails }),
  };
  const attestation = await fixture.enrollment.attest(hostId, attestInput);
  await fixture.enrollment.associate(hostId, {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: `associate-${hostId}`,
  });
  return { outboundPassword, inboundToken };
}

function assertNoSensitiveLeak(error, sensitiveValues) {
  const serialized = JSON.stringify({
    message: error?.message,
    code: error?.code,
    conflicts: error?.conflicts,
  });
  for (const secret of sensitiveValues) {
    assert.equal(
      serialized.includes(secret),
      false,
      "error output must not leak raw emails, handles, or credentials",
    );
  }
}

async function readAuthorityTables(db) {
  const [accounts, emailClaims, handleClaims, users, bindings, importItems] =
    await Promise.all([
      db.read("accounts"),
      db.read("email_claims"),
      db.read("handle_claims"),
      db.read("user"),
      db.read("account_bindings"),
      db.read("pds_host_import_items"),
    ]);
  return {
    accounts,
    emailClaims,
    handleClaims,
    users,
    bindings,
    importItems,
  };
}

test("1. happy path (trustUnconfirmedEmails: false): dryRun, single, shared-email, deactivated, unconfirmed, status, and complete", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore, accountStorage } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-a",
    exportDigest: DIGEST_A,
    expectedAccountCount: 5,
  });

  assert.deepEqual(await importStore.status("host-a"), {
    session: null,
    counts: {
      imported: 0,
      confirmed: 0,
      unconfirmed: 0,
      bound: 0,
      unbound: 0,
    },
  });

  const session = await importStore.start("host-a", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 5,
    commandKey: "start-happy",
  });
  assert.equal(session.hostId, "host-a");
  assert.equal(session.revision, 1);
  assert.equal(session.expectedCount, 5);
  assert.equal(session.importedCount, 0);
  assert.equal(session.trustUnconfirmedEmails, false);
  assert.equal(session.state, "open");
  assert.equal(session.completedAt, null);

  const single = makeAccount(1, {
    handle: "Single.Example.Test",
    email: "Single@Example.Test",
  });
  const sharedOne = makeAccount(2, {
    handle: "shared-one.example.test",
    email: "shared@example.test",
  });
  const sharedTwo = makeAccount(3, {
    handle: "shared-two.example.test",
    email: "SHARED@example.test",
  });
  const deactivated = makeAccount(4, {
    handle: "deactivated.example.test",
    email: "deactivated@example.test",
    status: "deactivated",
  });
  const unconfirmed = makeAccount(5, {
    handle: "unconfirmed.example.test",
    email: "unconfirmed@example.test",
    emailConfirmedAt: null,
  });
  const batch = [single, sharedOne, sharedTwo, deactivated, unconfirmed];

  const dryRun = await importStore.importBatch("host-a", {
    importId: session.id,
    dryRun: true,
    accounts: batch,
  });
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.importedCount, 0);
  assert.deepEqual(dryRun.results, [
    {
      index: 0,
      did: single.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 1,
      did: sharedOne.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 2,
      did: sharedTwo.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 3,
      did: deactivated.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 4,
      did: unconfirmed.did,
      outcome: "imported",
      emailConfirmed: false,
      browserBound: false,
      errorCode: null,
    },
  ]);

  const afterDryRun = await readAuthorityTables(db);
  assert.equal(afterDryRun.accounts.length, 0);
  assert.equal(afterDryRun.emailClaims.length, 0);
  assert.equal(afterDryRun.handleClaims.length, 0);
  assert.equal(afterDryRun.users.length, 0);
  assert.equal(afterDryRun.bindings.length, 0);
  assert.equal(afterDryRun.importItems.length, 0);
  assert.equal((await importStore.status("host-a")).session?.importedCount, 0);

  const live = await importStore.importBatch("host-a", {
    importId: session.id,
    dryRun: false,
    accounts: batch,
  });
  assert.equal(live.dryRun, false);
  assert.equal(live.importedCount, 5);
  assert.deepEqual(live.results, dryRun.results);

  const tables = await readAuthorityTables(db);
  assert.equal(tables.accounts.length, 5);
  assert.equal(tables.emailClaims.length, 5);
  assert.equal(tables.handleClaims.length, 5);
  // 3 distinct bound emails: single, shared, deactivated; unconfirmed creates NO user
  assert.equal(tables.users.length, 3);
  // 4 bound accounts; unconfirmed creates NO account_bindings row
  assert.equal(tables.bindings.length, 4);
  assert.equal(tables.importItems.length, 5);

  const byDid = new Map(tables.accounts.map((row) => [row.did, row]));
  const singleAccount = byDid.get(single.did);
  assert.ok(singleAccount);
  assert.equal(singleAccount.hosting_generation, 1);
  assert.equal(singleAccount.status, "active");
  assert.deepEqual(JSON.parse(singleAccount.data), {
    did: single.did,
    email: "single@example.test",
    emailVerified: true,
    handle: "single.example.test",
    pdsId: "host-a",
    pdsUrl: "https://host-a.example.test/",
    pdsRevision: 1,
    status: "active",
    createdAt: CREATED_AT,
    importedFromHost: true,
  });

  const deactivatedAccount = byDid.get(deactivated.did);
  assert.ok(deactivatedAccount);
  assert.equal(deactivatedAccount.status, "deactivated");
  assert.equal(JSON.parse(deactivatedAccount.data).status, "deactivated");

  const unconfirmedAccount = byDid.get(unconfirmed.did);
  assert.ok(unconfirmedAccount);
  assert.equal(JSON.parse(unconfirmedAccount.data).emailVerified, false);
  assert.equal(
    tables.users.some((u) => u.email.toLowerCase() === unconfirmed.email),
    false,
  );
  assert.equal(
    tables.bindings.some((b) => b.did === unconfirmed.did),
    false,
  );
  const unconfirmedItem = tables.importItems.find(
    (item) => item.did === unconfirmed.did,
  );
  assert.ok(unconfirmedItem);
  assert.equal(unconfirmedItem.email_confirmed, false);
  assert.equal(unconfirmedItem.browser_bound, false);
  assert.equal(unconfirmedItem.outcome, "imported");

  const sharedUsers = tables.users.filter(
    (u) => u.email.toLowerCase() === "shared@example.test",
  );
  assert.equal(sharedUsers.length, 1);
  const sharedUser = sharedUsers[0];
  assert.equal(sharedUser.emailVerified, true);
  const sharedBindings = tables.bindings.filter(
    (b) => b.user_id === sharedUser.id,
  );
  assert.deepEqual(
    sharedBindings.map((b) => b.did).sort(),
    [sharedOne.did, sharedTwo.did].sort(),
  );
  const boundAccounts = await accountStorage.listBoundAccounts(sharedUser.id);
  assert.deepEqual(
    boundAccounts.map((a) => a.did).sort(),
    [sharedOne.did, sharedTwo.did].sort(),
  );

  const midStatus = await importStore.status("host-a");
  assert.equal(midStatus.session?.state, "open");
  assert.equal(midStatus.session?.importedCount, 5);
  assert.deepEqual(midStatus.counts, {
    imported: 5,
    confirmed: 4,
    unconfirmed: 1,
    bound: 4,
    unbound: 1,
  });

  await fixture.storeRotationKey("host-a");
  const completed = await importStore.complete("host-a", {
    importId: session.id,
    commandKey: "complete-happy",
  });
  assert.equal(completed.state, "completed");
  assert.equal(typeof completed.completedAt, "number");
  assert.deepEqual(
    await importStore.complete("host-a", {
      importId: session.id,
      commandKey: "complete-happy",
    }),
    completed,
  );
  await assert.rejects(
    importStore.complete("host-a", {
      importId: session.id,
      commandKey: "complete-different-key",
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );

  const [hostRow] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, "host-a"),
  });
  assert.equal(hostRow.import_state, "complete");
  const finalStatus = await importStore.status("host-a");
  assert.equal(finalStatus.session?.state, "completed");
  assert.deepEqual(finalStatus.counts, midStatus.counts);

  // Completing opened the PLC key rotation: one pending item for each imported
  // account, and replaying the command added none.
  const rotationItems = await db.read("pds_host_key_rotation_items");
  assert.deepEqual(
    rotationItems.map((item) => [item.did, item.state]).sort(),
    batch.map((account) => [account.did, "pending"]).sort(),
  );
  assert.equal((await db.read("pds_host_key_rotations")).length, 1);
});

test("2. opt-in path (trustUnconfirmedEmails: true): unconfirmed account creates user and account_bindings while keeping accounts.data.emailVerified false", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore, accountStorage } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-opt-in",
    exportDigest: DIGEST_B,
    expectedAccountCount: 1,
    trustUnconfirmedEmails: true,
  });

  const session = await importStore.start("host-opt-in", {
    revision: 1,
    exportDigest: DIGEST_B,
    expectedAccountCount: 1,
    trustUnconfirmedEmails: true,
    commandKey: "start-opt-in",
  });
  assert.equal(session.trustUnconfirmedEmails, true);

  const unconfirmed = makeAccount(10, {
    handle: "optin-unconfirmed.example.test",
    email: "optin-unconfirmed@example.test",
    emailConfirmedAt: null,
  });
  const batchResult = await importStore.importBatch("host-opt-in", {
    importId: session.id,
    dryRun: false,
    accounts: [unconfirmed],
  });
  assert.equal(batchResult.importedCount, 1);
  assert.deepEqual(batchResult.results, [
    {
      index: 0,
      did: unconfirmed.did,
      outcome: "imported",
      emailConfirmed: false,
      browserBound: true,
      errorCode: null,
    },
  ]);

  const tables = await readAuthorityTables(db);
  assert.equal(tables.accounts.length, 1);
  assert.equal(JSON.parse(tables.accounts[0].data).emailVerified, false);
  assert.equal(tables.users.length, 1);
  assert.equal(tables.users[0].emailVerified, true);
  assert.equal(tables.bindings.length, 1);
  assert.equal(tables.bindings[0].did, unconfirmed.did);
  assert.equal(tables.bindings[0].user_id, tables.users[0].id);
  assert.equal(tables.importItems[0].email_confirmed, false);
  assert.equal(tables.importItems[0].browser_bound, true);

  const bound = await accountStorage.listBoundAccounts(tables.users[0].id);
  assert.deepEqual(
    bound.map((row) => row.did),
    [unconfirmed.did],
  );

  const status = await importStore.status("host-opt-in");
  assert.deepEqual(status.counts, {
    imported: 1,
    confirmed: 0,
    unconfirmed: 1,
    bound: 1,
    unbound: 0,
  });
  await fixture.storeRotationKey("host-opt-in");
  await importStore.complete("host-opt-in", {
    importId: session.id,
    commandKey: "complete-opt-in",
  });
  const [hostRow] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, "host-opt-in"),
  });
  assert.equal(hostRow.import_state, "complete");
});

test("3. idempotency & payload mismatch: start replay/conflict, batch replay already-imported, and PdsImportPayloadMismatch", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-idem",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    trustUnconfirmedEmails: false,
  });

  const session = await importStore.start("host-idem", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    trustUnconfirmedEmails: false,
    commandKey: "start-key",
  });
  assert.deepEqual(
    await importStore.start("host-idem", {
      revision: 1,
      exportDigest: DIGEST_A,
      expectedAccountCount: 2,
      commandKey: "start-key",
    }),
    session,
  );
  await assert.rejects(
    importStore.start("host-idem", {
      revision: 1,
      exportDigest: DIGEST_B,
      expectedAccountCount: 2,
      commandKey: "start-key",
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );
  await assert.rejects(
    importStore.start("host-idem", {
      revision: 1,
      exportDigest: DIGEST_A,
      expectedAccountCount: 2,
      commandKey: "second-open-key",
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );

  const account1 = makeAccount(20, {
    handle: "idem-one.example.test",
    email: "idem-one@example.test",
  });
  const firstRun = await importStore.importBatch("host-idem", {
    importId: session.id,
    dryRun: false,
    accounts: [account1],
  });
  assert.equal(firstRun.importedCount, 1);

  // Re-submitting identical metadata (case/whitespace differences normalize identically)
  const replay = await importStore.importBatch("host-idem", {
    importId: session.id,
    dryRun: false,
    accounts: [
      {
        ...account1,
        handle: "  IDEM-ONE.Example.Test ",
        email: " Idem-One@EXAMPLE.test ",
      },
    ],
  });
  assert.equal(replay.importedCount, 0);
  assert.deepEqual(replay.results, [
    {
      index: 0,
      did: account1.did,
      outcome: "already-imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
  ]);
  assert.equal(
    (await importStore.status("host-idem")).session?.importedCount,
    1,
  );

  const mutations = [
    { label: "handle", patch: { handle: "changed-handle.example.test" } },
    { label: "email", patch: { email: "changed-email@example.test" } },
    { label: "confirmation", patch: { emailConfirmedAt: null } },
    { label: "status", patch: { status: "deactivated" } },
  ];
  for (const { label, patch } of mutations) {
    const mutated = { ...account1, ...patch };
    const dryMismatch = await importStore.importBatch("host-idem", {
      importId: session.id,
      dryRun: true,
      accounts: [mutated],
    });
    assert.equal(
      dryMismatch.results[0].errorCode,
      "PdsImportPayloadMismatch",
      `expected dryRun mismatch for ${label}`,
    );
    await assert.rejects(
      importStore.importBatch("host-idem", {
        importId: session.id,
        dryRun: false,
        accounts: [mutated],
      }),
      (err) => {
        assert.ok(err instanceof PdsImportError);
        assert.equal(err.code, "PdsImportBatchConflict");
        assert.deepEqual(err.conflicts, [
          { index: 0, did: account1.did, code: "PdsImportPayloadMismatch" },
        ]);
        assertNoSensitiveLeak(err, [
          account1.email,
          mutated.email,
          account1.handle,
          mutated.handle,
        ]);
        return true;
      },
    );
  }
  assert.equal((await db.read("accounts")).length, 1);
});

test("4. fail-closed conflicts, atomic batch rollback, count overflow, digest mismatch, incomplete, and cancel rules", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;

  const { outboundPassword, inboundToken } = await enrollExistingStockHost(
    fixture,
    {
      hostId: "host-fail",
      exportDigest: DIGEST_A,
      expectedAccountCount: 2,
      trustUnconfirmedEmails: false,
    },
  );

  // Digest / expectedCount / trustUnconfirmedEmails mismatches on start
  for (const badStart of [
    {
      revision: 1,
      exportDigest: DIGEST_B,
      expectedAccountCount: 2,
      trustUnconfirmedEmails: false,
      commandKey: "bad-digest",
    },
    {
      revision: 1,
      exportDigest: DIGEST_A,
      expectedAccountCount: 3,
      trustUnconfirmedEmails: false,
      commandKey: "bad-count",
    },
    {
      revision: 1,
      exportDigest: DIGEST_A,
      expectedAccountCount: 2,
      trustUnconfirmedEmails: true,
      commandKey: "bad-trust",
    },
  ]) {
    await assert.rejects(
      importStore.start("host-fail", badStart),
      (err) =>
        err instanceof PdsImportError && err.code === "PdsImportDigestMismatch",
    );
  }

  // Cancel allowed at 0 importedCount, keeps import_state pending, and allows a fresh start
  const cancelledSession = await importStore.start("host-fail", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-to-cancel",
  });
  const cancelled = await importStore.cancel("host-fail", {
    importId: cancelledSession.id,
    commandKey: "cancel-1",
  });
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(
    await importStore.cancel("host-fail", {
      importId: cancelledSession.id,
      commandKey: "cancel-1",
    }),
    cancelled,
  );
  await assert.rejects(
    importStore.cancel("host-fail", {
      importId: cancelledSession.id,
      commandKey: "cancel-other-key",
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );
  const [hostAfterCancel] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, "host-fail"),
  });
  assert.equal(hostAfterCancel.import_state, "pending");

  const session = await importStore.start("host-fail", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-active",
  });

  // Intra-batch duplicate DID and duplicate normalized handle
  const dupDidAccount = makeAccount(30);
  await assert.rejects(
    importStore.importBatch("host-fail", {
      importId: session.id,
      dryRun: false,
      accounts: [
        dupDidAccount,
        { ...dupDidAccount, handle: "other-30.example.test" },
      ],
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "InvalidPdsImportRequest",
  );
  await assert.rejects(
    importStore.importBatch("host-fail", {
      importId: session.id,
      dryRun: false,
      accounts: [
        makeAccount(31, { handle: "Same.Handle.Example.Test" }),
        makeAccount(32, { handle: "  same.handle.example.test " }),
      ],
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "InvalidPdsImportRequest",
  );

  // Seed conflicting authority rows
  const existingDid = plcDid(40);
  const existingHandleDid = plcDid(41);
  const backupDid = plcDid(42);
  const pendingEmailDid = plcDid(43);
  const departedDid = plcDid(44);
  const arrivalDid = plcDid(45);
  const reservationDid = plcDid(46);

  const seedAccounts = [
    {
      did: existingDid,
      email: "existing-did@example.test",
      handle: "existing-did.example.test",
      status: "active",
    },
    {
      did: existingHandleDid,
      email: "existing-handle@example.test",
      handle: "taken-handle.example.test",
      status: "active",
    },
    {
      did: backupDid,
      email: "owner-backup@example.test",
      handle: "backup-owner.example.test",
      status: "active",
    },
    {
      did: pendingEmailDid,
      email: "owner-pending@example.test",
      handle: "pending-owner.example.test",
      status: "active",
    },
    {
      did: departedDid,
      email: "departed-primary@example.test",
      handle: "departed-owner.example.test",
      status: "departed",
    },
  ];
  for (const [index, seed] of seedAccounts.entries()) {
    await db.insert("accounts", {
      did: seed.did,
      email: seed.email,
      handle: seed.handle,
      pds_id: "host-fail",
      status: seed.status,
      data: JSON.stringify({
        did: seed.did,
        email: seed.email,
        emailVerified: true,
        handle: seed.handle,
        pdsId: "host-fail",
        pdsUrl: "https://host-fail.example.test/",
        pdsRevision: 1,
        status: seed.status,
        createdAt: CREATED_AT,
      }),
      sequence: 100 + index,
      hosting_generation: 1,
    });
    await db.insert("email_claims", {
      email: seed.email,
      did: seed.did,
      purpose: "primary",
    });
    await db.insert("handle_claims", {
      handle: seed.handle,
      did: seed.did,
    });
  }
  await db.insert("backup_emails", {
    email: "backup-reserved@example.test",
    did: backupDid,
    created_at: CREATED_AT,
  });
  await db.insert("email_claims", {
    email: "pending-reserved@example.test",
    did: pendingEmailDid,
    purpose: "pending",
  });
  await db.insert("arrivals", {
    operation_id: randomUUID(),
    did: arrivalDid,
    did_root: arrivalDid,
    claim_operation_id: randomUUID(),
    active: 1,
    user_id: randomUUID(),
    email: "arrival-email@example.test",
    handle: "arrival-handle.example.test",
    pds_id: "host-fail",
    pds_revision: 1,
    staged_incoming_migration: false,
    endpoint: "https://host-fail.example.test/",
    plc_endpoint: null,
    source_plc_head: "bafyreihead",
    source_endpoint: "https://source.example.test/",
    canonical_handoff_cid: null,
    source_predecessor: "bafyreipred",
    source_facts: "{}",
    approved_rotation_keys: "[]",
    recovery_key: null,
    version: 1,
    generation: 1,
    created_at: 1,
    updated_at: 1,
    cancelled_at: null,
    provisioned_at: null,
    deactivated_at: null,
    bound_at: null,
    activation_method: null,
    activation_at: null,
    activation_receipt_hash: null,
    completed_at: null,
  });
  await db.insert("migration_reservations", {
    workflow_id: randomUUID(),
    did: reservationDid,
    handle: "reserved-handle.example.test",
    email: "reserved-email@example.test",
    user_id: randomUUID(),
    session_id: randomUUID(),
    target_pds_id: "host-fail",
    target_pds_url: "https://host-fail.example.test/",
    target_pds_revision: 1,
    state: "reserved",
    created_at: CREATED_AT,
  });

  const conflictCases = [
    {
      name: "invalid account (handle.invalid)",
      item: makeAccount(49, { handle: "handle.invalid" }),
      expectedCode: "InvalidAccount",
    },
    {
      name: "invalid account (bad DID method)",
      item: makeAccount(48, { did: "did:example:not-plc-or-web" }),
      expectedCode: "InvalidAccount",
    },
    {
      name: "existing DID",
      item: makeAccount(50, { did: existingDid }),
      expectedCode: "IdentityConflict",
    },
    {
      name: "existing handle claim",
      item: makeAccount(51, { handle: "TAKEN-HANDLE.example.test" }),
      expectedCode: "HandleNotAvailable",
    },
    {
      name: "backup email",
      item: makeAccount(52, { email: "Backup-Reserved@example.test" }),
      expectedCode: "EmailNotAvailable",
    },
    {
      name: "pending email claim",
      item: makeAccount(53, { email: "Pending-Reserved@example.test" }),
      expectedCode: "EmailNotAvailable",
    },
    {
      name: "foreign departed primary email",
      item: makeAccount(54, { email: "Departed-Primary@example.test" }),
      expectedCode: "EmailNotAvailable",
    },
    {
      name: "active arrival DID",
      item: makeAccount(55, { did: arrivalDid }),
      expectedCode: "IdentityConflict",
    },
    {
      name: "active arrival email",
      item: makeAccount(56, { email: "Arrival-Email@example.test" }),
      expectedCode: "EmailNotAvailable",
    },
    {
      name: "active arrival handle",
      item: makeAccount(57, { handle: "Arrival-Handle.example.test" }),
      expectedCode: "HandleNotAvailable",
    },
    {
      name: "active migration reservation DID",
      item: makeAccount(58, { did: reservationDid }),
      expectedCode: "IdentityConflict",
    },
    {
      name: "active migration reservation email",
      item: makeAccount(59, { email: "Reserved-Email@example.test" }),
      expectedCode: "EmailNotAvailable",
    },
    {
      name: "active migration reservation handle",
      item: makeAccount(60, { handle: "Reserved-Handle.example.test" }),
      expectedCode: "HandleNotAvailable",
    },
  ];

  // Mixed batch with one valid item + each conflict rolls back atomically
  for (const [index, conflictCase] of conflictCases.entries()) {
    const validItem = makeAccount(200 + index);
    const baseline = await readAuthorityTables(db);
    await assert.rejects(
      importStore.importBatch("host-fail", {
        importId: session.id,
        dryRun: false,
        accounts: [validItem, conflictCase.item],
      }),
      (err) => {
        assert.ok(
          err instanceof PdsImportError,
          `${conflictCase.name} should throw PdsImportError`,
        );
        assert.equal(err.code, "PdsImportBatchConflict");
        assert.deepEqual(err.conflicts, [
          {
            index: 1,
            did: conflictCase.item.did,
            code: conflictCase.expectedCode,
          },
        ]);
        assertNoSensitiveLeak(err, [
          validItem.email,
          validItem.handle,
          conflictCase.item.email,
          conflictCase.item.handle,
          outboundPassword,
          inboundToken,
        ]);
        return true;
      },
    );
    const after = await readAuthorityTables(db);
    assert.equal(
      after.accounts.length,
      baseline.accounts.length,
      `atomic rollback failed on ${conflictCase.name} (accounts)`,
    );
    assert.equal(
      after.emailClaims.length,
      baseline.emailClaims.length,
      `atomic rollback failed on ${conflictCase.name} (email_claims)`,
    );
    assert.equal(
      after.handleClaims.length,
      baseline.handleClaims.length,
      `atomic rollback failed on ${conflictCase.name} (handle_claims)`,
    );
    assert.equal(
      after.users.length,
      baseline.users.length,
      `atomic rollback failed on ${conflictCase.name} (user)`,
    );
    assert.equal(
      after.bindings.length,
      baseline.bindings.length,
      `atomic rollback failed on ${conflictCase.name} (account_bindings)`,
    );
    assert.equal(
      after.importItems.length,
      baseline.importItems.length,
      `atomic rollback failed on ${conflictCase.name} (import_items)`,
    );
  }

  // Count overflow rolls back atomically (expectedAccountCount = 2, submitting 3)
  await assert.rejects(
    importStore.importBatch("host-fail", {
      importId: session.id,
      dryRun: false,
      accounts: [makeAccount(301), makeAccount(302), makeAccount(303)],
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "PdsImportCountExceeded",
  );
  assert.equal((await db.read("pds_host_import_items")).length, 0);

  // Import 1 of 2 accounts -> premature complete refused, cancel refused at >0
  const oneAccount = makeAccount(310);
  await importStore.importBatch("host-fail", {
    importId: session.id,
    dryRun: false,
    accounts: [oneAccount],
  });
  await assert.rejects(
    importStore.complete("host-fail", {
      importId: session.id,
      commandKey: "premature-complete",
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "PdsImportIncomplete",
  );
  await assert.rejects(
    importStore.cancel("host-fail", {
      importId: session.id,
      commandKey: "refused-cancel",
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "PdsImportCancelRefused",
  );
  const statusAfterPartial = await importStore.status("host-fail");
  assert.equal(statusAfterPartial.session?.state, "open");
  assert.equal(statusAfterPartial.session?.importedCount, 1);
});

test("5. multi-host reference proof compatibility & lifecycle integration after Host A import", async (t) => {
  const fixture = await openFixture(t);
  const { db, enrollment, authorityPhase, importStore } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-a",
    order: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    trustUnconfirmedEmails: false,
  });
  const session = await importStore.start("host-a", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-host-a",
  });
  await importStore.importBatch("host-a", {
    importId: session.id,
    dryRun: false,
    accounts: [
      makeAccount(401),
      makeAccount(402, { emailConfirmedAt: null, status: "deactivated" }),
    ],
  });
  await fixture.storeRotationKey("host-a");
  await importStore.complete("host-a", {
    importId: session.id,
    commandKey: "complete-host-a",
  });

  const activated = await authorityPhase.activate(1, "activate-serving");
  assert.deepEqual(activated, { phase: "registry-serving", generation: 2 });

  const { receipt: hostBReceipt } = await stageAndPassCheck(
    fixture,
    "host-b",
    2,
  );
  await db.transact(() => assertNoPdsHostReferences(db, "host-b"));

  const hostBAttestation = await enrollment.attest("host-b", {
    revision: 1,
    receiptId: hostBReceipt.receiptId,
    idempotencyKey: "attest-host-b",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  const hostBAssociation = await enrollment.associate("host-b", {
    revision: 1,
    attestationId: hostBAttestation.attestationId,
    idempotencyKey: "associate-host-b",
  });
  assert.equal(hostBAssociation.association, "associated");
  assert.equal(hostBAssociation.onboardingMode, "empty-stock");
  assert.equal(hostBAssociation.importState, "none");
});

function appSaltForDid(did) {
  return createHash("sha256")
    .update(did, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");
}

function makeWireScryptHash(saltHex = randomBytes(16).toString("hex")) {
  return `${saltHex}:${randomBytes(64).toString("hex")}`;
}

test("6. atomic passwordScrypt + appPasswords persistence, secret-free import items, and conflict rollback", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-cred",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  const session = await importStore.start("host-cred", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-cred",
  });

  const didA = plcDid(501);
  const didB = plcDid(502);
  const mainHash = makeWireScryptHash();
  const appHash1 = makeWireScryptHash(appSaltForDid(didA));
  const appHash2 = makeWireScryptHash(appSaltForDid(didA));
  const appHash3 = makeWireScryptHash(appSaltForDid(didB));

  const acctWithCreds = makeAccount(501, {
    did: didA,
    handle: "Cred-User.Example.Test",
    email: "Cred-User@Example.Test",
    passwordScrypt: mainHash,
    appPasswords: [
      {
        name: "  trimmed-bot  ",
        passwordScrypt: appHash1,
        createdAt: CREATED_AT,
        privileged: false,
      },
      {
        name: "priv-bot",
        passwordScrypt: appHash2,
        createdAt: CONFIRMED_AT,
        privileged: true,
      },
    ],
  });
  const acctOnlyApp = makeAccount(502, {
    did: didB,
    emailConfirmedAt: null,
    appPasswords: [
      {
        name: "only-app",
        passwordScrypt: appHash3,
        createdAt: CREATED_AT,
        privileged: false,
      },
    ],
  });

  // Mixed batch with valid credential-bearing account + conflicting invalid account rolls back legacy:* atomically.
  await assert.rejects(
    importStore.importBatch("host-cred", {
      importId: session.id,
      dryRun: false,
      accounts: [acctWithCreds, makeAccount(503, { handle: "handle.invalid" })],
    }),
    (err) =>
      err instanceof PdsImportError &&
      err.code === "PdsImportBatchConflict" &&
      err.conflicts?.length === 1 &&
      err.conflicts[0].code === "InvalidAccount",
  );
  assert.equal((await db.list("legacy:passwords")).length, 0);
  assert.equal((await db.list("legacy:apps")).length, 0);
  assert.equal((await db.read("accounts")).length, 0);
  assert.equal((await db.read("pds_host_import_items")).length, 0);

  // Clean commit writes legacy:passwords and legacy:apps atomically without storing hashes in pds_host_import_items.
  const committed = await importStore.importBatch("host-cred", {
    importId: session.id,
    dryRun: false,
    accounts: [acctWithCreds, acctOnlyApp],
  });
  assert.equal(committed.importedCount, 2);

  const storedPw = await db.get("legacy:passwords", didA);
  assert.equal(storedPw.hash, mainHash);
  assert.equal(storedPw.format, ATPROTO_SCRYPT_FORMAT);
  assert.equal(typeof storedPw.revision, "string");
  assert.ok(storedPw.revision.length > 0);
  assert.equal(storedPw.updatedAt, CREATED_AT);
  assert.equal(await db.get("legacy:passwords", didB), null);

  const storedApps = await db.list("legacy:apps");
  assert.equal(storedApps.length, 3);
  const byKey = new Map(storedApps.map((entry) => [entry.key, entry.value]));
  const appKey1 = `atproto-app:${didA}:${createHash("sha256").update("trimmed-bot", "utf8").digest("hex")}`;
  const appKey2 = `atproto-app:${didA}:${createHash("sha256").update("priv-bot", "utf8").digest("hex")}`;
  const appKey3 = `atproto-app:${didB}:${createHash("sha256").update("only-app", "utf8").digest("hex")}`;

  assert.equal(byKey.get(appKey1).name, "trimmed-bot");
  assert.equal(byKey.get(appKey1).privileged, false);
  assert.equal(byKey.get(appKey1).format, ATPROTO_APP_SCRYPT_FORMAT);
  assert.equal(byKey.get(appKey1).hash, appHash1);
  assert.equal(byKey.get(appKey1).did, didA);
  assert.ok(byKey.get(appKey1).id.length > 0);

  assert.equal(byKey.get(appKey2).name, "priv-bot");
  assert.equal(byKey.get(appKey2).privileged, true);
  assert.equal(byKey.get(appKey2).hash, appHash2);

  assert.equal(byKey.get(appKey3).name, "only-app");
  assert.equal(byKey.get(appKey3).privileged, false);
  assert.equal(byKey.get(appKey3).hash, appHash3);
  assert.equal(byKey.get(appKey3).did, didB);

  const importItems = await db.read("pds_host_import_items");
  assert.equal(importItems.length, 2);
  const serializedItems = JSON.stringify(importItems);
  for (const secret of [
    mainHash,
    appHash1,
    appHash2,
    appHash3,
    "trimmed-bot",
    "priv-bot",
    "only-app",
  ]) {
    assert.equal(serializedItems.includes(secret), false);
  }
  const expectedDigest = createHash("sha256")
    .update(
      canonicalJson({
        did: didA,
        handle: "cred-user.example.test",
        email: "cred-user@example.test",
        emailConfirmedAt: CONFIRMED_AT,
        status: "active",
        createdAt: CREATED_AT,
        // Credential presence and count only; no hash or name feeds the digest.
        hasPassword: true,
        appPasswordCount: 2,
      }),
    )
    .digest("hex");
  const itemA = importItems.find((row) => row.did === didA);
  assert.equal(itemA.payload_digest, expectedDigest);
});

test("7. credential validation rejections, legacy:* key collision PdsImportConflict, and idempotent replay preservation", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-cred-val",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  const session = await importStore.start("host-cred-val", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-cred-val",
  });

  const targetDid = plcDid(600);
  const otherDid = plcDid(999);
  const wrongSaltHash = makeWireScryptHash(appSaltForDid(otherDid));
  const validAppSalt = appSaltForDid(targetDid);
  const validAppHash = makeWireScryptHash(validAppSalt);
  const badScrypt = "NOT-VALID-SCRYPT-HASH";

  const invalidCases = [
    {
      label: "malformed passwordScrypt",
      item: makeAccount(600, { passwordScrypt: badScrypt }),
      secrets: [badScrypt],
    },
    {
      label: "uppercase hex passwordScrypt",
      item: makeAccount(600, {
        passwordScrypt: `${"A".repeat(32)}:${"0".repeat(128)}`,
      }),
      secrets: [`${"A".repeat(32)}:${"0".repeat(128)}`],
    },
    {
      label: "wrong-DID appPassword salt",
      item: makeAccount(600, {
        appPasswords: [
          {
            name: "wrong-salt",
            passwordScrypt: wrongSaltHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      }),
      secrets: [wrongSaltHash],
    },
    {
      label: "duplicate trimmed appPassword names",
      item: makeAccount(600, {
        appPasswords: [
          {
            name: "cli",
            passwordScrypt: validAppHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
          {
            name: "  cli  ",
            passwordScrypt: makeWireScryptHash(validAppSalt),
            createdAt: CREATED_AT,
            privileged: true,
          },
        ],
      }),
      secrets: [validAppHash],
    },
    {
      label: "control-char appPassword name",
      item: makeAccount(600, {
        appPasswords: [
          {
            name: "bad\nname",
            passwordScrypt: validAppHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      }),
      secrets: [validAppHash],
    },
    {
      label: "empty trimmed appPassword name",
      item: makeAccount(600, {
        appPasswords: [
          {
            name: "   ",
            passwordScrypt: validAppHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      }),
      secrets: [validAppHash],
    },
    {
      label: "over-64 char appPassword name",
      item: makeAccount(600, {
        appPasswords: [
          {
            name: "a".repeat(65),
            passwordScrypt: validAppHash,
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      }),
      secrets: [validAppHash],
    },
    {
      label: "> 50 appPasswords",
      item: makeAccount(600, {
        appPasswords: Array.from({ length: 51 }, (_, index) => ({
          name: `app-${index}`,
          passwordScrypt: makeWireScryptHash(validAppSalt),
          createdAt: CREATED_AT,
          privileged: false,
        })),
      }),
      secrets: [validAppSalt],
    },
  ];

  for (const invalidCase of invalidCases) {
    const dry = await importStore.importBatch("host-cred-val", {
      importId: session.id,
      dryRun: true,
      accounts: [invalidCase.item],
    });
    assert.deepEqual(
      dry.results,
      [
        {
          index: 0,
          did: targetDid,
          outcome: "invalid",
          emailConfirmed: false,
          browserBound: false,
          errorCode: "InvalidAccount",
        },
      ],
      `dryRun expected InvalidAccount for ${invalidCase.label}`,
    );
    await assert.rejects(
      importStore.importBatch("host-cred-val", {
        importId: session.id,
        dryRun: false,
        accounts: [invalidCase.item],
      }),
      (err) => {
        assert.ok(err instanceof PdsImportError);
        assert.equal(err.code, "PdsImportBatchConflict");
        assert.deepEqual(err.conflicts, [
          { index: 0, did: targetDid, code: "InvalidAccount" },
        ]);
        assertNoSensitiveLeak(err, [
          invalidCase.item.email,
          invalidCase.item.handle,
          ...invalidCase.secrets,
        ]);
        return true;
      },
    );
  }

  // Pre-existing legacy:passwords collision throws PdsImportConflict and rolls back the batch.
  const collisionDidA = plcDid(610);
  await db.set("legacy:passwords", collisionDidA, {
    hash: "preexisting-hash",
    revision: "rev-existing",
    updatedAt: CREATED_AT,
  });
  await assert.rejects(
    importStore.importBatch("host-cred-val", {
      importId: session.id,
      dryRun: false,
      accounts: [
        makeAccount(609),
        makeAccount(610, {
          did: collisionDidA,
          passwordScrypt: makeWireScryptHash(),
        }),
      ],
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );
  assert.equal((await db.read("accounts")).length, 0);
  assert.equal((await db.read("pds_host_import_items")).length, 0);
  assert.equal(
    (await db.get("legacy:passwords", collisionDidA)).hash,
    "preexisting-hash",
  );

  // Pre-existing legacy:apps collision throws PdsImportConflict and rolls back the batch.
  const collisionDidB = plcDid(611);
  const collidingAppKey = `atproto-app:${collisionDidB}:${createHash("sha256").update("taken-app", "utf8").digest("hex")}`;
  await db.set("legacy:apps", collidingAppKey, {
    id: "existing-app-id",
    did: collisionDidB,
    name: "taken-app",
    createdAt: CREATED_AT,
    privileged: false,
  });
  await assert.rejects(
    importStore.importBatch("host-cred-val", {
      importId: session.id,
      dryRun: false,
      accounts: [
        makeAccount(611, {
          did: collisionDidB,
          appPasswords: [
            {
              name: "taken-app",
              passwordScrypt: makeWireScryptHash(appSaltForDid(collisionDidB)),
              createdAt: CREATED_AT,
              privileged: false,
            },
          ],
        }),
      ],
    }),
    (err) => err instanceof PdsImportError && err.code === "PdsImportConflict",
  );
  assert.equal((await db.read("accounts")).length, 0);

  // Idempotent replay returns already-imported without overwriting an upgraded legacy:passwords row.
  const replayDid = plcDid(620);
  const importedAccount = makeAccount(620, {
    did: replayDid,
    passwordScrypt: makeWireScryptHash(),
    appPasswords: [
      {
        name: "replay-app",
        passwordScrypt: makeWireScryptHash(appSaltForDid(replayDid)),
        createdAt: CREATED_AT,
        privileged: false,
      },
    ],
  });
  const initialCommit = await importStore.importBatch("host-cred-val", {
    importId: session.id,
    dryRun: false,
    accounts: [importedAccount],
  });
  assert.equal(initialCommit.importedCount, 1);

  const upgradedRecord = {
    hash: "$scrypt$upgraded-better-auth-hash",
    revision: (await db.get("legacy:passwords", replayDid)).revision,
    updatedAt: CREATED_AT,
    upgradedAt: new Date("2026-02-01T00:00:00.000Z"),
  };
  await db.set("legacy:passwords", replayDid, upgradedRecord);

  const replayResult = await importStore.importBatch("host-cred-val", {
    importId: session.id,
    dryRun: false,
    accounts: [importedAccount],
  });
  assert.equal(replayResult.importedCount, 0);
  assert.equal(replayResult.results[0].outcome, "already-imported");
  const preserved = await db.get("legacy:passwords", replayDid);
  assert.equal(preserved.hash, upgradedRecord.hash);
  assert.equal(preserved.format, undefined);
  assert.ok(preserved.upgradedAt instanceof Date);
});

test("8. assertNoPdsHostReferences allows imported legacy:* state and admin/operations importPdsAccountBatch strips/validates without leakage", async (t) => {
  const fixture = await openFixture(t);
  const { db, registry, checks, enrollment, authorityPhase, importStore } =
    fixture;

  await enrollExistingStockHost(fixture, {
    hostId: "host-a",
    order: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  const session = await importStore.start("host-a", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-host-a-cred",
  });

  const verifiedBatches = [];
  const adminOps = createAdminOperations({
    config: {
      issuer: "https://entryway.example",
      serviceDid: "did:web:entryway.example",
      jwtPublicHex: `02${"a".repeat(64)}`,
      plcRotationKeyDid: "did:key:fixture",
      adminPassword: "admin-password",
    },
    adminStore: createAdminStore(db),
    resolveHandle: async (handle) => ({
      handle: String(handle),
      did: plcDid(1),
    }),
    trust: () => ({
      issuer: "https://entryway.example",
      serviceDid: "did:web:entryway.example",
      jwtPublicKeyHex: "key",
      plcRotationKeyDid: "did:key:fixture",
    }),
    keyStatus: async () => ({}),
    registry,
    checks,
    enrollment,
    pdsImport: importStore,
    verifyPdsImportBatch: async (input) => {
      verifiedBatches.push(input);
      return { ok: true, mismatches: [] };
    },
  });

  const opsDid = plcDid(701);
  const opsMainHash = makeWireScryptHash();
  const opsAppHash = makeWireScryptHash(appSaltForDid(opsDid));
  const validOpsAccount = makeAccount(701, {
    did: opsDid,
    passwordScrypt: opsMainHash,
    appPasswords: [
      {
        name: "  ops-bot  ",
        passwordScrypt: opsAppHash,
        createdAt: CREATED_AT,
        privileged: true,
      },
    ],
  });

  const opsResult = await adminOps.importPdsAccountBatch({
    hostId: "host-a",
    importId: session.id,
    dryRun: false,
    accounts: [validOpsAccount],
  });
  assert.equal(opsResult.importedCount, 1);
  assert.equal(opsResult.verified, true);
  assert.equal(verifiedBatches.length, 1);
  assert.deepEqual(verifiedBatches[0].accounts, [
    {
      did: validOpsAccount.did,
      handle: validOpsAccount.handle,
      email: validOpsAccount.email,
      emailConfirmedAt: validOpsAccount.emailConfirmedAt,
      status: validOpsAccount.status,
    },
  ]);
  const serializedVerifyCall = JSON.stringify(verifiedBatches[0]);
  assert.equal(serializedVerifyCall.includes(opsMainHash), false);
  assert.equal(serializedVerifyCall.includes(opsAppHash), false);
  assert.equal(serializedVerifyCall.includes("ops-bot"), false);
  assert.equal((await db.get("legacy:passwords", opsDid)).hash, opsMainHash);
  const opsApps = (await db.list("legacy:apps")).filter(
    ({ value }) => value.did === opsDid,
  );
  assert.equal(opsApps.length, 1);
  assert.equal(opsApps[0].value.name, "ops-bot");

  // Invalid credential payloads fail at parseImportBatchRequest before verifyPdsImportBatch and without secret leakage.
  const verifyCallsBeforeInvalid = verifiedBatches.length;
  const badHash = "bad-secret-hash-never-leak";
  const otherSaltHash = makeWireScryptHash(appSaltForDid(plcDid(799)));
  for (const invalidAccount of [
    makeAccount(702, { passwordScrypt: badHash }),
    makeAccount(702, { extraField: "unexpected" }),
    makeAccount(702, {
      appPasswords: [
        {
          name: "wrong-salt",
          passwordScrypt: otherSaltHash,
          createdAt: CREATED_AT,
          privileged: false,
        },
      ],
    }),
    makeAccount(702, {
      appPasswords: [
        {
          name: "dup",
          passwordScrypt: makeWireScryptHash(appSaltForDid(plcDid(702))),
          createdAt: CREATED_AT,
          privileged: false,
        },
        {
          name: "  dup  ",
          passwordScrypt: makeWireScryptHash(appSaltForDid(plcDid(702))),
          createdAt: CREATED_AT,
          privileged: true,
        },
      ],
    }),
  ]) {
    await assert.rejects(
      adminOps.importPdsAccountBatch({
        hostId: "host-a",
        importId: session.id,
        dryRun: false,
        accounts: [invalidAccount],
      }),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 400);
        assert.equal(err.error, "InvalidRequest");
        assertNoSensitiveLeak(err, [
          badHash,
          otherSaltHash,
          invalidAccount.email,
        ]);
        return true;
      },
    );
  }
  assert.equal(verifiedBatches.length, verifyCallsBeforeInvalid);

  // Batch conflict in adminOps maps cleanly via mapAdminHttpError without leaking hashes.
  const conflictHash = makeWireScryptHash();
  const conflictItem = makeAccount(703, {
    handle: validOpsAccount.handle,
    passwordScrypt: conflictHash,
  });
  await assert.rejects(
    adminOps.importPdsAccountBatch({
      hostId: "host-a",
      importId: session.id,
      dryRun: false,
      accounts: [conflictItem],
    }),
    (err) => {
      const mapped = mapAdminHttpError(err);
      assert.equal(mapped.status, 409);
      assert.equal(mapped.error, "PdsImportBatchConflict");
      assert.deepEqual(mapped.conflicts, [
        { index: 0, did: conflictItem.did, code: "HandleNotAvailable" },
      ]);
      assertNoSensitiveLeak(mapped, [
        conflictHash,
        conflictItem.email,
        conflictItem.handle,
      ]);
      return true;
    },
  );

  // Finish Host A import with a second account carrying credentials, activate registry-serving, and enroll Host B.
  const secondDid = plcDid(704);
  await adminOps.importPdsAccountBatch({
    hostId: "host-a",
    importId: session.id,
    dryRun: false,
    accounts: [
      makeAccount(704, {
        did: secondDid,
        emailConfirmedAt: null,
        passwordScrypt: makeWireScryptHash(),
        appPasswords: [
          {
            name: "second-app",
            passwordScrypt: makeWireScryptHash(appSaltForDid(secondDid)),
            createdAt: CREATED_AT,
            privileged: false,
          },
        ],
      }),
    ],
  });
  await fixture.storeRotationKey("host-a");
  await importStore.complete("host-a", {
    importId: session.id,
    commandKey: "complete-host-a-cred",
  });
  await authorityPhase.activate(1, "activate-serving-cred");

  const { receipt: hostBReceipt } = await stageAndPassCheck(
    fixture,
    "host-b",
    2,
  );
  await db.transact(() => assertNoPdsHostReferences(db, "host-b"));

  const hostBAttestation = await enrollment.attest("host-b", {
    revision: 1,
    receiptId: hostBReceipt.receiptId,
    idempotencyKey: "attest-host-b-cred",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  const hostBAssociation = await enrollment.associate("host-b", {
    revision: 1,
    attestationId: hostBAttestation.attestationId,
    idempotencyKey: "associate-host-b-cred",
  });
  assert.equal(hostBAssociation.association, "associated");
});

test("9. a replay that adds, drops, or resizes credentials is a payload mismatch and writes nothing", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-replay-cred",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  const session = await importStore.start("host-replay-cred", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-replay-cred",
  });
  const appFor = (did, name) => ({
    name,
    passwordScrypt: makeWireScryptHash(appSaltForDid(did)),
    createdAt: CREATED_AT,
    privileged: false,
  });
  const expectMismatch = async (account) => {
    const dryRun = await importStore.importBatch("host-replay-cred", {
      importId: session.id,
      dryRun: true,
      accounts: [account],
    });
    assert.equal(dryRun.results[0].outcome, "conflict");
    assert.equal(dryRun.results[0].errorCode, "PdsImportPayloadMismatch");
    await assert.rejects(
      importStore.importBatch("host-replay-cred", {
        importId: session.id,
        dryRun: false,
        accounts: [account],
      }),
      (err) =>
        err instanceof PdsImportError &&
        err.code === "PdsImportBatchConflict" &&
        err.conflicts?.length === 1 &&
        err.conflicts[0].code === "PdsImportPayloadMismatch",
    );
  };

  const bare = makeAccount(900);
  await importStore.importBatch("host-replay-cred", {
    importId: session.id,
    dryRun: false,
    accounts: [bare],
  });
  await expectMismatch({ ...bare, passwordScrypt: makeWireScryptHash() });
  await expectMismatch({
    ...bare,
    appPasswords: [appFor(bare.did, "added-later")],
  });
  assert.equal(await db.get("legacy:passwords", bare.did), null);
  assert.deepEqual(
    (await db.list("legacy:apps")).filter(
      ({ value }) => value.did === bare.did,
    ),
    [],
  );

  const credentialed = makeAccount(901, {
    passwordScrypt: makeWireScryptHash(),
    appPasswords: [appFor(plcDid(901), "first")],
  });
  await importStore.importBatch("host-replay-cred", {
    importId: session.id,
    dryRun: false,
    accounts: [credentialed],
  });
  const { passwordScrypt: _dropped, ...withoutPassword } = credentialed;
  await expectMismatch(withoutPassword);
  await expectMismatch({ ...credentialed, appPasswords: [] });
  await expectMismatch({
    ...credentialed,
    appPasswords: [
      ...credentialed.appPasswords,
      appFor(credentialed.did, "second"),
    ],
  });
  const replay = await importStore.importBatch("host-replay-cred", {
    importId: session.id,
    dryRun: false,
    accounts: [credentialed],
  });
  assert.equal(replay.results[0].outcome, "already-imported");
  assert.equal(
    (await db.list("legacy:apps")).filter(
      ({ value }) => value.did === credentialed.did,
    ).length,
    1,
  );
});

test("10. shared verified email: imported DID reuses the existing user and listBoundAccounts returns both DIDs", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore, accountStorage } = fixture;
  const sharedEmail = "shared-owner@example.test";
  await enrollExistingStockHost(fixture, {
    hostId: "host-shared",
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
  });
  const existing = {
    did: plcDid(500),
    email: sharedEmail,
    emailVerified: true,
    handle: "existing-owner.example.test",
    pdsId: "host-shared",
    pdsUrl: "https://host-shared.example.test/",
    pdsRevision: 1,
    status: "active",
    createdAt: CREATED_AT,
  };
  await accountStorage.insertAccount(existing);
  const userId = await accountStorage.ensureVerifiedEmailUser(sharedEmail);
  await accountStorage.bindVerifiedIdentity({
    did: existing.did,
    email: sharedEmail,
    userId,
  });

  const session = await importStore.start("host-shared", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
    commandKey: "start-shared",
  });
  const imported = makeAccount(501, { email: sharedEmail });
  const result = await importStore.importBatch("host-shared", {
    importId: session.id,
    dryRun: false,
    accounts: [imported],
  });
  assert.equal(result.results[0].outcome, "imported");
  assert.equal(result.results[0].browserBound, true);

  const tables = await readAuthorityTables(db);
  assert.equal(tables.users.length, 1);
  assert.deepEqual(
    tables.bindings.map((binding) => binding.user_id),
    [userId, userId],
  );
  const bound = await accountStorage.listBoundAccounts(userId);
  assert.deepEqual(
    bound.map((row) => row.did).sort(),
    [existing.did, imported.did].sort(),
  );
});

test("11. dry run enforces the expected account count like a real run", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-dry-count",
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
  });
  const session = await importStore.start("host-dry-count", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
    commandKey: "start-dry-count",
  });
  await assert.rejects(
    importStore.importBatch("host-dry-count", {
      importId: session.id,
      dryRun: true,
      accounts: [makeAccount(510), makeAccount(511)],
    }),
    (err) =>
      err instanceof PdsImportError && err.code === "PdsImportCountExceeded",
  );
  assert.equal((await readAuthorityTables(db)).accounts.length, 0);
});

test("12. invalid items report their batch index and never echo non-DID input", async (t) => {
  const fixture = await openFixture(t);
  const { importStore } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-invalid-echo",
    exportDigest: DIGEST_A,
    expectedAccountCount: 3,
  });
  const session = await importStore.start("host-invalid-echo", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 3,
    commandKey: "start-invalid-echo",
  });
  const secretLooking = "hunter2 <script>alert(1)</script>";
  const dry = await importStore.importBatch("host-invalid-echo", {
    importId: session.id,
    dryRun: true,
    accounts: [
      makeAccount(520),
      makeAccount(521, { did: secretLooking }),
      { handle: 5 },
    ],
  });
  assert.deepEqual(
    dry.results.map(({ index, did, outcome, errorCode }) => ({
      index,
      did,
      outcome,
      errorCode,
    })),
    [
      { index: 0, did: plcDid(520), outcome: "imported", errorCode: null },
      { index: 1, did: null, outcome: "invalid", errorCode: "InvalidAccount" },
      { index: 2, did: null, outcome: "invalid", errorCode: "InvalidAccount" },
    ],
  );
  await assert.rejects(
    importStore.importBatch("host-invalid-echo", {
      importId: session.id,
      dryRun: false,
      accounts: [makeAccount(522), makeAccount(523, { did: secretLooking })],
    }),
    (err) => {
      assert.equal(err.code, "PdsImportBatchConflict");
      assert.deepEqual(err.conflicts, [
        { index: 1, did: null, code: "InvalidAccount" },
      ]);
      assertNoSensitiveLeak(err, [secretLooking]);
      return true;
    },
  );
});

function stageCredentialOnlySuccessor(fixture, hostId, expectedRevision, key) {
  return fixture.registry.stageHostWithCredentials(
    {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example.test`,
        publicUrl: `https://${hostId}.example.test/`,
        internalUrl: `https://${hostId}-internal.example.test/`,
        order: 1,
      },
      credentials: { outboundPassword: randomBytes(32).toString("base64url") },
    },
    expectedRevision,
    key,
  );
}

async function passCandidateCheck(fixture, hostId, revision) {
  const attempt = await fixture.checks.begin(hostId, revision);
  return fixture.checks.complete(hostId, revision, attempt.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
}

const isModeChangeBlocked = (error) =>
  error?.message === "PdsModeChangeBlocked";

test("9. an unfinished import refuses a credential-only successor, stays completable, and releases it once complete", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore, registry, enrollment } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-gate",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  // Association always sets the pending marker, so a candidate staged while the
  // marker was clear is forced here to prove promotion re-checks the import in
  // its own transaction.
  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "host-gate"),
  );
  await stageCredentialOnlySuccessor(fixture, "host-gate", 1, "stage-forced");
  await db.update(
    "pds_hosts",
    { import_state: "pending" },
    eq(db.tables.pds_hosts.id, "host-gate"),
  );
  const forced = await passCandidateCheck(fixture, "host-gate", 2);
  const promotion = {
    revision: 2,
    receiptId: forced.receiptId,
    idempotencyKey: "promote-gate",
    configurationApplied: true,
    restartedBeforeCheck: true,
  };

  const session = await importStore.start("host-gate", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-gate",
  });
  await importStore.importBatch("host-gate", {
    importId: session.id,
    dryRun: false,
    accounts: [makeAccount(700)],
  });

  // A batch has committed: neither promoting the staged candidate nor staging
  // another may move the serving revision the session is pinned to.
  await assert.rejects(
    enrollment.promote("host-gate", promotion),
    isModeChangeBlocked,
  );
  await assert.rejects(
    stageCredentialOnlySuccessor(fixture, "host-gate", 2, "stage-open"),
    isModeChangeBlocked,
  );
  assert.equal((await registry.readHost("host-gate")).activeRevision, 1);

  // The committed import can still finish under the unchanged revision.
  await importStore.importBatch("host-gate", {
    importId: session.id,
    dryRun: false,
    accounts: [makeAccount(701)],
  });
  await fixture.storeRotationKey("host-gate");
  await importStore.complete("host-gate", {
    importId: session.id,
    commandKey: "complete-gate",
  });

  // With the import complete the staged successor promotes.
  await enrollment.promote("host-gate", promotion);
  assert.equal((await registry.readHost("host-gate")).activeRevision, 2);
});

test("10. cancelling an import before any commit leaves the host pending, so successors stay refused", async (t) => {
  const fixture = await openFixture(t);
  const { importStore, registry } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-cancel-gate",
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
  });
  const session = await importStore.start("host-cancel-gate", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
    commandKey: "start-cancel-gate",
  });
  await importStore.cancel("host-cancel-gate", {
    importId: session.id,
    commandKey: "cancel-cancel-gate",
  });
  await assert.rejects(
    stageCredentialOnlySuccessor(fixture, "host-cancel-gate", 1, "stage"),
    isModeChangeBlocked,
  );
  // The import can still be restarted and finished under the same revision.
  const restarted = await importStore.start("host-cancel-gate", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 1,
    commandKey: "restart-cancel-gate",
  });
  await importStore.importBatch("host-cancel-gate", {
    importId: restarted.id,
    dryRun: false,
    accounts: [makeAccount(710)],
  });
  await fixture.storeRotationKey("host-cancel-gate");
  await importStore.complete("host-cancel-gate", {
    importId: restarted.id,
    commandKey: "complete-cancel-gate",
  });
  const staged = await stageCredentialOnlySuccessor(
    fixture,
    "host-cancel-gate",
    1,
    "stage-after",
  );
  assert.equal(staged.revision, 2);
  assert.equal((await registry.readHost("host-cancel-gate")).activeRevision, 1);
});

test("13. an import completes only once a rotation key is stored, and importing a reserved handle is allowed", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore, rotations } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-key",
    order: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    trustUnconfirmedEmails: false,
  });
  const session = await importStore.start("host-key", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-host-key",
  });
  await importStore.importBatch("host-key", {
    importId: session.id,
    dryRun: false,
    accounts: [
      makeAccount(801, { handle: "admin.example.test" }),
      makeAccount(802),
    ],
  });
  const complete = (commandKey) =>
    importStore.complete("host-key", { importId: session.id, commandKey });
  const refused = (err) =>
    err instanceof PdsImportError && err.code === "PdsRotationKeyRequired";
  const assertStillPending = async () => {
    assert.equal((await importStore.status("host-key")).session?.state, "open");
    const [host] = await db.read("pds_hosts", {
      where: eq(db.tables.pds_hosts.id, "host-key"),
    });
    assert.equal(host.import_state, "pending");
  };

  await assert.rejects(complete("no-key"), refused);
  await assertStillPending();

  await fixture.storeRotationKey("host-key");
  assert.equal((await rotations.status("host-key")).keyStored, true);
  await rotations.discard("host-key", null);
  await assert.rejects(complete("discarded-key"), refused);
  await assertStillPending();

  // A key that fits no account still satisfies the rule and is kept.
  await fixture.storeRotationKey("host-key");
  const completed = await complete("with-key");
  assert.equal(completed.state, "completed");
  const status = await rotations.status("host-key");
  assert.equal(status.keyStored, true);
  assert.equal(status.state, "open");
  assert.deepEqual(status.counts, {
    pending: 2,
    verified: 0,
    excluded: 0,
    blocked: 0,
  });
});

test("14. an account taken down on the PDS imports taken down, bound and not pending, and a replay with a changed mark is a payload mismatch", async (t) => {
  const fixture = await openFixture(t);
  const { db, importStore } = fixture;
  await enrollExistingStockHost(fixture, {
    hostId: "host-takedown",
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
  });
  const session = await importStore.start("host-takedown", {
    revision: 1,
    exportDigest: DIGEST_A,
    expectedAccountCount: 2,
    commandKey: "start-takedown",
  });
  const batch = (accounts, dryRun = false) =>
    importStore.importBatch("host-takedown", {
      importId: session.id,
      dryRun,
      accounts,
    });
  const taken = makeAccount(950, { takenDown: true });
  const plain = makeAccount(951);
  await batch([taken, plain]);

  const rowOf = async (did) =>
    (
      await db.read("accounts", {
        where: eq(db.tables.accounts.did, did),
        limit: 1,
      })
    )[0];
  const takenRow = await rowOf(taken.did);
  assert.equal(takenRow.takedown_ref, "imported:host-takedown");
  // The PDS already has it, so nothing is left to tell it.
  assert.equal(Boolean(takenRow.takedown_sync_pending), false);
  assert.equal(takenRow.status, "active");
  assert.equal(
    (
      await db.read("account_bindings", {
        where: eq(db.tables.account_bindings.did, taken.did),
      })
    ).length,
    1,
  );
  assert.doesNotMatch(takenRow.data, /takedownRef|takenDown|takedown_/);
  const plainRow = await rowOf(plain.did);
  assert.equal(plainRow.takedown_ref, null);

  // The same items again are recognised, so an interrupted run can resume.
  const replay = await batch([taken, plain], true);
  assert.deepEqual(
    replay.results.map(({ outcome }) => outcome),
    ["already-imported", "already-imported"],
  );
  for (const changed of [makeAccount(950), { ...plain, takenDown: true }]) {
    const [result] = (await batch([changed], true)).results;
    assert.equal(result.outcome, "conflict");
    assert.equal(result.errorCode, "PdsImportPayloadMismatch");
  }

  // Only `true` is a valid mark.
  for (const takenDown of [false, "true", 1, null]) {
    const [result] = (await batch([makeAccount(952, { takenDown })], true))
      .results;
    assert.equal(result.outcome, "invalid", String(takenDown));
  }
});

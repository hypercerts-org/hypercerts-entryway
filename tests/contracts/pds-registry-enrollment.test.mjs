import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { assertFreshPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-enrollment-"));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return db;
}
const host = (hostId, serviceDid, publicUrl, internalUrl = publicUrl) => ({
  hostId,
  serviceDid,
  publicUrl,
  internalUrl,
  order: 1,
});
const guard = (db, candidate) =>
  db.transact(() => assertFreshPdsEnrollment(db, candidate));
test("fresh enrollment rejects historical identity and cross-role endpoint aliases", async (t) => {
  const db = await fixture(t),
    registry = createPdsRegistry(db);
  const first = await registry.stageHost(
    host(
      "first",
      "did:web:Example.COM",
      "https://one.example",
      "https://inside.example",
    ),
    0,
    "a",
  );
  await guard(db, first);
  await registry.stageHost(
    host("second", "did:web:other.example", "https://two.example"),
    0,
    "b",
  );
  const sameDid = await registry.stageHost(
    host("second", "did:web:example.com", "https://three.example"),
    1,
    "c",
  );
  await assert.rejects(guard(db, sameDid), /PdsEnrollmentAliasConflict/);
  const sameUrl = await registry.stageHost(
    host(
      "second",
      "did:web:other.example",
      "https://two.example",
      "https://INSIDE.example:443/",
    ),
    2,
    "d",
  );
  await assert.rejects(guard(db, sameUrl), /PdsEnrollmentAliasConflict/);
  await registry.stageHost(
    host("second", "did:web:other.example", "https://two.example"),
    3,
    "e",
  );
  await assert.rejects(guard(db, first), /PdsEnrollmentAliasConflict/);
});
test("fresh enrollment refuses any retained product journal", async (t) => {
  const db = await fixture(t);
  const candidate = await createPdsRegistry(db).stageHost(
    host("one", "did:web:one.example", "https://one.example"),
    0,
    "a",
  );
  await db.set("registration:intents", "retained", { pdsId: "unknown" });
  await assert.rejects(guard(db, candidate), /PdsEnrollmentReferencesExist/);
});
test("invalid staged identities cannot block enrollment of an unrelated host", async (t) => {
  const db = await fixture(t),
    registry = createPdsRegistry(db);
  for (const invalid of [
    host("unknown", "did:example:unknown", "https://one.example"),
    host("unsafe", "did:web:unsafe.example", "http://unsafe.example"),
    host("encoded", "did:web:encoded.example", "https://encoded.example/%61"),
  ]) {
    await assert.rejects(
      registry.stageHost(invalid, 0, invalid.hostId),
      /PdsEnrollmentIdentityInvalid/,
    );
    assert.equal(await registry.readHost(invalid.hostId), undefined);
  }
  const unrelated = await registry.stageHost(
    host("unrelated", "did:web:unrelated.example", "https://unrelated.example"),
    0,
    "unrelated",
  );
  await guard(db, unrelated);
});

test("attestation and association refuse a staged stock host with no outbound receipt", async (t) => {
  const { randomBytes, randomUUID } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const db = await fixture(t);
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(db, keys, () => trust);
  const checks = createPdsOutboundCheckStore(
    db,
    () => trust,
    () => "policy",
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const { hostId, revision } = await registry.stageHostWithCredentials(
    {
      host: host("first", "did:web:first.example", "https://first.example"),
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage",
  );
  const staged = await registry.readHost(hostId);
  assert.equal(staged.stagedRevision, revision);
  assert.equal(staged.lifecycle, "disabled");
  assert.equal(staged.association, "unassociated");
  assert.equal(staged.activeRevision, null);
  assert.ok(await registry.readManifest(hostId, revision));
  assert.deepEqual(await checks.status(hostId), { pending: false, last: null });

  await assert.rejects(
    enrollment.attest(hostId, {
      revision,
      receiptId: randomUUID(),
      idempotencyKey: "attest",
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    }),
    /PdsEnrollmentConflict/,
  );
  await assert.rejects(
    enrollment.associate(hostId, {
      revision,
      attestationId: randomUUID(),
      idempotencyKey: "associate",
    }),
    /PdsEnrollmentConflict/,
  );

  assert.deepEqual(await registry.readHost(hostId), staged);
  assert.equal(await enrollment.status(hostId), null);
  assert.deepEqual(await db.read("pds_host_checks"), []);
  assert.deepEqual(await db.read("pds_host_enrollment_events"), []);
  assert.deepEqual(await db.read("pds_host_lifecycle_events"), []);
});

test("a checked staged-mode revision is refused enrollment and restaging as stock enrolls normally", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const db = await fixture(t);
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(db, keys, () => trust);
  const checks = createPdsOutboundCheckStore(
    db,
    () => trust,
    () => "policy",
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const candidate = host(
    "first",
    "did:web:first.example",
    "https://first.example",
  );
  const credentials = {
    outboundPassword: randomBytes(32).toString("base64url"),
    inboundToken: randomBytes(32).toString("base64url"),
  };
  const passing = {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  };
  const attestation = (revision, receiptId, idempotencyKey) => ({
    revision,
    receiptId,
    idempotencyKey,
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  await registry.stageHostWithCredentials(
    { host: { ...candidate, stagedIncomingMigration: true }, credentials },
    0,
    "stage-staged",
  );
  const stagedCheck = await checks.begin("first", 1);
  const stagedReceipt = await checks.complete(
    "first",
    1,
    stagedCheck.attemptId,
    passing,
  );
  await assert.rejects(
    enrollment.attest(
      "first",
      attestation(1, stagedReceipt.receiptId, "attest-staged"),
    ),
    /PdsEnrollmentConflict/,
  );
  assert.equal((await registry.readHost("first")).association, "unassociated");

  await registry.stageHostWithCredentials(
    { host: candidate, credentials },
    1,
    "stage-stock",
  );
  await checks.transitionPolicy("first", 2, 1, "policy");
  const stockCheck = await checks.begin("first", 2);
  const stockReceipt = await checks.complete(
    "first",
    2,
    stockCheck.attemptId,
    passing,
  );
  const stockAttestation = await enrollment.attest(
    "first",
    attestation(2, stockReceipt.receiptId, "attest-stock"),
  );
  const result = await enrollment.associate("first", {
    revision: 2,
    attestationId: stockAttestation.attestationId,
    idempotencyKey: "associate-stock",
  });
  assert.equal(result.association, "associated");
  assert.equal(
    (await registry.readManifest("first", 2)).manifest.stagedIncomingMigration,
    false,
  );
});

test("attestation and association consume exact fresh receipt once and preserve idempotent retries", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const db = await fixture(t);
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(db, keys, () => trust);
  let policy = "policy";
  const checks = createPdsOutboundCheckStore(
    db,
    () => trust,
    () => policy,
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const candidate = host(
    "first",
    "did:web:first.example",
    "https://first.example",
  );
  const credentials = {
    outboundPassword: randomBytes(32).toString("base64url"),
    inboundToken: randomBytes(32).toString("base64url"),
  };
  await registry.stageHostWithCredentials(
    { host: candidate, credentials },
    0,
    "stage",
  );
  const check = await checks.begin("first", 1);
  const receipt = await checks.complete("first", 1, check.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  const input = {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: "attest",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };
  await assert.rejects(
    enrollment.attest("first", { ...input, emptyStock: false }),
    /PdsEnrollmentConflict/,
  );
  await registry.stageHostWithCredentials(
    {
      host: host("second", "did:web:second.example", "https://second.example"),
      credentials: {
        ...credentials,
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage",
  );
  const otherCheck = await checks.begin("second", 1);
  const otherReceipt = await checks.complete(
    "second",
    1,
    otherCheck.attemptId,
    {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    },
  );
  assert.notEqual(
    otherReceipt.manifestFingerprint,
    receipt.manifestFingerprint,
  );
  await assert.rejects(
    enrollment.attest("second", input),
    /PdsEnrollmentConflict/,
  );
  const attestation = await enrollment.attest("first", input);
  assert.equal((await registry.readHost("first")).association, "unassociated");
  const request = {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: "associate",
  };
  const { eq } = await import("drizzle-orm");
  await db.update(
    "pds_host_checks",
    { receipt_expires_at: 0 },
    eq(db.tables.pds_host_checks.host_id, "first"),
  );
  await assert.rejects(
    enrollment.associate("first", request),
    /PdsEnrollmentConflict/,
  );
  await db.update(
    "pds_host_checks",
    { receipt_expires_at: receipt.expiresAt },
    eq(db.tables.pds_host_checks.host_id, "first"),
  );
  await assert.rejects(
    enrollment.associate("second", request),
    /PdsEnrollmentConflict/,
  );
  assert.equal((await registry.readHost("second")).activeRevision, null);
  const result = await enrollment.associate("first", request);
  assert.equal(result.association, "associated");
  assert.equal(result.inbound, "unproven");
  assert.equal((await registry.readHost("first")).lifecycle, "disabled");
  assert.deepEqual(
    (await enrollment.status("first")).associationReceipt,
    receipt,
  );
  const next = await checks.begin("first", 1);
  assert.deepEqual(
    (await enrollment.status("first")).associationReceipt,
    receipt,
  );
  await checks.complete("first", 1, next.attemptId, {
    publicDidOk: false,
    internalDidOk: false,
    publicMetadataOk: false,
    internalMetadataOk: false,
    adminAttempted: false,
    adminOk: false,
    reason: "network-error",
  });
  policy = "new-policy";
  await checks.transitionPolicy("first", 1, 1, policy);
  const historical = (await enrollment.status("first")).associationReceipt;
  assert.deepEqual(historical, receipt);
  const serialized = JSON.stringify(historical);
  assert.equal(serialized.includes(credentials.outboundPassword), false);
  assert.equal(serialized.includes(credentials.inboundToken), false);

  assert.deepEqual(await enrollment.attest("first", input), attestation);
  assert.deepEqual(await enrollment.associate("first", request), result);
  await assert.rejects(
    enrollment.associate("first", { ...request, idempotencyKey: "other" }),
    /PdsEnrollmentConflict/,
  );
  await assert.rejects(
    registry.stageHost(
      host("alias", "did:web:first.example", "https://different.example"),
      0,
      "alias",
    ),
    /PdsEnrollmentAliasConflict/,
  );
  await assert.rejects(
    registry.stageHost(candidate, 1, "edit"),
    /PdsAssociatedHostRestageUnsupported/,
  );
});

test("reverification invalidates unconsumed attestation, including failed successor", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const db = await fixture(t),
    keys = parsePdsRegistryKeyring({
      activeKeyId: "key",
      keys: { key: randomBytes(32).toString("base64") },
    });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(db, keys, () => trust),
    checks = createPdsOutboundCheckStore(
      db,
      () => trust,
      () => "policy",
    ),
    enrollment = createPdsEnrollment(db, registry, checks);
  await registry.stageHostWithCredentials(
    {
      host: host("first", "did:web:first.example", "https://first.example"),
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage",
  );
  const observation = {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  };
  const first = await checks.begin("first", 1),
    receipt = await checks.complete("first", 1, first.attemptId, observation);
  const attestation = await enrollment.attest("first", {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: "a",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  const next = await checks.begin("first", 1);
  const association = {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: "b",
  };
  await assert.rejects(
    enrollment.associate("first", association),
    /PdsEnrollmentConflict/,
  );
  await checks.complete("first", 1, next.attemptId, {
    ...observation,
    adminOk: false,
    reason: "admin-rejected",
  });
  await assert.rejects(
    enrollment.associate("first", association),
    /PdsEnrollmentConflict/,
  );
  assert.equal((await registry.readHost("first")).association, "unassociated");
});

test("competing alias staging and association serialize across connections", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const directory = mkdtempSync(join(tmpdir(), "entryway-enrollment-race-"));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const first = await openDatabase(config),
    second =
      first.backend === "postgresql" ? await openDatabase(config) : first;
  t.after(async () => {
    if (second !== first) await second.close();
    await first.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(first, keys, () => trust),
    other = createPdsRegistry(second, keys, () => trust);
  const checks = createPdsOutboundCheckStore(
      first,
      () => trust,
      () => "policy",
    ),
    enrollment = createPdsEnrollment(first, registry, checks);
  await registry.stageHostWithCredentials(
    {
      host: host("first", "did:web:first.example", "https://first.example"),
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage",
  );
  const check = await checks.begin("first", 1),
    receipt = await checks.complete("first", 1, check.attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
  const attestation = await enrollment.attest("first", {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: "attest",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  const secondChecks = createPdsOutboundCheckStore(
    second,
    () => trust,
    () => "policy",
  );
  const secondEnrollment = createPdsEnrollment(second, other, secondChecks);
  const results = await Promise.allSettled([
    enrollment.associate("first", {
      revision: 1,
      attestationId: attestation.attestationId,
      idempotencyKey: "associate",
    }),
    secondEnrollment.associate("first", {
      revision: 1,
      attestationId: attestation.attestationId,
      idempotencyKey: "associate-other",
    }),
    other.stageHost(
      host("alias", "did:web:first.example", "https://different.example"),
      0,
      "alias",
    ),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  const failed = results.filter((result) => result.status === "rejected");
  assert.equal(failed.length, 2);
  for (const result of failed)
    assert.match(result.reason.message, /PdsEnrollment(Alias)?Conflict/);
});

async function setupEnrollmentFixture(t, hostIds = ["first"]) {
  const { randomBytes } = await import("node:crypto");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const db = await fixture(t);
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "key",
    plcRotationKeyDid: "did:key:fixture",
  };
  const registry = createPdsRegistry(db, keys, () => trust);
  const checks = createPdsOutboundCheckStore(
    db,
    () => trust,
    () => "policy",
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const receipts = {};
  for (const [index, hostId] of hostIds.entries()) {
    await registry.stageHostWithCredentials(
      {
        host: {
          ...host(
            hostId,
            `did:web:${hostId}.example`,
            `https://${hostId}.example`,
          ),
          order: index + 1,
        },
        credentials: {
          outboundPassword: randomBytes(32).toString("base64url"),
          inboundToken: randomBytes(32).toString("base64url"),
        },
      },
      0,
      `stage-${hostId}`,
    );
    const attempt = await checks.begin(hostId, 1);
    receipts[hostId] = await checks.complete(hostId, 1, attempt.attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
  }
  return { db, registry, checks, enrollment, receipts };
}

test("existing-stock attestation defaults trustUnconfirmedEmails to false, supports true, and associates with importState pending", async (t) => {
  const digestA = "a".repeat(64);
  const digestB = "b".repeat(64);

  {
    const { registry, enrollment, receipts } = await setupEnrollmentFixture(t, [
      "default-trust",
    ]);
    const attestDefault = await enrollment.attest("default-trust", {
      revision: 1,
      receiptId: receipts["default-trust"].receiptId,
      idempotencyKey: "attest-default",
      onboardingMode: "existing-stock",
      exportDigest: digestA,
      expectedAccountCount: 5,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    assert.deepEqual(attestDefault, {
      attestationId: attestDefault.attestationId,
      hostId: "default-trust",
      revision: 1,
      receiptId: receipts["default-trust"].receiptId,
      expiresAt: receipts["default-trust"].expiresAt,
      association: "unassociated",
      inbound: "unproven",
      onboardingMode: "existing-stock",
      exportDigest: digestA,
      expectedAccountCount: 5,
      trustUnconfirmedEmails: false,
    });

    const statusDefault = await enrollment.status("default-trust");
    assert.equal(statusDefault.onboardingMode, "existing-stock");
    assert.equal(statusDefault.confirmed, "existing-stock-configuration");
    assert.equal(statusDefault.exportDigest, digestA);
    assert.equal(statusDefault.expectedAccountCount, 5);
    assert.equal(statusDefault.trustUnconfirmedEmails, false);
    assert.equal(statusDefault.usable, true);

    const associatedDefault = await enrollment.associate("default-trust", {
      revision: 1,
      attestationId: attestDefault.attestationId,
      idempotencyKey: "associate-default",
    });
    assert.deepEqual(associatedDefault, {
      hostId: "default-trust",
      revision: 1,
      attestationId: attestDefault.attestationId,
      association: "associated",
      lifecycle: "disabled",
      inbound: "unproven",
      onboardingMode: "existing-stock",
      importState: "pending",
    });
    const storedDefault = await registry.readHost("default-trust");
    assert.equal(storedDefault.onboardingMode, "existing-stock");
    assert.equal(storedDefault.importState, "pending");
    assert.equal((await enrollment.status("default-trust")).usable, false);
  }

  {
    const { registry, enrollment, receipts } = await setupEnrollmentFixture(t, [
      "explicit-trust",
    ]);
    const attestTrusted = await enrollment.attest("explicit-trust", {
      revision: 1,
      receiptId: receipts["explicit-trust"].receiptId,
      idempotencyKey: "attest-trusted",
      onboardingMode: "existing-stock",
      emptyStock: false,
      exportDigest: digestB,
      expectedAccountCount: 12,
      trustUnconfirmedEmails: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    assert.equal(attestTrusted.onboardingMode, "existing-stock");
    assert.equal(attestTrusted.trustUnconfirmedEmails, true);
    assert.equal(attestTrusted.expectedAccountCount, 12);
    const statusTrusted = await enrollment.status("explicit-trust");
    assert.equal(statusTrusted.onboardingMode, "existing-stock");
    assert.equal(statusTrusted.confirmed, "existing-stock-configuration");
    assert.equal(statusTrusted.trustUnconfirmedEmails, true);
    const associatedTrusted = await enrollment.associate("explicit-trust", {
      revision: 1,
      attestationId: attestTrusted.attestationId,
      idempotencyKey: "associate-trusted",
    });
    assert.equal(associatedTrusted.onboardingMode, "existing-stock");
    assert.equal(associatedTrusted.importState, "pending");
    const storedTrusted = await registry.readHost("explicit-trust");
    assert.equal(storedTrusted.onboardingMode, "existing-stock");
    assert.equal(storedTrusted.importState, "pending");
  }
});

test("legacy emptyStock attestation preserves canonical request, status, and association defaults", async (t) => {
  const { eq } = await import("drizzle-orm");
  const { db, registry, enrollment, receipts } = await setupEnrollmentFixture(
    t,
    ["empty", "legacy-row"],
  );

  const attested = await enrollment.attest("empty", {
    revision: 1,
    receiptId: receipts.empty.receiptId,
    idempotencyKey: "attest-empty",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  assert.equal(attested.onboardingMode, "empty-stock");
  const [event] = await db.read("pds_host_enrollment_events", {
    where: eq(db.tables.pds_host_enrollment_events.id, attested.attestationId),
  });
  assert.equal(
    event.request,
    JSON.stringify([1, receipts.empty.receiptId, true, true, true, true]),
  );

  const status = await enrollment.status("empty");
  assert.equal(status.onboardingMode, "empty-stock");
  assert.equal(status.confirmed, "empty-stock-configuration");
  assert.equal("exportDigest" in status, false);
  assert.equal("expectedAccountCount" in status, false);
  assert.equal("trustUnconfirmedEmails" in status, false);

  const associated = await enrollment.associate("empty", {
    revision: 1,
    attestationId: attested.attestationId,
    idempotencyKey: "associate-empty",
  });
  assert.deepEqual(associated, {
    hostId: "empty",
    revision: 1,
    attestationId: attested.attestationId,
    association: "associated",
    lifecycle: "disabled",
    inbound: "unproven",
    onboardingMode: "empty-stock",
    importState: "none",
  });
  const stored = await registry.readHost("empty");
  assert.equal(stored.onboardingMode, "empty-stock");
  assert.equal(stored.importState, "none");

  // Simulate a pre-Phase-1 stored attestation JSON row without onboardingMode.
  const legacyAttest = await enrollment.attest("legacy-row", {
    revision: 1,
    receiptId: receipts["legacy-row"].receiptId,
    idempotencyKey: "attest-legacy",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  const [legacyRow] = await db.read("pds_host_enrollment_events", {
    where: eq(
      db.tables.pds_host_enrollment_events.id,
      legacyAttest.attestationId,
    ),
  });
  const stripped = JSON.parse(legacyRow.result);
  delete stripped.onboardingMode;
  await db.update(
    "pds_host_enrollment_events",
    { result: JSON.stringify(stripped) },
    eq(db.tables.pds_host_enrollment_events.id, legacyAttest.attestationId),
  );
  const legacyStatus = await enrollment.status("legacy-row");
  assert.equal(legacyStatus.onboardingMode, "empty-stock");
  assert.equal(legacyStatus.confirmed, "empty-stock-configuration");
  const legacyAssociated = await enrollment.associate("legacy-row", {
    revision: 1,
    attestationId: legacyAttest.attestationId,
    idempotencyKey: "associate-legacy",
  });
  assert.equal(legacyAssociated.onboardingMode, "empty-stock");
  assert.equal(legacyAssociated.importState, "none");
});

test("attestation rejects invalid modes, malformed existing-stock fields, and contradictory replays before replay", async (t) => {
  const { db, registry, enrollment, receipts } = await setupEnrollmentFixture(
    t,
    ["first"],
  );
  const validExisting = {
    revision: 1,
    receiptId: receipts.first.receiptId,
    idempotencyKey: "attest-existing",
    onboardingMode: "existing-stock",
    exportDigest: "0123456789abcdef".repeat(4),
    expectedAccountCount: 5,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };

  const invalidPayloads = [
    { ...validExisting, emptyStock: true },
    { ...validExisting, onboardingMode: "unknown-mode" },
    { ...validExisting, onboardingMode: 42 },
    { ...validExisting, exportDigest: "a".repeat(63) },
    { ...validExisting, exportDigest: "g".repeat(64) },
    { ...validExisting, exportDigest: "A".repeat(64) },
    { ...validExisting, exportDigest: 123 },
    { ...validExisting, exportDigest: undefined },
    { ...validExisting, expectedAccountCount: 0 },
    { ...validExisting, expectedAccountCount: -2 },
    { ...validExisting, expectedAccountCount: 1.5 },
    { ...validExisting, expectedAccountCount: Number.NaN },
    { ...validExisting, expectedAccountCount: "5" },
    { ...validExisting, expectedAccountCount: undefined },
    { ...validExisting, trustUnconfirmedEmails: "true" },
    { ...validExisting, trustUnconfirmedEmails: 1 },
    { ...validExisting, trustUnconfirmedEmails: null },
    {
      revision: 1,
      receiptId: receipts.first.receiptId,
      idempotencyKey: "bad-empty-mode",
      onboardingMode: "empty-stock",
      emptyStock: false,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
    {
      revision: 1,
      receiptId: receipts.first.receiptId,
      idempotencyKey: "empty-with-digest",
      emptyStock: true,
      exportDigest: "a".repeat(64),
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
    {
      revision: 1,
      receiptId: receipts.first.receiptId,
      idempotencyKey: "empty-with-count",
      emptyStock: true,
      expectedAccountCount: 1,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
    {
      revision: 1,
      receiptId: receipts.first.receiptId,
      idempotencyKey: "empty-with-trust",
      emptyStock: true,
      trustUnconfirmedEmails: false,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
  ];
  for (const payload of invalidPayloads) {
    await assert.rejects(
      enrollment.attest("first", payload),
      /PdsEnrollmentConflict/,
    );
  }
  assert.deepEqual(await db.read("pds_host_enrollment_events"), []);
  assert.equal((await registry.readHost("first")).association, "unassociated");

  // Record valid existing-stock attestation, then test idempotent replay and conflicts.
  const attested = await enrollment.attest("first", validExisting);
  assert.deepEqual(await enrollment.attest("first", validExisting), attested);
  // Omitted trustUnconfirmedEmails canonicalizes identically to false.
  assert.deepEqual(
    await enrollment.attest("first", {
      ...validExisting,
      trustUnconfirmedEmails: false,
    }),
    attested,
  );
  assert.equal((await db.read("pds_host_enrollment_events")).length, 1);

  const conflictReplays = [
    { ...validExisting, exportDigest: "f".repeat(64) },
    { ...validExisting, expectedAccountCount: 6 },
    { ...validExisting, trustUnconfirmedEmails: true },
    {
      revision: 1,
      receiptId: receipts.first.receiptId,
      idempotencyKey: validExisting.idempotencyKey,
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
    // Pre-replay validation rejects malformed payloads even on an existing idempotencyKey.
    { ...validExisting, emptyStock: true },
    { ...validExisting, expectedAccountCount: 0 },
    { ...validExisting, exportDigest: "bad" },
    { ...validExisting, trustUnconfirmedEmails: "yes" },
  ];
  for (const payload of conflictReplays) {
    await assert.rejects(
      enrollment.attest("first", payload),
      /PdsEnrollmentConflict/,
    );
  }
  assert.equal((await db.read("pds_host_enrollment_events")).length, 1);
});

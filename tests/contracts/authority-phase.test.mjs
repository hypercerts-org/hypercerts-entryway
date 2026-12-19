import assert from "node:assert/strict";
import test from "node:test";
import { sql } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

test("concurrent first startups share one bootstrap phase", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-phase-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A fresh database: a clone of the migrated template would skip the race.
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
    { fresh: true },
  );
  const [first, second] = await Promise.all([
    openDatabase(config),
    openDatabase(config),
  ]);
  const rows = await first.read("authority_phase");
  assert.deepEqual(
    rows.map(({ id, phase, generation }) => ({ id, phase, generation })),
    [{ id: 1, phase: "bootstrap", generation: 1 }],
  );
  await first.close();
  await second.close();
});

test("an unknown authority phase fails closed", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-phase-invalid-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  await db.execute(sql`UPDATE authority_phase SET phase = 'unknown'`, "run");
  await db.close();
  await assert.rejects(openDatabase(config), /authority phase/);
});

test("a registry authority without its phase marker fails closed", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-phase-missing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  await db.execute(sql`DELETE FROM authority_phase`, "run");
  await db.close();
  await assert.rejects(openDatabase(config), /authority phase/);
});

test("bootstrap probe is bounded, reads through a writer and rejects a stale phase", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-phase-probe-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  const peer = await openDatabase(config);
  t.after(async () => {
    await peer.close();
    await db.close();
  });
  let entered, release;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const writer = peer.transact(async () => {
    entered();
    await wait;
  });
  await started;
  try {
    assert.equal(await db.probeBootstrap(1000), true);
  } finally {
    release();
    await writer;
  }
  await db.execute(
    sql`UPDATE authority_phase SET phase = 'registry-serving', generation = 2 WHERE id = 1`,
    "run",
  );
  assert.equal(await db.probeBootstrap(1000), false);
  assert.equal(await db.probe(1000), true);
});

test("authority phase activation refuses while an associated host has a pending import and succeeds once complete", async (t) => {
  const { randomBytes } = await import("node:crypto");
  const { eq } = await import("drizzle-orm");
  const { parsePdsRegistryKeyring } =
    await import("../../dist/src/database/pds-registry-crypto.js");
  const { createPdsRegistry } =
    await import("../../dist/src/database/drizzle/pds-registry.js");
  const { createPdsOutboundCheckStore } =
    await import("../../dist/src/database/drizzle/pds-registry-checks.js");
  const { createPdsEnrollment } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment.js");
  const { createPdsHealthStore } =
    await import("../../dist/src/database/drizzle/pds-health.js");
  const { createPdsLifecycle } =
    await import("../../dist/src/database/drizzle/pds-lifecycle.js");
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");

  const directory = mkdtempSync(join(tmpdir(), "entryway-phase-import-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  t.after(() => db.close());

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
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    createPdsHealthStore(db),
    () => trust,
    () => "policy",
  );
  const phase = createAuthorityPhase(db, lifecycle, async () => {});

  await registry.stageHostWithCredentials(
    {
      host: {
        hostId: "existing",
        serviceDid: "did:web:existing.example",
        publicUrl: "https://existing.example",
        internalUrl: "https://existing.example",
        order: 1,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage-existing",
  );
  const attempt = await checks.begin("existing", 1);
  const receipt = await checks.complete("existing", 1, attempt.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  const attestation = await enrollment.attest("existing", {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: "attest-existing",
    onboardingMode: "existing-stock",
    exportDigest: "a".repeat(64),
    expectedAccountCount: 3,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  await enrollment.associate("existing", {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: "associate-existing",
  });

  await assert.rejects(
    phase.activate(1, "activate-pending"),
    /AuthorityPhaseImportPending/,
  );
  assert.deepEqual(await phase.read(), { phase: "bootstrap", generation: 1 });
  assert.equal((await db.read("authority_phase_events")).length, 0);

  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "existing"),
  );
  assert.deepEqual(await phase.activate(1, "activate-complete"), {
    phase: "registry-serving",
    generation: 2,
  });
  assert.deepEqual(await phase.read(), {
    phase: "registry-serving",
    generation: 2,
  });
});

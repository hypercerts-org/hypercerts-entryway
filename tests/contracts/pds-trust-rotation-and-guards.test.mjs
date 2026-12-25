import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAdminOperations } from "../../dist/src/features/admin/operations.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsPlacement } from "../../dist/src/database/drizzle/pds-placement.js";
import {
  pdsRegistryTrustStatus,
  verifyAuthorityIdentity,
} from "../../dist/src/database/pds-registry-bootstrap.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  passingRegistryObservation,
  seedRegistry,
} from "../support/registry-fixture.mjs";
import {
  backupSqliteAuthority,
  verifyAuthorityDatabase,
} from "../../scripts/authority-backup.mjs";

const execFileAsync = promisify(execFile);

const initialTrust = {
  issuer: "https://entryway.example",
  serviceDid: "did:web:entryway.example",
  jwtPublicKeyHex:
    "02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  plcRotationKeyDid:
    "did:key:zQ3shInitialHotKey1111111111111111111111111111111",
};
const rotatedJwtTrust = {
  ...initialTrust,
  jwtPublicKeyHex:
    "03bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
};
const rotatedPlcTrust = {
  ...rotatedJwtTrust,
  plcRotationKeyDid:
    "did:key:zQ3shRotatedHotKey2222222222222222222222222222222",
};

const hostConfig = {
  hostId: "pds1",
  serviceDid: "did:web:pds1.example",
  publicUrl: "https://pds1.example",
  internalUrl: "https://pds1.internal",
  order: 1,
};

const policyFor = () => "a".repeat(64);

async function setupSeededFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-trust-guard-"));
  const sqlitePath = join(directory, "authority.sqlite");
  const configuration = await testDatabaseConfiguration(sqlitePath);
  const db = await openDatabase(configuration);
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const keyBytes = randomBytes(32).toString("base64");
  const keyringJson = { activeKeyId: "k1", keys: { k1: keyBytes } };
  const keyring = parsePdsRegistryKeyring(keyringJson);
  const keyringFile = join(directory, "keyring.json");
  writeFileSync(keyringFile, JSON.stringify(keyringJson), { mode: 0o600 });
  chmodSync(keyringFile, 0o600);

  let currentTrust = initialTrust;
  const trustFn = () => currentTrust;
  const seeded = await seedRegistry(
    db,
    [
      {
        id: hostConfig.hostId,
        did: hostConfig.serviceDid,
        url: hostConfig.publicUrl,
        internalUrl: hostConfig.internalUrl,
        order: hostConfig.order,
        adminPassword: `outbound-${randomBytes(12).toString("hex")}`,
      },
    ],
    {
      keyring,
      trust: initialTrust,
      policy: policyFor,
    },
  );
  const registry = createPdsRegistry(db, keyring, trustFn);
  const checks = createPdsOutboundCheckStore(db, trustFn, policyFor);
  const enrollment = createPdsEnrollment(db, registry, checks);
  const health = createPdsHealthStore(db);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    trustFn,
    policyFor,
  );
  const placement = createPdsPlacement(db, trustFn, policyFor, keyring);
  return {
    directory,
    sqlitePath,
    configuration,
    db,
    keyringFile,
    keyBytes,
    seeded,
    registry,
    checks,
    enrollment,
    lifecycle,
    placement,
    setTrust(next) {
      currentTrust = next;
    },
  };
}

test("trust rotation fails closed until a trust successor revision is checked and promoted", async (t) => {
  const fx = await setupSeededFixture(t);
  assert.deepEqual(await pdsRegistryTrustStatus(fx.db, initialTrust), {
    ready: true,
    mismatchedHostIds: [],
  });
  assert.ok(await fx.placement.resolveAuthenticated("pds1", 1, policyFor));
  assert.equal((await fx.lifecycle.candidates("pds1")).length, 1);

  // Rotate JWT signing key: active revision 1 no longer matches live trust.
  fx.setTrust(rotatedJwtTrust);
  assert.deepEqual(await pdsRegistryTrustStatus(fx.db, rotatedJwtTrust), {
    ready: false,
    mismatchedHostIds: ["pds1"],
  });
  // Fail closed on placement & authenticated host resolution before promotion.
  assert.equal(
    await fx.placement.resolveAuthenticated("pds1", 1, policyFor),
    undefined,
  );
  await assert.rejects(
    () => fx.lifecycle.candidates("pds1"),
    /PdsLifecycleIneligible/,
  );
  // Policy status reports unauthorized instead of crashing with PdsHostRevisionConflict,
  // and admin operations return policyAction: null instead of routing to a failing check.
  const stalePolicy = await fx.checks.policyStatus("pds1");
  assert.equal(stalePolicy.authorized, false);
  const adminOps = createAdminOperations({
    config: {
      issuer: rotatedJwtTrust.issuer,
      serviceDid: rotatedJwtTrust.serviceDid,
      jwtPublicHex: rotatedJwtTrust.jwtPublicKeyHex,
      plcRotationKeyDid: rotatedJwtTrust.plcRotationKeyDid,
      adminPassword: "admin-password",
    },
    trust: () => rotatedJwtTrust,
    registry: fx.registry,
    checks: fx.checks,
    enrollment: fx.enrollment,
    health: fx.health,
  });
  const skewedHostDetail = await adminOps.getPdsHost("pds1");
  assert.equal(skewedHostDetail.policy?.authorized, false);
  assert.equal(skewedHostDetail.policyAction, null);
  const skewedList = await adminOps.listPdsHosts();
  assert.equal(skewedList.hosts[0]?.policyAction, null);
  // Checking revision 1 directly still refuses stale trust.
  await assert.rejects(
    () => fx.checks.begin("pds1", 1),
    /PdsHostRevisionConflict/,
  );

  // Stage a trust-only successor revision (no mode/credential edits needed).
  const stagedJwt = await fx.registry.stageHostWithCredentials(
    { host: hostConfig, credentials: {} },
    1,
    "trust-jwt-rotate-1",
  );
  assert.equal(stagedJwt.revision, 2);
  const successor = await fx.enrollment.successor("pds1");
  assert.deepEqual(successor.candidate, { revision: 2, changes: ["trust"] });

  const { attemptId } = await fx.checks.begin("pds1", 2);
  const receipt = await fx.checks.complete(
    "pds1",
    2,
    attemptId,
    passingRegistryObservation,
  );
  const promoted = await fx.enrollment.promote("pds1", {
    revision: 2,
    receiptId: receipt.receiptId,
    idempotencyKey: "promote-trust-jwt-2",
    configurationApplied: true,
    restartedBeforeCheck: true,
  });
  assert.deepEqual(promoted.changes, ["trust"]);
  assert.deepEqual(await pdsRegistryTrustStatus(fx.db, rotatedJwtTrust), {
    ready: true,
    mismatchedHostIds: [],
  });
  assert.ok(await fx.placement.resolveAuthenticated("pds1", 2, policyFor));
  assert.ok(
    await fx.placement.resolveAuthenticatedCurrent("pds1", 1, policyFor),
  );

  // Now rotate Entryway hot PLC key and repeat successor promotion to rev 3.
  fx.setTrust(rotatedPlcTrust);
  assert.deepEqual(await pdsRegistryTrustStatus(fx.db, rotatedPlcTrust), {
    ready: false,
    mismatchedHostIds: ["pds1"],
  });
  assert.equal(
    await fx.placement.resolveAuthenticated("pds1", 2, policyFor),
    undefined,
  );
  const stagedPlc = await fx.registry.stageHostWithCredentials(
    { host: hostConfig, credentials: {} },
    2,
    "trust-plc-rotate-2",
  );
  assert.equal(stagedPlc.revision, 3);
  const plcCheck = await fx.checks.begin("pds1", 3);
  const plcReceipt = await fx.checks.complete(
    "pds1",
    3,
    plcCheck.attemptId,
    passingRegistryObservation,
  );
  const plcPromoted = await fx.enrollment.promote("pds1", {
    revision: 3,
    receiptId: plcReceipt.receiptId,
    idempotencyKey: "promote-trust-plc-3",
    configurationApplied: true,
    restartedBeforeCheck: true,
  });
  assert.deepEqual(plcPromoted.changes, ["trust"]);
  assert.deepEqual(await pdsRegistryTrustStatus(fx.db, rotatedPlcTrust), {
    ready: true,
    mismatchedHostIds: [],
  });
});

test("authority identity mismatch fails closed on startup check and successor staging", async (t) => {
  const fx = await setupSeededFixture(t);
  await verifyAuthorityIdentity(fx.db, {
    issuer: initialTrust.issuer,
    serviceDid: initialTrust.serviceDid,
  });
  await assert.rejects(
    () =>
      verifyAuthorityIdentity(fx.db, {
        issuer: "https://other.example",
        serviceDid: initialTrust.serviceDid,
      }),
    /AuthorityIdentityConflict/,
  );
  await assert.rejects(
    () =>
      verifyAuthorityIdentity(fx.db, {
        issuer: initialTrust.issuer,
        serviceDid: "did:web:other.example",
      }),
    /AuthorityIdentityConflict/,
  );
  fx.setTrust({ ...initialTrust, issuer: "https://other.example" });
  await assert.rejects(
    () =>
      fx.registry.stageHostWithCredentials(
        { host: hostConfig, credentials: {} },
        1,
        "wrong-issuer-stage",
      ),
    /AuthorityIdentityConflict/,
  );
  // Staging a brand-new host under a conflicting authority identity also fails closed atomically.
  await assert.rejects(
    () =>
      fx.registry.stageHostWithCredentials(
        {
          host: {
            hostId: "pds2",
            serviceDid: "did:web:pds2.example.test",
            publicUrl: "https://pds2.example.test",
            internalUrl: "https://pds2.example.test",
            order: 2,
          },
          credentials: {
            outboundPassword: "outbound-pds2-password",
            inboundToken: randomBytes(32).toString("base64url"),
          },
        },
        0,
        "wrong-issuer-new-host",
      ),
    /AuthorityIdentityConflict/,
  );
});

test("authority-backup verify validates DB, trust, and AES-GCM decryption on both dialects", async (t) => {
  const fx = await setupSeededFixture(t);
  const baseOptions =
    fx.configuration.backend === "postgresql"
      ? { backend: "postgresql", databaseUrl: fx.configuration.url }
      : { backend: "sqlite", sqlitePath: fx.sqlitePath };

  const ok = await verifyAuthorityDatabase({
    ...baseOptions,
    keyringFile: fx.keyringFile,
    issuer: initialTrust.issuer,
    serviceDid: initialTrust.serviceDid,
    jwtPublicKeyHex: initialTrust.jwtPublicKeyHex,
    plcRotationKeyDid: initialTrust.plcRotationKeyDid,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.schemaMatchesRelease, true);
  assert.equal(ok.keyringVerified, true);
  assert.ok(ok.decryptedRowCount >= 1);
  assert.deepEqual(ok.trustMismatchedHostIds, []);
  assert.equal(ok.counts.pdsHosts, 1);
  // Sanitized report never exposes raw key bytes or outbound credentials.
  const serialized = JSON.stringify(ok);
  assert.equal(serialized.includes(fx.keyBytes), false);
  assert.equal(serialized.includes("outbound-"), false);

  // Tampered saved manifest fingerprint fails backup verification AND does not crash admin fleet listing.
  await fx.db.update(
    "pds_host_manifests",
    { fingerprint: "tampered-fingerprint" },
    undefined,
  );
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        keyringFile: fx.keyringFile,
      }),
    /InvalidPdsRegistryManifest/,
  );
  const adminOps = createAdminOperations({
    config: {
      issuer: initialTrust.issuer,
      serviceDid: initialTrust.serviceDid,
      jwtPublicHex: initialTrust.jwtPublicKeyHex,
      plcRotationKeyDid: initialTrust.plcRotationKeyDid,
      adminPassword: "admin-password",
    },
    trust: () => initialTrust,
    registry: fx.registry,
    checks: fx.checks,
    enrollment: fx.enrollment,
    health: fx.health,
  });
  const hostsWithTamperedManifest = await adminOps.listPdsHosts();
  assert.equal(hostsWithTamperedManifest.hosts.length, 1);
  assert.equal(hostsWithTamperedManifest.hosts[0].policyAction, null);
  // Restore valid manifest before continuing verification checks.
  const validManifest = await fx.registry.readHostRevision("pds1", 1);
  assert.ok(validManifest);
  const { pdsRegistryManifest } =
    await import("../../dist/src/database/pds-registry-manifest.js");
  const expectedManifest = pdsRegistryManifest(validManifest, initialTrust);
  await fx.db.update(
    "pds_host_manifests",
    { fingerprint: expectedManifest.fingerprint },
    undefined,
  );

  // Malformed resend_webhook_settings row (empty nonce) fails keyring verification.
  await fx.db.insert("resend_webhook_settings", {
    id: "default",
    enabled: false,
    key_id: "k1",
    nonce: "",
    ciphertext: "abcd",
    tag: "ef01",
    updated_at: Date.now(),
    updated_by_did: "did:plc:operator",
  });
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        keyringFile: fx.keyringFile,
      }),
    /InvalidPdsRegistryCredential/,
  );
  await fx.db.remove("resend_webhook_settings");

  // Wrong issuer fails closed.
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        issuer: "https://wrong.example",
      }),
    /AuthorityIdentityConflict/,
  );
  // Wrong JWT trust key fails closed unless allowTrustMismatch is set.
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        jwtPublicKeyHex: rotatedJwtTrust.jwtPublicKeyHex,
      }),
    /AuthorityTrustMismatch/,
  );
  const allowedMismatch = await verifyAuthorityDatabase({
    ...baseOptions,
    jwtPublicKeyHex: rotatedJwtTrust.jwtPublicKeyHex,
    allowTrustMismatch: true,
  });
  assert.deepEqual(allowedMismatch.trustMismatchedHostIds, ["pds1"]);

  // Missing keyring key ID fails closed.
  const missingKeyFile = join(fx.directory, "missing-key.json");
  writeFileSync(
    missingKeyFile,
    JSON.stringify({
      activeKeyId: "k2",
      keys: { k2: randomBytes(32).toString("base64") },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        keyringFile: missingKeyFile,
      }),
    /PdsRegistryKeyUnavailable/,
  );

  // Same key ID with wrong key bytes fails closed via real AES-256-GCM decrypt check.
  const wrongBytesKeyFile = join(fx.directory, "wrong-bytes.json");
  writeFileSync(
    wrongBytesKeyFile,
    JSON.stringify({
      activeKeyId: "k1",
      keys: { k1: randomBytes(32).toString("base64") },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        ...baseOptions,
        keyringFile: wrongBytesKeyFile,
      }),
    /InvalidPdsRegistryCredential/,
  );
});

test("SQLite online backup succeeds and startup fails closed on corrupt or FK-broken SQLite backups", async (t) => {
  const fx = await setupSeededFixture(t);
  if (fx.configuration.backend !== "sqlite") {
    t.skip("SQLite-specific backup and integrity guard checks");
    return;
  }
  const backupPath = join(fx.directory, "restored.sqlite");
  const result = await backupSqliteAuthority({
    sourcePath: fx.sqlitePath,
    outputPath: backupPath,
    keyringFile: fx.keyringFile,
    issuer: initialTrust.issuer,
    serviceDid: initialTrust.serviceDid,
    jwtPublicKeyHex: initialTrust.jwtPublicKeyHex,
    plcRotationKeyDid: initialTrust.plcRotationKeyDid,
  });
  assert.equal(result.ok, true);
  assert.equal(result.integrity, "ok");
  assert.equal(result.foreignKeys, "ok");
  assert.match(result.sha256, /^[0-9a-f]{64}$/);
  let backupBytes;
  const backupFd = openSync(
    backupPath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    assert.equal(fstatSync(backupFd).mode & 0o777, 0o600);
    backupBytes = readFileSync(backupFd);
  } finally {
    closeSync(backupFd);
  }
  // Refuses silent overwrite without force, including dangling symlinks.
  await assert.rejects(
    () =>
      backupSqliteAuthority({
        sourcePath: fx.sqlitePath,
        outputPath: backupPath,
      }),
    /BackupDestinationExists/,
  );
  // Refuses overwriting the live source database, directory-symlink aliases, or WAL/SHM companions even with force.
  await assert.rejects(
    () =>
      backupSqliteAuthority({
        sourcePath: fx.sqlitePath,
        outputPath: fx.sqlitePath,
        force: true,
      }),
    /InvalidBackupDestination/,
  );
  const dirAlias = join(fx.directory, "dir-alias");
  symlinkSync(fx.directory, dirAlias);
  await assert.rejects(
    () =>
      backupSqliteAuthority({
        sourcePath: fx.sqlitePath,
        outputPath: join(dirAlias, "authority.sqlite"),
        force: true,
      }),
    /InvalidBackupDestination/,
  );
  for (const suffix of ["-wal", "-shm"]) {
    await assert.rejects(
      () =>
        backupSqliteAuthority({
          sourcePath: fx.sqlitePath,
          outputPath: `${fx.sqlitePath}${suffix}`,
          force: true,
        }),
      /InvalidBackupDestination/,
    );
  }
  const danglingSymlink = join(fx.directory, "dangling.sqlite");
  symlinkSync(join(fx.directory, "nonexistent-target.sqlite"), danglingSymlink);
  await assert.rejects(
    () =>
      backupSqliteAuthority({
        sourcePath: fx.sqlitePath,
        outputPath: danglingSymlink,
      }),
    /BackupDestinationExists/,
  );
  await assert.rejects(
    () =>
      backupSqliteAuthority({
        sourcePath: fx.sqlitePath,
        outputPath: danglingSymlink,
        force: true,
      }),
    /InvalidBackupDestination/,
  );

  // CLI stderr never leaks raw positional secrets or driver internals.
  const fakeSecret = "f".repeat(64);
  let cliError;
  try {
    await execFileAsync(process.execPath, [
      "scripts/authority-backup.mjs",
      "verify",
      fakeSecret,
    ]);
  } catch (error) {
    cliError = error;
  }
  assert.ok(cliError);
  assert.equal(cliError.stderr.includes(fakeSecret), false);
  assert.deepEqual(JSON.parse(cliError.stderr), {
    ok: false,
    error: "UnexpectedArgument",
  });

  // Opening a SQLite backup with a foreign-key violation fails closed at startup.
  const fkBrokenPath = join(fx.directory, "fk-broken.sqlite");
  await backupSqliteAuthority({
    sourcePath: fx.sqlitePath,
    outputPath: fkBrokenPath,
  });
  const raw = new Database(fkBrokenPath);
  raw.pragma("foreign_keys = OFF");
  raw
    .prepare("INSERT INTO account_bindings (did, user_id) VALUES (?, ?)")
    .run("did:plc:dangling000000000000000", "missing-user-id");
  raw.close();
  await assert.rejects(
    () =>
      openDatabase({
        backend: "sqlite",
        mode: "single-node",
        path: fkBrokenPath,
      }),
    (error) => error?.code === "SchemaConflict",
  );
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        backend: "sqlite",
        sqlitePath: fkBrokenPath,
      }),
    /DatabaseIntegrityConflict/,
  );

  // Tampered or missing __drizzle_migrations journal fails closed under default schema policy.
  const tamperedJournalPath = join(fx.directory, "tampered-journal.sqlite");
  await backupSqliteAuthority({
    sourcePath: fx.sqlitePath,
    outputPath: tamperedJournalPath,
  });
  const journalDb = new Database(tamperedJournalPath);
  journalDb
    .prepare("UPDATE __drizzle_migrations SET hash = 'tampered' WHERE id = 1")
    .run();
  journalDb.close();
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        backend: "sqlite",
        sqlitePath: tamperedJournalPath,
      }),
    /SchemaConflict/,
  );
  const driftedJournalOk = await verifyAuthorityDatabase({
    backend: "sqlite",
    sqlitePath: tamperedJournalPath,
    allowSchemaDrift: true,
  });
  assert.equal(driftedJournalOk.schemaMatchesRelease, false);

  const missingJournalPath = join(fx.directory, "missing-journal.sqlite");
  await backupSqliteAuthority({
    sourcePath: fx.sqlitePath,
    outputPath: missingJournalPath,
  });
  const dropJournalDb = new Database(missingJournalPath);
  dropJournalDb.exec("DROP TABLE __drizzle_migrations");
  dropJournalDb.close();
  await assert.rejects(
    () =>
      verifyAuthorityDatabase({
        backend: "sqlite",
        sqlitePath: missingJournalPath,
      }),
    /SchemaConflict/,
  );

  // Opening a SQLite file with an intact header but corrupted B-tree page
  // reaches PRAGMA quick_check(1) and fails closed with DatabaseIntegrityConflict.
  const corruptPagePath = join(fx.directory, "corrupt-page.sqlite");
  const bytes = Buffer.from(backupBytes);
  assert.ok(bytes.length >= 8192);
  bytes.fill(0xff, 4096, 8192);
  writeFileSync(corruptPagePath, bytes);
  await assert.rejects(
    () =>
      openDatabase({
        backend: "sqlite",
        mode: "single-node",
        path: corruptPagePath,
      }),
    /DatabaseIntegrityConflict/,
  );

  // Opening a truncated / non-SQLite file also fails closed at startup.
  const corruptPath = join(fx.directory, "corrupt.sqlite");
  writeFileSync(corruptPath, Buffer.from("SQLite format 3\0corrupted-bytes"));
  await assert.rejects(() =>
    openDatabase({
      backend: "sqlite",
      mode: "single-node",
      path: corruptPath,
    }),
  );
});

#!/usr/bin/env node
// Consistent online SQLite backup and dual-dialect (SQLite / PostgreSQL)
// authority backup verification. Never emits private keys, passwords, tokens,
// emails, or raw credential ciphertexts.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { pdsRegistryManifest } from "../dist/src/database/pds-registry-manifest.js";
import { Client } from "pg";
import { parseManifestTrust } from "../dist/src/database/pds-registry-bootstrap.js";
import {
  decryptPdsCredential,
  parsePdsRegistryKeyring,
} from "../dist/src/database/pds-registry-crypto.js";
import { readProtectedJson } from "../dist/src/protected-json.js";

const MAX_KEYRING_BYTES = 16_384;
const DATABASE_DIST_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../dist/src/database",
);
const SCHEMA_DIR = join(DATABASE_DIST_DIR, "schema");
const MIGRATIONS_DIR = join(DATABASE_DIST_DIR, "migrations");

const compareStrings = (left, right) =>
  left < right ? -1 : Number(left > right);

function expectedSchemaIdentity(backend) {
  const sqlText = readFileSync(join(SCHEMA_DIR, `${backend}.sql`), "utf8");
  return createHash("sha256").update(sqlText).digest("hex");
}

function sha256File(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("InvalidBackupSource");
    const content = readFileSync(fd);
    return {
      sha256: createHash("sha256").update(content).digest("hex"),
      bytes: stat.size,
    };
  } finally {
    closeSync(fd);
  }
}

function assertRegularSource(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("InvalidBackupSource");
    return stat;
  } finally {
    closeSync(fd);
  }
}

function createPrivateTempFile(path) {
  const fd = openSync(
    path,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_RDWR |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

function ensurePrivateRegularFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("InvalidBackupDestination");
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function tryLstat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function assertSafeBackupDestination(
  sourcePath,
  sourceStat,
  outputPath,
  force,
) {
  const sourceReal = realpathSync(sourcePath);
  const outputParentReal = realpathSync(dirname(outputPath));
  const canonicalOutput = join(outputParentReal, basename(outputPath));
  const forbiddenPaths = new Set([
    sourceReal,
    `${sourceReal}-wal`,
    `${sourceReal}-shm`,
  ]);
  if (forbiddenPaths.has(canonicalOutput))
    throw new Error("InvalidBackupDestination");

  const existing = tryLstat(outputPath);
  if (!existing) return;
  if (force && (existing.isSymbolicLink() || !existing.isFile()))
    throw new Error("InvalidBackupDestination");
  if (sameFileIdentity(existing, sourceStat))
    throw new Error("InvalidBackupDestination");
  for (const suffix of ["-wal", "-shm"]) {
    const companion = tryLstat(`${sourceReal}${suffix}`);
    if (companion && sameFileIdentity(existing, companion))
      throw new Error("InvalidBackupDestination");
  }
}

function commitBackupFile(tempPath, outputPath, force) {
  if (force) {
    renameSync(tempPath, outputPath);
    return;
  }
  try {
    linkSync(tempPath, outputPath);
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error("BackupDestinationExists");
    throw error;
  }
  unlinkSync(tempPath);
}

function summarizeArrival(row, signedKindsByOp) {
  let approvedRotationKeyCount = 0;
  let migrationMode = row.staged_incoming_migration ? "staged" : "stock";
  try {
    const parsed = JSON.parse(row.approved_rotation_keys);
    if (Array.isArray(parsed)) {
      approvedRotationKeyCount = parsed.length;
    } else if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray(parsed.approvedRotationKeys)
    ) {
      approvedRotationKeyCount = parsed.approvedRotationKeys.length;
      if (parsed.mode === "staged") migrationMode = "staged";
    }
  } catch {
    approvedRotationKeyCount = 0;
  }
  return {
    operationId: row.operation_id,
    did: row.did,
    pdsId: row.pds_id,
    pdsRevision: Number(row.pds_revision),
    migrationMode,
    hasRecoveryKey: Boolean(row.recovery_key),
    approvedRotationKeyCount,
    signedOperationKinds: [
      ...(signedKindsByOp.get(row.operation_id) ?? []),
    ].sort(compareStrings),
  };
}

function countQuery(reader, sqlText) {
  return reader(sqlText).then((rows) => Number(rows[0]?.count ?? 0));
}

async function readAppliedMigrations(backend, query) {
  const tableCheckSql =
    backend === "sqlite"
      ? "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'"
      : "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '__drizzle_migrations'";
  const exists = await query(tableCheckSql);
  if (exists.length === 0) return null;
  return query("SELECT hash, name FROM __drizzle_migrations ORDER BY id");
}

function migrationsMatchRelease(applied, expected) {
  if (!applied || applied.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    const found = applied[i];
    const target = expected[i];
    if (
      !found ||
      found.hash !== target.hash ||
      (found.name !== null &&
        found.name !== undefined &&
        found.name !== target.name)
    )
      return false;
  }
  return true;
}

async function verifySchemaAndJournal(backend, query, allowSchemaDrift) {
  const schemaRows = await query(
    "SELECT version, identity FROM schema_identity ORDER BY version",
  );
  if (schemaRows.length !== 1 || Number(schemaRows[0]?.version) !== 1)
    throw new Error("SchemaConflict");
  const schemaIdentity = String(schemaRows[0].identity);
  const releaseSchemaIdentity = expectedSchemaIdentity(backend);
  const localMigrations = readMigrationFiles({
    migrationsFolder: join(MIGRATIONS_DIR, backend),
  });
  const appliedMigrations = await readAppliedMigrations(backend, query);
  const journalMatchesRelease = migrationsMatchRelease(
    appliedMigrations,
    localMigrations,
  );
  const schemaMatchesRelease =
    schemaIdentity === releaseSchemaIdentity && journalMatchesRelease;
  if (!schemaMatchesRelease && !allowSchemaDrift)
    throw new Error("SchemaConflict");
  return { schemaIdentity, releaseSchemaIdentity, schemaMatchesRelease };
}

async function verifyAuthorityPhase(query) {
  const phaseRows = await query(
    "SELECT id, phase, generation FROM authority_phase ORDER BY id",
  );
  if (phaseRows.length !== 1 || Number(phaseRows[0]?.id) !== 1)
    throw new Error("SchemaConflict");
  const authorityPhase = {
    phase: String(phaseRows[0].phase),
    generation: Number(phaseRows[0].generation),
  };
  const validPhase =
    (authorityPhase.phase === "bootstrap" && authorityPhase.generation === 1) ||
    (authorityPhase.phase === "registry-serving" &&
      authorityPhase.generation === 2);
  if (!validPhase) throw new Error("SchemaConflict");
  return authorityPhase;
}

function manifestMatchesExpectedTrust(trust, expected) {
  if (!trust) return false;
  if (expected.issuer !== undefined && trust.issuer !== expected.issuer)
    return false;
  if (
    expected.serviceDid !== undefined &&
    trust.serviceDid !== expected.serviceDid
  )
    return false;
  if (
    expected.jwtPublicKeyHex !== undefined &&
    trust.jwtPublicKeyHex !== expected.jwtPublicKeyHex
  )
    return false;
  if (
    expected.plcRotationKeyDid !== undefined &&
    trust.plcRotationKeyDid !== expected.plcRotationKeyDid
  )
    return false;
  return true;
}

async function verifyHostManifestsAndTrust(query, expected) {
  const hosts = await query(
    "SELECT id, association, lifecycle, active_revision, staged_revision FROM pds_hosts ORDER BY id",
  );
  // Join manifests and revisions in a single query so both tables are read
  // from one snapshot even if a concurrent staging transaction commits.
  const manifests = await query(
    `SELECT m.host_id, m.revision, m.manifest, m.fingerprint,
            r.service_did, r.public_url, r.internal_url,
            r.staged_incoming_migration, r.configured_order
     FROM pds_host_manifests m
     LEFT JOIN pds_host_revisions r
       ON r.host_id = m.host_id AND r.revision = m.revision`,
  );
  const manifestByKey = new Map(
    manifests.map((row) => [
      `${row.host_id}:${Number(row.revision)}`,
      row.manifest,
    ]),
  );

  for (const row of manifests) {
    const trust = parseManifestTrust(row.manifest);
    if (!trust || row.service_did === null || row.service_did === undefined)
      throw new Error("InvalidPdsRegistryManifest");
    const revision = {
      hostId: row.host_id,
      revision: Number(row.revision),
      serviceDid: row.service_did,
      publicUrl: row.public_url,
      internalUrl: row.internal_url,
      stagedIncomingMigration: Boolean(row.staged_incoming_migration),
      order: Number(row.configured_order),
    };
    const reconstructed = pdsRegistryManifest(revision, trust);
    if (
      row.fingerprint !== reconstructed.fingerprint ||
      row.manifest !== JSON.stringify(reconstructed.manifest)
    )
      throw new Error("InvalidPdsRegistryManifest");
    if (
      (expected.issuer !== undefined && trust.issuer !== expected.issuer) ||
      (expected.serviceDid !== undefined &&
        trust.serviceDid !== expected.serviceDid)
    )
      throw new Error("AuthorityIdentityConflict");
  }

  const hasTrustChecks =
    expected.issuer !== undefined ||
    expected.serviceDid !== undefined ||
    expected.jwtPublicKeyHex !== undefined ||
    expected.plcRotationKeyDid !== undefined;
  const trustMismatchedHostIds = [];
  if (hasTrustChecks) {
    for (const host of hosts) {
      if (
        host.association !== "associated" ||
        host.lifecycle === "retired" ||
        host.active_revision === null
      )
        continue;
      const raw = manifestByKey.get(
        `${host.id}:${Number(host.active_revision)}`,
      );
      const trust = raw === undefined ? null : parseManifestTrust(raw);
      if (!manifestMatchesExpectedTrust(trust, expected))
        trustMismatchedHostIds.push(host.id);
    }
    trustMismatchedHostIds.sort(compareStrings);
    if (trustMismatchedHostIds.length > 0 && !expected.allowTrustMismatch)
      throw new Error("AuthorityTrustMismatch");
  }

  return { hosts, trustMismatchedHostIds };
}

async function loadKeyringFromFile(keyringFile) {
  try {
    return parsePdsRegistryKeyring(
      await readProtectedJson(keyringFile, MAX_KEYRING_BYTES),
    );
  } catch {
    throw new Error("InvalidPdsRegistryKeyring");
  }
}

function collectReferencedKeyIds(credRows, reqRows, webhookRows, rotationRows) {
  const refSet = new Set();
  for (const row of credRows) refSet.add(row.key_id);
  for (const row of reqRows) refSet.add(row.key_id);
  for (const row of webhookRows) {
    if (!row.key_id) throw new Error("InvalidPdsRegistryCredential");
    refSet.add(row.key_id);
  }
  for (const row of rotationRows) if (row.key_id) refSet.add(row.key_id);
  return [...refSet].sort(compareStrings);
}

async function verifyKeyringCredentials(query, keyringFile) {
  if (!keyringFile) {
    return {
      keyringVerified: false,
      decryptedRowCount: 0,
      referencedKeyIds: [],
    };
  }
  const keyring = await loadKeyringFromFile(keyringFile);
  const [credRows, reqRows, webhookRows, rotationRows] = await Promise.all([
    query(
      "SELECT host_id, revision, key_id, nonce, ciphertext, tag FROM pds_host_credentials",
    ),
    query("SELECT key_id FROM pds_host_credential_requests"),
    query(
      "SELECT id, key_id, nonce, ciphertext, tag FROM resend_webhook_settings",
    ),
    query(
      "SELECT host_id, key_version, key_id, nonce, ciphertext, tag FROM pds_host_key_rotations",
    ),
  ]);
  const referencedKeyIds = collectReferencedKeyIds(
    credRows,
    reqRows,
    webhookRows,
    rotationRows,
  );
  if (referencedKeyIds.some((id) => !keyring.keys.has(id)))
    throw new Error("PdsRegistryKeyUnavailable");

  let decryptedRowCount = 0;
  for (const row of credRows) {
    decryptPdsCredential(
      keyring,
      row.host_id,
      "outbound-admin",
      Number(row.revision),
      {
        keyId: row.key_id,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        tag: row.tag,
      },
    );
    decryptedRowCount += 1;
  }
  // Runtime decrypts resend_webhook_settings unconditionally; verify every row.
  for (const row of webhookRows) {
    decryptPdsCredential(keyring, "resend-webhook", "signing-secret", 1, {
      keyId: row.key_id,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      tag: row.tag,
    });
    decryptedRowCount += 1;
  }
  for (const row of rotationRows) {
    if (row.key_id && row.nonce && row.ciphertext && row.tag) {
      decryptPdsCredential(
        keyring,
        row.host_id,
        "plc-rotation",
        Number(row.key_version),
        {
          keyId: row.key_id,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          tag: row.tag,
        },
      );
      decryptedRowCount += 1;
    }
  }
  return { keyringVerified: true, decryptedRowCount, referencedKeyIds };
}

async function collectAuthorityCounts(backend, query, pdsHostCount) {
  const pendingFlag = backend === "postgresql" ? "TRUE" : "1";
  const [
    accounts,
    accountBindings,
    activeOperations,
    pendingOperations,
    externalAttempts,
    custodyOperations,
    oauthTokens,
    oauthGrants,
    managedMigrationSnapshots,
    activeArrivalRows,
    signedArrivalOpRows,
  ] = await Promise.all([
    countQuery(query, "SELECT COUNT(*) AS count FROM accounts"),
    countQuery(query, "SELECT COUNT(*) AS count FROM account_bindings"),
    countQuery(
      query,
      "SELECT COUNT(*) AS count FROM authority_operations WHERE state NOT IN ('completed', 'failed', 'aborted')",
    ),
    countQuery(
      query,
      `SELECT COUNT(*) AS count FROM authority_operations WHERE pending = ${pendingFlag}`,
    ),
    countQuery(
      query,
      "SELECT COUNT(*) AS count FROM external_operation_attempts",
    ),
    countQuery(query, "SELECT COUNT(*) AS count FROM custody_operations"),
    countQuery(
      query,
      "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'oauth:tokens'",
    ),
    countQuery(
      query,
      "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'oauth:grants'",
    ),
    countQuery(
      query,
      "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'migration:snapshots'",
    ),
    query(
      "SELECT operation_id, did, pds_id, pds_revision, staged_incoming_migration, approved_rotation_keys, recovery_key FROM arrivals WHERE active = 1 ORDER BY operation_id",
    ),
    query(
      "SELECT operation_id, kind FROM arrival_signed_operations ORDER BY operation_id, kind",
    ),
  ]);

  const signedKindsByOp = new Map();
  for (const row of signedArrivalOpRows) {
    const set = signedKindsByOp.get(row.operation_id) ?? new Set();
    set.add(row.kind);
    signedKindsByOp.set(row.operation_id, set);
  }
  const activeArrivals = activeArrivalRows.map((row) =>
    summarizeArrival(row, signedKindsByOp),
  );
  const arrivalsStagedActive = activeArrivals.filter(
    (item) => item.migrationMode === "staged",
  ).length;
  const arrivalsStockActive = activeArrivals.length - arrivalsStagedActive;

  return {
    counts: {
      accounts,
      accountBindings,
      pdsHosts: pdsHostCount,
      activeOperations,
      pendingOperations,
      externalAttempts,
      arrivalsActive: activeArrivals.length,
      arrivalsStagedActive,
      arrivalsStockActive,
      custodyOperations,
      oauthTokens,
      oauthGrants,
      managedMigrationSnapshots,
    },
    activeArrivals,
  };
}

async function inspectDatabase({
  backend,
  query,
  keyringFile,
  issuer,
  serviceDid,
  jwtPublicKeyHex,
  plcRotationKeyDid,
  allowSchemaDrift = false,
  allowTrustMismatch = false,
}) {
  const schema = await verifySchemaAndJournal(backend, query, allowSchemaDrift);
  const authorityPhase = await verifyAuthorityPhase(query);
  const { hosts, trustMismatchedHostIds } = await verifyHostManifestsAndTrust(
    query,
    {
      issuer,
      serviceDid,
      jwtPublicKeyHex,
      plcRotationKeyDid,
      allowTrustMismatch,
    },
  );
  const keyringResult = await verifyKeyringCredentials(query, keyringFile);
  const { counts, activeArrivals } = await collectAuthorityCounts(
    backend,
    query,
    hosts.length,
  );

  return {
    ok: true,
    backend,
    ...schema,
    authorityPhase,
    ...keyringResult,
    trustMismatchedHostIds,
    counts,
    activeArrivals,
  };
}

export async function verifyAuthorityDatabase(options) {
  const { backend } = options;
  if (backend === "sqlite") {
    if (!options.sqlitePath) throw new Error("MissingSqlitePath");
    assertRegularSource(options.sqlitePath);
    const db = new Database(options.sqlitePath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      db.pragma("busy_timeout = 5000");
      const integrity = db.pragma("integrity_check");
      if (
        !Array.isArray(integrity) ||
        integrity.length !== 1 ||
        integrity[0]?.integrity_check !== "ok"
      )
        throw new Error("DatabaseIntegrityConflict");
      const fk = db.pragma("foreign_key_check");
      if (Array.isArray(fk) && fk.length > 0)
        throw new Error("DatabaseIntegrityConflict");
      const query = async (sqlText) => db.prepare(sqlText).all();
      const summary = await inspectDatabase({ ...options, query });
      const digest = sha256File(options.sqlitePath);
      return { ...summary, integrity: "ok", foreignKeys: "ok", ...digest };
    } finally {
      db.close();
    }
  }
  if (backend === "postgresql") {
    if (!options.databaseUrl) throw new Error("MissingDatabaseUrl");
    const client = new Client({ connectionString: options.databaseUrl });
    await client.connect();
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      const query = async (sqlText) => (await client.query(sqlText)).rows;
      const summary = await inspectDatabase({ ...options, query });
      await client.query("COMMIT");
      return summary;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      await client.end();
    }
  }
  throw new Error("UnsupportedDatabaseBackend");
}

export async function backupSqliteAuthority(options) {
  const { sourcePath, outputPath, force = false } = options;
  if (!sourcePath || !outputPath) throw new Error("InvalidBackupArguments");
  const sourceStat = assertRegularSource(sourcePath);
  assertSafeBackupDestination(sourcePath, sourceStat, outputPath, force);
  const tempPath = join(
    dirname(outputPath),
    `.authority-backup-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  const source = new Database(sourcePath, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    createPrivateTempFile(tempPath);
    source.pragma("busy_timeout = 5000");
    await source.backup(tempPath);
    ensurePrivateRegularFile(tempPath);
    const verified = await verifyAuthorityDatabase({
      ...options,
      backend: "sqlite",
      sqlitePath: tempPath,
    });
    commitBackupFile(tempPath, outputPath, force);
    return { ...verified, outputPath };
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup miss if temp was not created.
    }
    throw error;
  } finally {
    source.close();
  }
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const parsed = { command, flags: {} };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new Error("UnexpectedArgument");
    const key = arg.slice(2);
    if (
      key === "force" ||
      key === "allow-schema-drift" ||
      key === "allow-trust-mismatch"
    ) {
      parsed.flags[key] = true;
      continue;
    }
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--"))
      throw new Error("MissingFlagValue");
    parsed.flags[key] = next;
    i += 1;
  }
  return parsed;
}

const SAFE_ERROR_CODE = /^[A-Z][A-Za-z0-9]{1,63}$/;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { command, flags } = parseCliArgs(process.argv.slice(2));
    const shared = {
      keyringFile:
        flags["keyring-file"] ?? process.env.PDS_REGISTRY_KEYRING_FILE,
      issuer: flags.issuer,
      serviceDid: flags["service-did"],
      jwtPublicKeyHex: flags["jwt-public-key-hex"],
      plcRotationKeyDid: flags["plc-rotation-key-did"],
      allowSchemaDrift: Boolean(flags["allow-schema-drift"]),
      allowTrustMismatch: Boolean(flags["allow-trust-mismatch"]),
    };
    if (command === "backup") {
      const result = await backupSqliteAuthority({
        ...shared,
        sourcePath: flags.sqlite,
        outputPath: flags.output,
        force: Boolean(flags.force),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (command === "verify") {
      const result = await verifyAuthorityDatabase({
        ...shared,
        backend:
          flags.backend ?? (flags["database-url"] ? "postgresql" : "sqlite"),
        sqlitePath: flags.sqlite,
        databaseUrl: flags["database-url"] ?? process.env.DATABASE_URL,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      throw new Error("InvalidBackupCommand");
    }
  } catch (error) {
    const code =
      error instanceof Error && SAFE_ERROR_CODE.test(error.message)
        ? error.message
        : "BackupCommandFailed";
    process.stderr.write(`${JSON.stringify({ ok: false, error: code })}\n`);
    process.exit(1);
  }
}

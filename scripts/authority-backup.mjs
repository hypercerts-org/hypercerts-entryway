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
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { Client } from "pg";
import { parseManifestTrust } from "../dist/src/database/pds-registry-bootstrap.js";
import {
  decryptPdsCredential,
  parsePdsRegistryKeyring,
} from "../dist/src/database/pds-registry-crypto.js";
import { readProtectedJson } from "../dist/src/protected-json.js";

const MAX_KEYRING_BYTES = 16_384;
const SCHEMA_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../dist/src/database/schema",
);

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
    if (!fstatSync(fd).isFile()) throw new Error("InvalidBackupSource");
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
    ].sort(),
  };
}

function countQuery(reader, sqlText) {
  return reader(sqlText).then((rows) => Number(rows[0]?.count ?? 0));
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
  const schemaRows = await query(
    "SELECT version, identity FROM schema_identity ORDER BY version",
  );
  if (schemaRows.length !== 1 || Number(schemaRows[0]?.version) !== 1)
    throw new Error("SchemaConflict");
  const schemaIdentity = String(schemaRows[0].identity);
  const releaseSchemaIdentity = expectedSchemaIdentity(backend);
  const schemaMatchesRelease = schemaIdentity === releaseSchemaIdentity;
  if (!schemaMatchesRelease && !allowSchemaDrift)
    throw new Error("SchemaConflict");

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

  const hosts = await query(
    "SELECT id, association, lifecycle, active_revision, staged_revision FROM pds_hosts ORDER BY id",
  );
  const manifests = await query(
    "SELECT host_id, revision, manifest, fingerprint FROM pds_host_manifests",
  );
  const manifestByKey = new Map(
    manifests.map((row) => [
      `${row.host_id}:${Number(row.revision)}`,
      row.manifest,
    ]),
  );

  for (const row of manifests) {
    const trust = parseManifestTrust(row.manifest);
    if (!trust) throw new Error("InvalidPdsRegistryManifest");
    if (
      (issuer !== undefined && trust.issuer !== issuer) ||
      (serviceDid !== undefined && trust.serviceDid !== serviceDid)
    )
      throw new Error("AuthorityIdentityConflict");
  }

  const trustMismatchedHostIds = [];
  if (
    issuer !== undefined ||
    serviceDid !== undefined ||
    jwtPublicKeyHex !== undefined ||
    plcRotationKeyDid !== undefined
  ) {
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
      if (
        !trust ||
        (issuer !== undefined && trust.issuer !== issuer) ||
        (serviceDid !== undefined && trust.serviceDid !== serviceDid) ||
        (jwtPublicKeyHex !== undefined &&
          trust.jwtPublicKeyHex !== jwtPublicKeyHex) ||
        (plcRotationKeyDid !== undefined &&
          trust.plcRotationKeyDid !== plcRotationKeyDid)
      )
        trustMismatchedHostIds.push(host.id);
    }
    trustMismatchedHostIds.sort((left, right) =>
      left < right ? -1 : Number(left > right),
    );
    if (trustMismatchedHostIds.length > 0 && !allowTrustMismatch)
      throw new Error("AuthorityTrustMismatch");
  }

  let keyringVerified = false;
  let decryptedRowCount = 0;
  let referencedKeyIds = [];
  if (keyringFile) {
    let keyring;
    try {
      keyring = parsePdsRegistryKeyring(
        await readProtectedJson(keyringFile, MAX_KEYRING_BYTES),
      );
    } catch {
      throw new Error("InvalidPdsRegistryKeyring");
    }
    const credRows = await query(
      "SELECT host_id, revision, key_id, nonce, ciphertext, tag FROM pds_host_credentials",
    );
    const reqRows = await query(
      "SELECT key_id FROM pds_host_credential_requests",
    );
    const webhookRows = await query(
      "SELECT id, key_id, nonce, ciphertext, tag FROM resend_webhook_settings",
    );
    const rotationRows = await query(
      "SELECT host_id, key_version, key_id, nonce, ciphertext, tag FROM pds_host_key_rotations",
    );
    const refSet = new Set();
    for (const row of credRows) refSet.add(row.key_id);
    for (const row of reqRows) refSet.add(row.key_id);
    for (const row of webhookRows) if (row.key_id) refSet.add(row.key_id);
    for (const row of rotationRows) if (row.key_id) refSet.add(row.key_id);
    referencedKeyIds = [...refSet].sort((left, right) =>
      left < right ? -1 : Number(left > right),
    );
    if (referencedKeyIds.some((id) => !keyring.keys.has(id)))
      throw new Error("PdsRegistryKeyUnavailable");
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
    for (const row of webhookRows) {
      if (row.key_id && row.nonce && row.ciphertext && row.tag) {
        decryptPdsCredential(keyring, "resend-webhook", "signing-secret", 1, {
          keyId: row.key_id,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
          tag: row.tag,
        });
        decryptedRowCount += 1;
      }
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
    keyringVerified = true;
  }

  const pendingFlag = backend === "postgresql" ? "TRUE" : "1";
  const accounts = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM accounts",
  );
  const accountBindings = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM account_bindings",
  );
  const activeOperations = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM authority_operations WHERE state NOT IN ('completed', 'failed', 'aborted')",
  );
  const pendingOperations = await countQuery(
    query,
    `SELECT COUNT(*) AS count FROM authority_operations WHERE pending = ${pendingFlag}`,
  );
  const externalAttempts = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM external_operation_attempts",
  );
  const custodyOperations = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM custody_operations",
  );
  const oauthTokens = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'oauth:tokens'",
  );
  const oauthGrants = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'oauth:grants'",
  );
  const managedMigrationSnapshots = await countQuery(
    query,
    "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace = 'migration:snapshots'",
  );
  const activeArrivalRows = await query(
    "SELECT operation_id, did, pds_id, pds_revision, staged_incoming_migration, approved_rotation_keys, recovery_key FROM arrivals WHERE active = 1 ORDER BY operation_id",
  );
  const signedArrivalOpRows = await query(
    "SELECT operation_id, kind FROM arrival_signed_operations ORDER BY operation_id, kind",
  );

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
    ok: true,
    backend,
    schemaIdentity,
    releaseSchemaIdentity,
    schemaMatchesRelease,
    authorityPhase,
    keyringVerified,
    decryptedRowCount,
    referencedKeyIds,
    trustMismatchedHostIds,
    counts: {
      accounts,
      accountBindings,
      pdsHosts: hosts.length,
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
  assertRegularSource(sourcePath);
  if (force) {
    try {
      const existing = lstatSync(outputPath);
      if (existing.isSymbolicLink() || !existing.isFile())
        throw new Error("InvalidBackupDestination");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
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
    if (force) {
      renameSync(tempPath, outputPath);
    } else {
      try {
        linkSync(tempPath, outputPath);
      } catch (error) {
        if (error?.code === "EEXIST")
          throw new Error("BackupDestinationExists");
        throw error;
      }
      unlinkSync(tempPath);
    }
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

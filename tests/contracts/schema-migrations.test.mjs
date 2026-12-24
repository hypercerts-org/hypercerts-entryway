import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

// These contracts exercise fresh initialization and upgrade, so no database
// here may be cloned from the migrated template.
const freshDatabaseConfiguration = (path) =>
  testDatabaseConfiguration(path, { fresh: true });

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function splitStatements(ddl) {
  return ddl
    .split("--> statement-breakpoint")
    .map((part) => part.trim())
    .filter(Boolean);
}

async function runRawStatements(config, statements) {
  if (config.backend === "sqlite") {
    const db = new Database(config.path);
    db.pragma("foreign_keys = ON");
    try {
      for (const statement of statements) db.exec(statement);
    } finally {
      db.close();
    }
    return;
  }
  const client = new pg.Client({ connectionString: config.url });
  await client.connect();
  try {
    for (const statement of statements) await client.query(statement);
  } finally {
    await client.end();
  }
}

async function listSchemaObjects(db) {
  if (db.backend === "sqlite") {
    const tables = (
      await db.execute(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        "all",
      )
    ).rows.map((r) => r.name);
    const indexes = (
      await db.execute(
        sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
        "all",
      )
    ).rows.map((r) => r.name);
    return { tables, indexes };
  }
  const tables = (
    await db.execute(
      sql`SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`,
      "all",
    )
  ).rows.map((r) => r.name);
  const indexes = (
    await db.execute(
      sql`SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname`,
      "all",
    )
  ).rows.map((r) => r.name);
  return { tables, indexes };
}

test("Drizzle migration folders are present and match between SQLite and PostgreSQL", () => {
  const sqliteMigrations = readMigrationFiles({
    migrationsFolder: "src/database/migrations/sqlite",
  });
  const pgMigrations = readMigrationFiles({
    migrationsFolder: "src/database/migrations/postgresql",
  });
  assert.ok(sqliteMigrations.length >= 3);
  assert.equal(sqliteMigrations.length, pgMigrations.length);
  for (let i = 0; i < sqliteMigrations.length; i++) {
    assert.ok(sqliteMigrations[i].sql.length > 0);
    assert.ok(pgMigrations[i].sql.length > 0);
  }
  for (const [dialect, migrations] of [
    ["sqlite", sqliteMigrations],
    ["postgresql", pgMigrations],
  ]) {
    let expectedPrevId = "00000000-0000-0000-0000-000000000000";
    for (const migration of migrations) {
      const snapshot = JSON.parse(
        readFileSync(
          `src/database/migrations/${dialect}/${migration.name}/snapshot.json`,
          "utf8",
        ),
      );
      assert.deepEqual(
        snapshot.prevIds,
        [expectedPrevId],
        `${dialect} snapshot ${migration.name} must link to its parent snapshot`,
      );
      expectedPrevId = snapshot.id;
    }
  }
});

test("pre-migrator PR #101 baseline database upgrades via Drizzle migrate() under concurrent startup, preserves FK-linked data, and matches fresh schema", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const upgradedConfig = await freshDatabaseConfiguration(
    join(dir, "upgraded.sqlite"),
  );
  const freshConfig = await freshDatabaseConfiguration(
    join(dir, "fresh.sqlite"),
  );
  const backend = upgradedConfig.backend;
  const migrations = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${backend}`,
  });
  const baseline = migrations[0];
  const baselineDdl = readFileSync(
    `src/database/migrations/${backend}/${baseline.name}/migration.sql`,
    "utf8",
  );
  const currentHash = sha256(
    readFileSync(`src/database/schema/${backend}.sql`, "utf8"),
  );

  // Simulate an existing pre-migrator database initialized on 104c7d17..a7c8ee9f (PR #88..#101)
  // with populated parent and child foreign-key rows (no __drizzle_migrations yet).
  await runRawStatements(upgradedConfig, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...splitStatements(baselineDdl),
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${baseline.hash}')`,
    "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-legacy', 1, 10, 'associated', 'enabled', 1, 1, 1)",
    "INSERT INTO accounts(did, email, handle, pds_id, status, data, sequence) VALUES ('did:plc:existinguser123456789012', 'existing@example.test', 'existing.test', 'pds-legacy', 'active', '{}', 1)",
    backend === "sqlite"
      ? "INSERT INTO \"user\"(id, name, email, emailVerified, createdAt, updatedAt) VALUES ('usr-legacy-1', 'Existing User', 'existing@example.test', 1, 1700000000000, 1700000000000)"
      : 'INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (\'usr-legacy-1\', \'Existing User\', \'existing@example.test\', true, 1700000000000, 1700000000000)',
    "INSERT INTO account_bindings(did, user_id) VALUES ('did:plc:existinguser123456789012', 'usr-legacy-1')",
    "INSERT INTO custody_observations(id, did, directory, value) VALUES ('obs-legacy-1', 'did:plc:existinguser123456789012', 'https://plc.directory', '{}')",
    "INSERT INTO custody_history(id, did, cid, kind, supporting_observation_id, operation_id, provenance, at) VALUES ('hist-legacy-1', 'did:plc:existinguser123456789012', 'bafyreilegacycid000000000000000000000000000000000000000000', 'genesis', 'obs-legacy-1', NULL, 'observed', '2026-01-01T00:00:00.000Z')",
  ]);

  // Two replicas boot concurrently against the pre-migration database.
  const [first, second] = await Promise.all([
    openDatabase(upgradedConfig),
    openDatabase(upgradedConfig),
  ]);
  t.after(() => first.close());
  t.after(() => second.close());

  // schema_identity advanced and Drizzle recorded all migrations in __drizzle_migrations.
  const idRows = (
    await first.execute(
      sql`SELECT version, identity FROM schema_identity`,
      "all",
    )
  ).rows;
  assert.deepEqual(idRows, [{ version: 1, identity: currentHash }]);

  const appliedRows = (
    await first.execute(
      sql`SELECT hash, name FROM __drizzle_migrations ORDER BY id`,
      "all",
    )
  ).rows;
  assert.deepEqual(
    appliedRows.map((row) => ({ hash: row.hash, name: row.name })),
    migrations.map((m) => ({ hash: m.hash, name: m.name })),
  );

  // Pre-existing authority phase, PDS host, account, binding, and custody rows survived intact.
  const phases = await first.read("authority_phase");
  assert.deepEqual(
    phases.map(({ id, phase, generation }) => ({ id, phase, generation })),
    [{ id: 1, phase: "registry-serving", generation: 2 }],
  );
  assert.equal((await first.read("pds_hosts")).length, 1);
  const accounts = await first.read("accounts");
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].hosting_generation, 1);
  assert.equal((await first.read("account_bindings")).length, 1);
  assert.equal((await first.read("custody_observations")).length, 1);
  assert.equal((await first.read("custody_history")).length, 1);

  // Foreign-key and check constraints remain enforced after migration.
  await assert.rejects(() =>
    first.execute(
      sql`INSERT INTO account_bindings(did, user_id) VALUES ('did:plc:missing000000000000000000', 'usr-legacy-1')`,
      "run",
    ),
  );
  await assert.rejects(() =>
    first.execute(
      sql`UPDATE accounts SET hosting_generation = 0 WHERE did = 'did:plc:existinguser123456789012'`,
      "run",
    ),
  );

  // New admin tables work immediately.
  const adminStore = createAdminStore(first);
  assert.deepEqual(
    await adminStore.seedInitialAdmin("did:plc:seedadmin123456789012345"),
    { seeded: true },
  );

  // Upgraded DB has the exact same tables and indexes as a freshly migrated DB.
  const fresh = await openDatabase(freshConfig);
  t.after(() => fresh.close());
  assert.deepEqual(
    await listSchemaObjects(first),
    await listSchemaObjects(fresh),
  );

  // Also verify Drizzle's migrated schema matches a raw fresh schema/<backend>.sql export.
  const exportedConfig = await freshDatabaseConfiguration(
    join(dir, "exported.sqlite"),
  );
  const exportedDdl = readFileSync(
    `src/database/schema/${backend}.sql`,
    "utf8",
  );
  await runRawStatements(exportedConfig, splitStatements(exportedDdl));
  const exportedObjects = await (async () => {
    if (backend === "sqlite") {
      const raw = new Database(exportedConfig.path);
      try {
        return {
          tables: raw
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .all()
            .map((r) => r.name),
          indexes: raw
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .all()
            .map((r) => r.name),
        };
      } finally {
        raw.close();
      }
    }
    const client = new pg.Client({ connectionString: exportedConfig.url });
    await client.connect();
    try {
      const tRes = await client.query(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
      );
      const iRes = await client.query(
        "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname",
      );
      return {
        tables: tRes.rows.map((r) => r.name),
        indexes: iRes.rows.map((r) => r.name),
      };
    } finally {
      await client.end();
    }
  })();

  const migratedObjects = await listSchemaObjects(fresh);
  const filterMeta = (list) =>
    list.filter(
      (name) =>
        name !== "schema_identity" &&
        name !== "__drizzle_migrations" &&
        !name.startsWith("schema_identity_") &&
        !name.startsWith("__drizzle_migrations_"),
    );
  assert.deepEqual(filterMeta(migratedObjects.tables), exportedObjects.tables);
  assert.deepEqual(
    filterMeta(migratedObjects.indexes),
    exportedObjects.indexes,
  );
});

test("pre-migrator TECH-690 B1 database bridges into Drizzle migrations without re-running account_departures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-b1-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = await freshDatabaseConfiguration(join(dir, "b1.sqlite"));
  const backend = config.backend;
  const migrations = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${backend}`,
  });
  const baselineDdl = readFileSync(
    `src/database/migrations/${backend}/${migrations[0].name}/migration.sql`,
    "utf8",
  );
  const departuresDdl = readFileSync(
    `src/database/migrations/${backend}/${migrations[1].name}/migration.sql`,
    "utf8",
  );
  const b1Hash =
    backend === "sqlite"
      ? "1fb66f2d39d0c8fe435014fa16417e86a0539fbc8fa4841e8ba8c934825a43c6"
      : "c9f51408aa9eae2d6a41772af9df82a191e2dba46054c8292cba79be54a9b8ec";
  const currentHash = sha256(
    readFileSync(`src/database/schema/${backend}.sql`, "utf8"),
  );

  const b1Did = "did:plc:b1user1234567890123456";
  const boolFalse = backend === "postgresql" ? "FALSE" : "0";
  await runRawStatements(config, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...splitStatements(baselineDdl),
    ...(backend === "sqlite" ? ["PRAGMA foreign_keys = OFF"] : []),
    ...splitStatements(departuresDdl),
    ...(backend === "sqlite" ? ["PRAGMA foreign_keys = ON"] : []),
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${b1Hash}')`,
    "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-b1', 1, 10, 'associated', 'enabled', 1, 1, 1)",
    `INSERT INTO pds_host_revisions(host_id, revision, service_did, public_url, internal_url, staged_incoming_migration, configured_order) VALUES ('pds-b1', 1, 'did:web:b1.example', 'https://b1.example/', 'https://b1-internal.example/', ${boolFalse}, 10)`,
    `INSERT INTO accounts(did, email, handle, pds_id, status, data, sequence, hosting_generation) VALUES ('${b1Did}', 'b1@example.test', 'b1.test', 'pds-b1', 'departed', '{"status":"departed"}', 1, 2)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('reg-1', 'create', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('sign-1', 'plc-sign', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('settle-1', 'account-departure', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${b1Did}', 'cid-anchor', '{}')`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${b1Did}', 'cid-pred', '{}')`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${b1Did}', 'cid-move', '{}')`,
    `INSERT INTO custody_observations(id, did, directory, value) VALUES ('obs-presign', '${b1Did}', 'https://plc.example/', '{}')`,
    `INSERT INTO custody_observations(id, did, directory, value) VALUES ('obs-settle', '${b1Did}', 'https://plc.example/', '{}')`,
    `INSERT INTO custody_history(id, did, cid, kind, provenance, at) VALUES ('hist-sign', '${b1Did}', 'cid-move', 'signed', 'entryway-authorized', '2026-01-01T00:00:00.000Z')`,
    `INSERT INTO account_departures(did, hosting_generation, source_host_id, source_saved_revision, source_effective_revision, source_service_did, source_plc_endpoint, inactive_request_origin, verifier_policy_generation, verifier_policy_fingerprint, inactive_deactivated_at, placement_anchor_cid, predecessor_cid, move_cid, registration_operation_id, signing_operation_id, settlement_operation_id, signing_event_id, pre_sign_observation_id, observation_id, head_before_cid, head_after_cid, before_read_at_ms, inactive_read_at_ms, after_read_at_ms, settlement_attempt_id, settlement_fence, cutoff_at_ms, proof_version) VALUES ('${b1Did}', 1, 'pds-b1', 1, 1, 'did:web:b1.example', 'https://b1.example', 'https://b1-internal.example', 1, 'fp', '2026-01-01T00:00:00.000Z', 'cid-anchor', 'cid-pred', 'cid-move', 'reg-1', 'sign-1', 'settle-1', 'hist-sign', 'obs-presign', 'obs-settle', 'cid-move', 'cid-move', 1000, 1001, 1002, 'attempt-1', 1, 1003, 1)`,
  ]);

  const db = await openDatabase(config);
  t.after(() => db.close());

  const idRows = (
    await db.execute(sql`SELECT version, identity FROM schema_identity`, "all")
  ).rows;
  assert.deepEqual(idRows, [{ version: 1, identity: currentHash }]);

  const appliedRows = (
    await db.execute(
      sql`SELECT hash, name FROM __drizzle_migrations ORDER BY id`,
      "all",
    )
  ).rows;
  assert.deepEqual(
    appliedRows.map((row) => ({ hash: row.hash, name: row.name })),
    migrations.map((m) => ({ hash: m.hash, name: m.name })),
  );

  const accounts = await db.read("accounts");
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].hosting_generation, 2);
  const migratedDepartures = await db.read("account_departures");
  assert.equal(migratedDepartures.length, 1);
  assert.equal(migratedDepartures[0].did, b1Did);
  assert.equal(migratedDepartures[0].custody_kind, "cooperative-plc-sign");
  assert.equal(migratedDepartures[0].signer_key, null);
  assert.equal(migratedDepartures[0].signing_operation_id, "sign-1");
  // User-key-signed departure receipts work immediately on the upgraded schema.
  await db.insert("account_departures", {
    ...migratedDepartures[0],
    hosting_generation: 2,
    custody_kind: "user-key-signed",
    signer_key: "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme",
    signing_operation_id: null,
    signing_event_id: null,
    pre_sign_observation_id: null,
  });
  assert.equal((await db.read("account_departures")).length, 2);
});

test("unknown or tampered schema_identity fails closed with SchemaConflict", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-unknown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "unknown.sqlite"));
  const db = await openDatabase(config);
  await db.execute(
    sql`UPDATE schema_identity SET identity = ${"0".repeat(64)} WHERE version = 1`,
    "run",
  );
  await db.close();
  await assert.rejects(() => openDatabase(config), { code: "SchemaConflict" });
});

test("tampered or extra __drizzle_migrations rows fail closed even when schema_identity matches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-tampered-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "tampered.sqlite"));
  const db = await openDatabase(config);
  await db.execute(
    sql`UPDATE __drizzle_migrations SET hash = ${"f".repeat(64)} WHERE id = 1`,
    "run",
  );
  await db.close();
  await assert.rejects(() => openDatabase(config), { code: "SchemaConflict" });
});

test("interrupted baseline upgrade and interrupted fresh initialization recover cleanly on restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Case 1: migrations committed, but process stopped before updating schema_identity.
  const upgradeConfig = await freshDatabaseConfiguration(
    join(dir, "interrupted-upgrade.sqlite"),
  );
  const migrations = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${upgradeConfig.backend}`,
  });
  const currentHash = sha256(
    readFileSync(`src/database/schema/${upgradeConfig.backend}.sql`, "utf8"),
  );
  const upgraded = await openDatabase(upgradeConfig);
  await upgraded.execute(
    sql`UPDATE schema_identity SET identity = ${migrations[0].hash} WHERE version = 1`,
    "run",
  );
  await upgraded.close();
  const resumedUpgrade = await openDatabase(upgradeConfig);
  t.after(() => resumedUpgrade.close());
  const idRows = (
    await resumedUpgrade.execute(
      sql`SELECT version, identity FROM schema_identity`,
      "all",
    )
  ).rows;
  assert.deepEqual(idRows, [{ version: 1, identity: currentHash }]);

  // Case 2: fresh DB stopped after inserting authority_phase before inserting schema_identity.
  const freshConfig = await freshDatabaseConfiguration(
    join(dir, "interrupted-fresh.sqlite"),
  );
  const fresh = await openDatabase(freshConfig);
  await fresh.execute(sql`DELETE FROM schema_identity`, "run");
  await fresh.close();
  const resumedFresh = await openDatabase(freshConfig);
  t.after(() => resumedFresh.close());
  const freshIdRows = (
    await resumedFresh.execute(
      sql`SELECT version, identity FROM schema_identity`,
      "all",
    )
  ).rows;
  assert.deepEqual(freshIdRows, [{ version: 1, identity: currentHash }]);
});

test("databases initialized on PR #102 two-record ledger start cleanly and normalize to the canonical history without replaying earlier DDL", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-pr102-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const config = await freshDatabaseConfiguration(join(dir, "pr102.sqlite"));
  const backend = config.backend;
  const migrations = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${backend}`,
  });
  const pr102ExportedIdentity =
    backend === "sqlite"
      ? "95def1b10da9cba740ca7fe57ca8093c48ff9fead5ce161f826c3566273ec9b3"
      : "7e98da4259e81f867dbe3178e463a29e12ead3e6dee139ae9471fc6f54852926";
  const currentHash = sha256(
    readFileSync(`src/database/schema/${backend}.sql`, "utf8"),
  );
  const pr102Ddls = migrations
    .slice(0, 3)
    .flatMap((migration) =>
      splitStatements(
        readFileSync(
          `src/database/migrations/${backend}/${migration.name}/migration.sql`,
          "utf8",
        ),
      ),
    );
  const legacyEntries =
    backend === "sqlite"
      ? [
          {
            name: "20261209095345_baseline",
            hash: "1fb66f2d39d0c8fe435014fa16417e86a0539fbc8fa4841e8ba8c934825a43c6",
            createdAt: 1796810025000,
          },
          {
            name: "20261209095348_admin_interface",
            hash: "2caebf599c3bba949615bee9e384638c8dcae3c92900d7adffb0832fd1033d2d",
            createdAt: 1796810028000,
          },
        ]
      : [
          {
            name: "20261209095346_baseline",
            hash: "c9f51408aa9eae2d6a41772af9df82a191e2dba46054c8292cba79be54a9b8ec",
            createdAt: 1796810026000,
          },
          {
            name: "20261209095349_admin_interface",
            hash: "f50e2d7b5bdc8a54f4a23e65b6e674e87a73101cfc6654081ecca95e53403b98",
            createdAt: 1796810029000,
          },
        ];

  const seedPr102Database = async (targetConfig, entries) => {
    const ledgerDdl =
      backend === "sqlite"
        ? "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)"
        : "CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())";
    const ledgerInsert =
      backend === "sqlite"
        ? `INSERT INTO __drizzle_migrations ("hash", "created_at", "name", "applied_at") VALUES ('${entries[0].hash}', ${entries[0].createdAt}, '${entries[0].name}', '2026-12-09T10:28:57.000Z'), ('${entries[1].hash}', ${entries[1].createdAt}, '${entries[1].name}', '2026-12-09T10:28:57.000Z')`
        : `INSERT INTO __drizzle_migrations ("hash", "created_at", "name") VALUES ('${entries[0].hash}', ${entries[0].createdAt}, '${entries[0].name}'), ('${entries[1].hash}', ${entries[1].createdAt}, '${entries[1].name}')`;
    await runRawStatements(targetConfig, [
      "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
      ...pr102Ddls,
      "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
      `INSERT INTO schema_identity(version, identity) VALUES (1, '${pr102ExportedIdentity}')`,
      ledgerDdl,
      ledgerInsert,
      "INSERT INTO admins(did, added_by_did, created_at) VALUES ('did:plc:pr102admin12345678901234', NULL, 1796810029000)",
      "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-pr102', 1, 10, 'associated', 'enabled', 1, 1, 1)",
      "INSERT INTO accounts(did, email, handle, pds_id, status, data, sequence, hosting_generation) VALUES ('did:plc:pr102user123456789012345', 'pr102@example.test', 'pr102.test', 'pds-pr102', 'active', '{}', 1, 3)",
    ]);
  };

  await seedPr102Database(config, legacyEntries);

  // Two replicas boot concurrently against the PR #102 database.
  const [first, second] = await Promise.all([
    openDatabase(config),
    openDatabase(config),
  ]);
  t.after(() => first.close());
  t.after(() => second.close());

  const idRows = (
    await first.execute(
      sql`SELECT version, identity FROM schema_identity`,
      "all",
    )
  ).rows;
  assert.deepEqual(idRows, [{ version: 1, identity: currentHash }]);

  const appliedRows = (
    await first.execute(
      sql`SELECT hash, name FROM __drizzle_migrations ORDER BY id`,
      "all",
    )
  ).rows;
  assert.deepEqual(
    appliedRows.map((row) => ({ hash: row.hash, name: row.name })),
    migrations.map((m) => ({ hash: m.hash, name: m.name })),
  );
  const accounts = await first.read("accounts");
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].hosting_generation, 3);
  assert.equal(
    (await first.read("admins"))[0]?.did,
    "did:plc:pr102admin12345678901234",
  );
  assert.equal((await first.read("account_departure_holds")).length, 0);

  // Tampering with either PR #102 ledger entry still fails closed.
  const tamperedConfig = await freshDatabaseConfiguration(
    join(dir, "pr102-tampered.sqlite"),
  );
  await seedPr102Database(tamperedConfig, [
    legacyEntries[0],
    { ...legacyEntries[1], hash: "0".repeat(64) },
  ]);
  await assert.rejects(() => openDatabase(tamperedConfig), {
    code: "SchemaConflict",
  });
});

test("SQLite refuses pre-migrator and interrupted upgrades when foreign-key violations exist", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-fk-corrupt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const legacyConfig = await freshDatabaseConfiguration(
    join(dir, "legacy-corrupt.sqlite"),
  );
  if (legacyConfig.backend !== "sqlite") {
    t.skip("SQLite-only foreign-key pragma regression test");
    return;
  }

  const migrations = readMigrationFiles({
    migrationsFolder: "src/database/migrations/sqlite",
  });
  const baseline = migrations[0];
  const baselineDdl = readFileSync(
    `src/database/migrations/sqlite/${baseline.name}/migration.sql`,
    "utf8",
  );

  // Case 1: Pre-existing orphaned session row in a PR #101 database fails closed before mutating the DB.
  await runRawStatements(legacyConfig, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...splitStatements(baselineDdl),
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${baseline.hash}')`,
    "PRAGMA foreign_keys = OFF",
    "INSERT INTO session(id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('sess-orphan', 1900000000000, 'tok-orphan', 1700000000000, 1700000000000, 'usr-missing')",
    "PRAGMA foreign_keys = ON",
  ]);
  await assert.rejects(() => openDatabase(legacyConfig), {
    code: "SchemaConflict",
  });
  const rawLegacy = new Database(legacyConfig.path);
  try {
    assert.equal(
      rawLegacy
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
        )
        .all().length,
      0,
    );
    assert.deepEqual(
      rawLegacy.prepare("SELECT version, identity FROM schema_identity").all(),
      [{ version: 1, identity: baseline.hash }],
    );
  } finally {
    rawLegacy.close();
  }

  // Case 2: An interrupted upgrade whose migrations committed while an orphan exists must not finalize on restart.
  const interruptedConfig = await freshDatabaseConfiguration(
    join(dir, "interrupted-corrupt.sqlite"),
  );
  const db = await openDatabase(interruptedConfig);
  await db.close();
  await runRawStatements(interruptedConfig, [
    "PRAGMA foreign_keys = OFF",
    "INSERT INTO session(id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('sess-orphan', 1900000000000, 'tok-orphan', 1700000000000, 1700000000000, 'usr-missing')",
    "PRAGMA foreign_keys = ON",
    `UPDATE schema_identity SET identity = '${baseline.hash}' WHERE version = 1`,
  ]);
  await assert.rejects(() => openDatabase(interruptedConfig), {
    code: "SchemaConflict",
  });
  const rawInterrupted = new Database(interruptedConfig.path);
  try {
    assert.deepEqual(
      rawInterrupted
        .prepare("SELECT version, identity FROM schema_identity")
        .all(),
      [{ version: 1, identity: baseline.hash }],
    );
  } finally {
    rawInterrupted.close();
  }
});

const previousReleaseIdentity = sha256("previous release schema");

async function queryRaw(config, statement) {
  if (config.backend === "sqlite") {
    const db = new Database(config.path);
    try {
      return db.prepare(statement).all();
    } finally {
      db.close();
    }
  }
  const client = new pg.Client({ connectionString: config.url });
  await client.connect();
  try {
    return (await client.query(statement)).rows;
  } finally {
    await client.end();
  }
}

// A database as a previous release left it: only its migrations, by default
// the baseline alone, are applied and recorded, under an identity this release
// does not recognize.
async function seedPreviousRelease(config, migrationCount = 1) {
  const { backend } = config;
  const folder = `src/database/migrations/${backend}`;
  const applied = readMigrationFiles({ migrationsFolder: folder }).slice(
    0,
    migrationCount,
  );
  await runRawStatements(config, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...applied.flatMap(({ name }) =>
      splitStatements(readFileSync(`${folder}/${name}/migration.sql`, "utf8")),
    ),
    backend === "sqlite"
      ? "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)"
      : "CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())",
    ...applied.map(
      ({ hash, folderMillis, name }) =>
        `INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('${hash}', ${folderMillis}, '${name}')`,
    ),
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'bootstrap', 1)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${previousReleaseIdentity}')`,
  ]);
}

test("the operator group tables are added to a populated database of the release before them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-operator-groups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "c.sqlite"));
  const names = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${config.backend}`,
  }).map(({ name }) => name);
  const added = names.findIndex((name) => name.endsWith("_operator_groups"));
  assert.ok(added > 0);
  await seedPreviousRelease(config, added);
  const admin = "did:plc:previousadmin12345678901";
  await runRawStatements(config, [
    `INSERT INTO admins(did, added_by_did, created_at) VALUES ('${admin}', NULL, 1796810029000)`,
    "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-previous', 1, 10, 'associated', 'enabled', 1, 1, 1)",
  ]);
  const stored = () =>
    Promise.all([
      queryRaw(config, "SELECT * FROM admins"),
      queryRaw(config, "SELECT * FROM pds_hosts"),
    ]);
  const before = await stored();

  const db = await openDatabase(config);
  t.after(() => db.close());
  assert.deepEqual(await stored(), before);
  const groups = createOperatorGroupStore(db);
  const { id } = await groups.create({ name: "ops", description: null }, admin);
  await groups.addMember(id, admin, null);
  await groups.grantHost(id, "pds-previous", admin);
  assert.deepEqual(await groups.resolveOperatorHostIds(admin), [
    "pds-previous",
  ]);
});

test("the admin key table is added to a populated database of the release before it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-admin-keys-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "c.sqlite"));
  const names = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${config.backend}`,
  }).map(({ name }) => name);
  const added = names.findIndex((name) =>
    name.endsWith("_delegated_admin_keys"),
  );
  assert.ok(added > 0);
  await seedPreviousRelease(config, added);
  const host = "pds-previous";
  await runRawStatements(config, [
    `INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('${host}', 1, 10, 'associated', 'enabled', 1, 1, 1)`,
    "INSERT INTO operator_groups(id, name, created_at, updated_at) VALUES ('group-1', 'ops', 1, 1)",
    `INSERT INTO operator_group_pds_grants(group_id, host_id, created_at) VALUES ('group-1', '${host}', 1)`,
  ]);
  const stored = () =>
    Promise.all(
      ["pds_hosts", "operator_groups", "operator_group_pds_grants"].map(
        (table) => queryRaw(config, `SELECT * FROM ${table}`),
      ),
    );
  const before = await stored();

  const db = await openDatabase(config);
  t.after(() => db.close());
  assert.deepEqual(await stored(), before);
  const row = (id, fields) => ({
    id,
    label: "a tool",
    host_id: host,
    capabilities: "[]",
    created_at: 1,
    expires_at: 2,
    ...fields,
  });
  const basic = { secret_hash: "digest" };
  const delegated = { audience_did: "did:key:zDelegate" };
  await db.insert("delegated_admin_keys", row("basic", basic));
  await db.insert("delegated_admin_keys", row("delegated", delegated));
  // A key is of one kind, and for a registered host.
  for (const fields of [
    {},
    { ...basic, ...delegated },
    { ...basic, host_id: "pds-unknown" },
  ])
    await assert.rejects(
      db.insert("delegated_admin_keys", row("refused", fields)),
    );
  assert.equal((await db.read("delegated_admin_keys")).length, 2);
});

// Fails the identity update exactly like a stop between the migrator's commit
// and the update would.
const interruptIdentityUpdate = (config) =>
  runRawStatements(
    config,
    config.backend === "sqlite"
      ? [
          "CREATE TRIGGER interrupt_identity BEFORE UPDATE ON schema_identity BEGIN SELECT RAISE(ABORT, 'interrupted before identity update'); END",
        ]
      : [
          "CREATE FUNCTION interrupt_identity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'interrupted before identity update'; END $$",
          "CREATE TRIGGER interrupt_identity BEFORE UPDATE ON schema_identity FOR EACH ROW EXECUTE FUNCTION interrupt_identity()",
        ],
  );
const restoreIdentityUpdate = (config) =>
  runRawStatements(
    config,
    config.backend === "sqlite"
      ? ["DROP TRIGGER interrupt_identity"]
      : [
          "DROP TRIGGER interrupt_identity ON schema_identity",
          "DROP FUNCTION interrupt_identity()",
        ],
  );

const currentHashFor = (backend) =>
  sha256(readFileSync(`src/database/schema/${backend}.sql`, "utf8"));
const orphanSession =
  "INSERT INTO session(id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('sess-orphan', 1900000000000, 'tok-orphan', 1700000000000, 1700000000000, 'usr-missing')";
const triggerError = (e) =>
  e.code !== "SchemaConflict" &&
  String(e.cause?.message).includes("interrupted before identity update");
const ledgerCount = async (config) =>
  (await queryRaw(config, "SELECT id FROM __drizzle_migrations")).length;

async function reachInterruptedState(config) {
  await seedPreviousRelease(config);
  await interruptIdentityUpdate(config);
  await assert.rejects(() => openDatabase(config), triggerError);
  await restoreIdentityUpdate(config);
}

test("restarting the new release completes a cutover interrupted after the migrations committed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-cutover1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "c.sqlite"));
  const { backend } = config;
  const count = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${backend}`,
  }).length;
  const currentHash = currentHashFor(backend);
  await reachInterruptedState(config);
  assert.equal(await ledgerCount(config), count);
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: previousReleaseIdentity }],
  );
  assert.deepEqual(
    await queryRaw(
      config,
      "SELECT version, from_identity, to_identity FROM schema_identity_cutover",
    ),
    [
      {
        version: 1,
        from_identity: previousReleaseIdentity,
        to_identity: currentHash,
      },
    ],
  );
  const db = await openDatabase(config);
  await db.close();
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: currentHash }],
  );
  assert.equal(await ledgerCount(config), count);
  assert.deepEqual(
    await queryRaw(config, "SELECT version FROM schema_identity_cutover"),
    [],
  );
  const again = await openDatabase(config);
  await again.close();
});

test("an identity that does not match a recorded cutover stays a SchemaConflict", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-cutover2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = sha256("another identity");
  const probe = await freshDatabaseConfiguration(join(dir, "probe.sqlite"));
  const currentHash = currentHashFor(probe.backend);
  const P = previousReleaseIdentity;
  const ins = (f, to) =>
    `INSERT INTO schema_identity_cutover(version, from_identity, to_identity) VALUES (1, '${f}', '${to}')`;
  const setId = (id) =>
    `UPDATE schema_identity SET identity = '${id}' WHERE version = 1`;
  const extra = `INSERT INTO __drizzle_migrations (hash, created_at, name) VALUES ('${"e".repeat(64)}', 1, 'extra')`;
  const cases = {
    a: [setId("0".repeat(64))],
    b: [setId(P), ins(other, currentHash)],
    c: [setId(P), ins(P, other)],
    d: [
      setId(P),
      ins(P, currentHash),
      `UPDATE __drizzle_migrations SET hash = '${"f".repeat(64)}' WHERE id = 1`,
    ],
    e: [setId(P), ins(P, currentHash), extra],
  };
  for (const [name, statements] of Object.entries(cases)) {
    const config = await freshDatabaseConfiguration(
      join(dir, `${name}.sqlite`),
    );
    const db = await openDatabase(config);
    await db.close();
    await runRawStatements(config, statements);
    const snapshot = async () => [
      await queryRaw(config, "SELECT * FROM schema_identity"),
      await queryRaw(config, "SELECT * FROM schema_identity_cutover"),
    ];
    const before = await snapshot();
    await assert.rejects(
      () => openDatabase(config),
      { code: "SchemaConflict" },
      name,
    );
    assert.deepEqual(await snapshot(), before, name);
  }
});

test("an unfinished cutover recorded by an earlier attempt is overwritten and cleared", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-cutover3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "stale.sqlite"));
  const other = sha256("another identity");
  await seedPreviousRelease(config);
  await runRawStatements(config, [
    "CREATE TABLE schema_identity_cutover (version INTEGER PRIMARY KEY, from_identity TEXT NOT NULL, to_identity TEXT NOT NULL)",
    `INSERT INTO schema_identity_cutover(version, from_identity, to_identity) VALUES (1, '${previousReleaseIdentity}', '${other}')`,
  ]);
  const db = await openDatabase(config);
  await db.close();
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: currentHashFor(config.backend) }],
  );
  assert.deepEqual(
    await queryRaw(config, "SELECT version FROM schema_identity_cutover"),
    [],
  );
});

test("a cutover interrupted from the PR #102 ledger is finished by restarting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-cutover4-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "pr102.sqlite"));
  const backend = config.backend;
  const migrations = readMigrationFiles({
    migrationsFolder: `src/database/migrations/${backend}`,
  });
  const pr102ExportedIdentity =
    backend === "sqlite"
      ? "95def1b10da9cba740ca7fe57ca8093c48ff9fead5ce161f826c3566273ec9b3"
      : "7e98da4259e81f867dbe3178e463a29e12ead3e6dee139ae9471fc6f54852926";
  const pr102Ddls = migrations
    .slice(0, 3)
    .flatMap((m) =>
      splitStatements(
        readFileSync(
          `src/database/migrations/${backend}/${m.name}/migration.sql`,
          "utf8",
        ),
      ),
    );
  const entries =
    backend === "sqlite"
      ? [
          {
            name: "20261209095345_baseline",
            hash: "1fb66f2d39d0c8fe435014fa16417e86a0539fbc8fa4841e8ba8c934825a43c6",
            createdAt: 1796810025000,
          },
          {
            name: "20261209095348_admin_interface",
            hash: "2caebf599c3bba949615bee9e384638c8dcae3c92900d7adffb0832fd1033d2d",
            createdAt: 1796810028000,
          },
        ]
      : [
          {
            name: "20261209095346_baseline",
            hash: "c9f51408aa9eae2d6a41772af9df82a191e2dba46054c8292cba79be54a9b8ec",
            createdAt: 1796810026000,
          },
          {
            name: "20261209095349_admin_interface",
            hash: "f50e2d7b5bdc8a54f4a23e65b6e674e87a73101cfc6654081ecca95e53403b98",
            createdAt: 1796810029000,
          },
        ];
  const ledgerDdl =
    backend === "sqlite"
      ? "CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT)"
      : "CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint, name text, applied_at timestamp with time zone DEFAULT now())";
  const ledgerInsert =
    backend === "sqlite"
      ? `INSERT INTO __drizzle_migrations ("hash", "created_at", "name", "applied_at") VALUES ('${entries[0].hash}', ${entries[0].createdAt}, '${entries[0].name}', '2026-12-09T10:28:57.000Z'), ('${entries[1].hash}', ${entries[1].createdAt}, '${entries[1].name}', '2026-12-09T10:28:57.000Z')`
      : `INSERT INTO __drizzle_migrations ("hash", "created_at", "name") VALUES ('${entries[0].hash}', ${entries[0].createdAt}, '${entries[0].name}'), ('${entries[1].hash}', ${entries[1].createdAt}, '${entries[1].name}')`;
  await runRawStatements(config, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...pr102Ddls,
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${pr102ExportedIdentity}')`,
    ledgerDdl,
    ledgerInsert,
    "INSERT INTO admins(did, added_by_did, created_at) VALUES ('did:plc:pr102admin12345678901234', NULL, 1796810029000)",
    "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-pr102', 1, 10, 'associated', 'enabled', 1, 1, 1)",
    "INSERT INTO accounts(did, email, handle, pds_id, status, data, sequence, hosting_generation) VALUES ('did:plc:pr102user123456789012345', 'pr102@example.test', 'pr102.test', 'pds-pr102', 'active', '{}', 1, 3)",
  ]);
  await interruptIdentityUpdate(config);
  await assert.rejects(() => openDatabase(config), triggerError);
  await restoreIdentityUpdate(config);
  const db = await openDatabase(config);
  await db.close();
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: currentHashFor(backend) }],
  );
  assert.deepEqual(
    await queryRaw(config, "SELECT version FROM schema_identity_cutover"),
    [],
  );
});

test("a recorded cutover still refuses to finish while foreign-key violations exist", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-cutover5-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await freshDatabaseConfiguration(join(dir, "fk.sqlite"));
  if (config.backend !== "sqlite") {
    t.skip("SQLite-only");
    return;
  }
  await reachInterruptedState(config);
  await runRawStatements(config, [
    "PRAGMA foreign_keys = OFF",
    orphanSession,
    "PRAGMA foreign_keys = ON",
  ]);
  await assert.rejects(() => openDatabase(config), {
    code: "SchemaConflict",
    message: "Database foreign key check failed",
  });
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: previousReleaseIdentity }],
  );
  assert.equal(
    (await queryRaw(config, "SELECT version FROM schema_identity_cutover"))
      .length,
    1,
  );
  await runRawStatements(config, [
    "DELETE FROM session WHERE id = 'sess-orphan'",
  ]);
  const db = await openDatabase(config);
  await db.close();
  assert.deepEqual(
    await queryRaw(config, "SELECT identity FROM schema_identity"),
    [{ identity: currentHashFor("sqlite") }],
  );
  assert.deepEqual(
    await queryRaw(config, "SELECT version FROM schema_identity_cutover"),
    [],
  );
});

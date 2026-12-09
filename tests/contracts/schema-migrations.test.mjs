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
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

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
  assert.ok(sqliteMigrations.length >= 2);
  assert.equal(sqliteMigrations.length, pgMigrations.length);
  for (let i = 0; i < sqliteMigrations.length; i++) {
    assert.ok(sqliteMigrations[i].sql.length > 0);
    assert.ok(pgMigrations[i].sql.length > 0);
  }
});

test("pre-migrator baseline database upgrades via Drizzle migrate() under concurrent startup, preserves data, and matches fresh schema", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const upgradedConfig = await testDatabaseConfiguration(
    join(dir, "upgraded.sqlite"),
  );
  const freshConfig = await testDatabaseConfiguration(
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

  // Simulate an existing pre-migrator database initialized on `main` (no __drizzle_migrations yet),
  // including a populated cooperative account_departures row that must survive table evolution.
  const baselineDid = "did:plc:existinguser123456789012";
  const boolFalse = backend === "postgresql" ? "FALSE" : "0";
  await runRawStatements(upgradedConfig, [
    "CREATE TABLE schema_identity (version INTEGER PRIMARY KEY, identity TEXT NOT NULL)",
    ...splitStatements(baselineDdl),
    "INSERT INTO authority_phase(id, phase, generation) VALUES (1, 'registry-serving', 2)",
    `INSERT INTO schema_identity(version, identity) VALUES (1, '${baseline.hash}')`,
    "INSERT INTO pds_hosts(id, revision, configured_order, association, lifecycle, lifecycle_version, active_revision, staged_revision) VALUES ('pds-legacy', 1, 10, 'associated', 'enabled', 1, 1, 1)",
    `INSERT INTO pds_host_revisions(host_id, revision, service_did, public_url, internal_url, staged_incoming_migration, configured_order) VALUES ('pds-legacy', 1, 'did:web:legacy.example', 'https://legacy.example/', 'https://legacy-internal.example/', ${boolFalse}, 10)`,
    `INSERT INTO accounts(did, email, handle, pds_id, status, data, sequence) VALUES ('${baselineDid}', 'existing@example.test', 'existing.test', 'pds-legacy', 'departed', '{"status":"departed"}', 1)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('reg-1', 'create', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('sign-1', 'plc-sign', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO authority_operations(id, kind, request_digest, state, fence, attempt_count, pending, phase, created_at, updated_at) VALUES ('settle-1', 'account-departure', 'd', 'complete', 1, 1, ${boolFalse}, 'complete', 1000, 1000)`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${baselineDid}', 'cid-anchor', '{}')`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${baselineDid}', 'cid-pred', '{}')`,
    `INSERT INTO custody_operations(did, cid, operation) VALUES ('${baselineDid}', 'cid-move', '{}')`,
    `INSERT INTO custody_observations(id, did, directory, value) VALUES ('obs-presign', '${baselineDid}', 'https://plc.example/', '{}')`,
    `INSERT INTO custody_observations(id, did, directory, value) VALUES ('obs-settle', '${baselineDid}', 'https://plc.example/', '{}')`,
    `INSERT INTO custody_history(id, did, cid, kind, provenance, at) VALUES ('hist-sign', '${baselineDid}', 'cid-move', 'signed', 'entryway-authorized', '2026-01-01T00:00:00.000Z')`,
    `INSERT INTO account_departures(did, hosting_generation, source_host_id, source_saved_revision, source_effective_revision, source_service_did, source_plc_endpoint, inactive_request_origin, verifier_policy_generation, verifier_policy_fingerprint, inactive_deactivated_at, placement_anchor_cid, predecessor_cid, move_cid, registration_operation_id, signing_operation_id, settlement_operation_id, signing_event_id, pre_sign_observation_id, observation_id, head_before_cid, head_after_cid, before_read_at_ms, inactive_read_at_ms, after_read_at_ms, settlement_attempt_id, settlement_fence, cutoff_at_ms, proof_version) VALUES ('${baselineDid}', 1, 'pds-legacy', 1, 1, 'did:web:legacy.example', 'https://legacy.example', 'https://legacy-internal.example', 1, 'fp', '2026-01-01T00:00:00.000Z', 'cid-anchor', 'cid-pred', 'cid-move', 'reg-1', 'sign-1', 'settle-1', 'hist-sign', 'obs-presign', 'obs-settle', 'cid-move', 'cid-move', 1000, 1001, 1002, 'attempt-1', 1, 1003, 1)`,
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

  // Pre-existing authority phase, PDS host, and account rows survived intact.
  const phases = await first.read("authority_phase");
  assert.deepEqual(
    phases.map(({ id, phase, generation }) => ({ id, phase, generation })),
    [{ id: 1, phase: "registry-serving", generation: 2 }],
  );
  assert.equal((await first.read("pds_hosts")).length, 1);
  assert.equal((await first.read("accounts")).length, 1);
  const migratedDepartures = await first.read("account_departures");
  assert.equal(migratedDepartures.length, 1);
  assert.equal(migratedDepartures[0].did, baselineDid);
  assert.equal(migratedDepartures[0].custody_kind, "cooperative-plc-sign");
  assert.equal(migratedDepartures[0].signer_key, null);
  assert.equal(migratedDepartures[0].signing_operation_id, "sign-1");
  // User-key-signed departure receipts work immediately on the upgraded schema.
  await first.insert("account_departures", {
    ...migratedDepartures[0],
    hosting_generation: 2,
    custody_kind: "user-key-signed",
    signer_key: "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme",
    signing_operation_id: null,
    signing_event_id: null,
    pre_sign_observation_id: null,
  });
  assert.equal((await first.read("account_departures")).length, 2);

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
  const exportedConfig = await testDatabaseConfiguration(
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

test("unknown or tampered schema_identity fails closed with SchemaConflict", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "entryway-drizzle-unknown-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(join(dir, "unknown.sqlite"));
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
  const config = await testDatabaseConfiguration(join(dir, "tampered.sqlite"));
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
  const upgradeConfig = await testDatabaseConfiguration(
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
  const freshConfig = await testDatabaseConfiguration(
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

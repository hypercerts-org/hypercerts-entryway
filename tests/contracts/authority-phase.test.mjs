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

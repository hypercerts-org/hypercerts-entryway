import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createRequestLimits } from "../../dist/src/database/drizzle/request-limits.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "request-limits-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const first = await openDatabase(configuration);
  // Independent SQLite connections in one process block each other's event
  // loop; PostgreSQL exercises the cross-node path.
  const second =
    first.backend === "postgresql" ? await openDatabase(configuration) : first;
  t.after(async () => {
    if (second !== first) await second.close();
    await first.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { first, second };
}

test("request budgets are shared across connections, scoped by key and expire", async (t) => {
  const { first, second } = await fixture(t);
  const a = createRequestLimits(first);
  const b = createRequestLimits(second);
  assert.deepEqual(await a.spend("client", 3, 60_000), {
    allowed: true,
    retryAfterMs: 0,
  });
  assert.equal((await b.spend("client", 3, 60_000)).allowed, true);
  assert.equal((await a.spend("client", 3, 60_000)).allowed, true);
  const refused = await b.spend("client", 3, 60_000);
  assert.equal(refused.allowed, false);
  assert.ok(refused.retryAfterMs > 0 && refused.retryAfterMs <= 60_000);
  assert.equal((await a.spend("other", 3, 60_000)).allowed, true);
  await Promise.all([a.spend("short", 100, 200), b.spend("short", 100, 200)]);
  await new Promise((resolve) => setTimeout(resolve, 250));
  // A new window starts after expiry, and expired budgets are removed.
  assert.equal((await b.spend("short", 1, 60_000)).allowed, true);
  assert.equal((await b.spend("short", 1, 60_000)).allowed, false);
  await assert.rejects(a.spend("", 1, 1), /InvalidRequestLimit/);
  await assert.rejects(a.spend("x", 0, 1), /InvalidRequestLimit/);
});

test("concurrent spends never exceed a budget", async (t) => {
  const { first, second } = await fixture(t);
  const a = createRequestLimits(first);
  const b = createRequestLimits(second);
  const results = [];
  for (let round = 0; round < 10; round++)
    results.push(
      ...(await Promise.all([
        a.spend("burst", 7, 60_000),
        b.spend("burst", 7, 60_000),
      ])),
    );
  assert.equal(results.filter((result) => result.allowed).length, 7);
});

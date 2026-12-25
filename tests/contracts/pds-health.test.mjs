import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import {
  parseSpacesMigrationHealth,
  probePdsHealth,
} from "../../dist/src/pds/registry-health.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-pds-health-"));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  const peer = db.backend === "postgresql" ? await openDatabase(config) : db;
  t.after(async () => {
    if (peer !== db) await peer.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const registry = createPdsRegistry(db);
  await registry.stageHost(
    {
      hostId: "host",
      serviceDid: "did:web:host.example",
      publicUrl: "https://host.example",
      internalUrl: "https://internal.example",
      order: 1,
    },
    0,
    "stage",
  );
  await db.insert("pds_host_verifier_policies", {
    host_id: "host",
    revision: 1,
    generation: 1,
    fingerprint: "policy",
  });
  const store = createPdsHealthStore(db),
    other = createPdsHealthStore(peer);
  return { db, store, other, registry };
}
async function associate(db) {
  await db.update(
    "pds_hosts",
    { association: "associated", active_revision: 1 },
    eq(db.tables.pds_hosts.id, "host"),
  );
}
async function sample(store, publicOk, internalOk) {
  return store.complete(await store.claim("host", 1, 30_000, 0, "policy"), {
    publicOk,
    internalOk,
  });
}
test("health observes both paths with failure and recovery hysteresis without lifecycle changes", async (t) => {
  const { db, store, registry } = await fixture(t);
  assert.equal(await store.status("host"), null);
  await assert.rejects(
    store.claim("host", 1, 1000, 0, "policy"),
    /PdsHealthRevisionConflict/,
  );
  await associate(db);
  assert.equal((await sample(store, true, true)).state, "unknown");
  assert.equal((await sample(store, true, true)).state, "healthy");
  const split = await sample(store, true, false);
  assert.equal(split.state, "healthy");
  assert.equal(split.split, true);
  assert.equal(split.failures, 1);
  assert.equal((await sample(store, false, false)).state, "healthy");
  const failed = await sample(store, false, false);
  assert.equal(failed.state, "unhealthy");
  assert.equal(failed.failures, 3);
  assert.equal((await sample(store, true, true)).state, "unhealthy");
  const recovered = await sample(store, true, true);
  assert.equal(recovered.state, "healthy");
  assert.equal(recovered.fresh, true);
  assert.equal((await registry.readHost("host")).lifecycle, "disabled");
});
test("claims fence competing workers and observations age from database start time", async (t) => {
  const { db, store, other } = await fixture(t);
  await associate(db);
  const first = await store.claim("host", 1, 30_000, 0, "policy");
  await assert.rejects(
    other.claim("host", 1, 30_000, 0, "policy"),
    /PdsHealthPending/,
  );
  await db.update(
    "pds_host_health",
    { claim_expires_at: 0 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  const contenders = await Promise.allSettled([
    store.claim("host", 1, 30_000, 0, "policy"),
    other.claim("host", 1, 30_000, 0, "policy"),
  ]);
  const won = contenders.filter((entry) => entry.status === "fulfilled");
  const lost = contenders.filter((entry) => entry.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.match(lost[0].reason.message, /PdsHealthPending/);
  const next = won[0].value;
  assert.equal(next.generation, first.generation + 1);
  await assert.rejects(
    store.complete(first, { publicOk: true, internalOk: true }),
    /PdsHealthClaimConflict/,
  );
  const result = await other.complete(next, {
    publicOk: true,
    internalOk: true,
  });
  assert.equal(result.observedAt, next.observedAt);
  await db.update(
    "pds_host_health",
    { observed_at: (await db.databaseTime()) - 45_000 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  assert.equal((await store.status("host")).fresh, false);
  const staleFailure = await sample(store, false, false);
  assert.equal(staleFailure.state, "unknown");
  assert.equal(staleFailure.failures, 1);
  await assert.rejects(
    store.claim("host", 2, 1000, 0, "policy"),
    /PdsHealthRevisionConflict/,
  );
});

test("a completion is refused unless its claim still matches the row and the policy", async (t) => {
  const { db, store } = await fixture(t);
  await associate(db);
  const claim = await store.claim("host", 1, 30_000, 0, "policy");
  const observation = { publicOk: true, internalOk: true };
  const conflict = { message: "PdsHealthClaimConflict" };
  for (const changed of [
    { revision: 2 },
    { claimId: "another" },
    { generation: claim.generation + 1 },
    { observedAt: claim.observedAt + 1 },
    { policyGeneration: 2 },
    { policyFingerprint: "another" },
  ])
    await assert.rejects(
      store.complete({ ...claim, ...changed }, observation),
      changed.revision ? { message: "PdsHealthRevisionConflict" } : conflict,
    );
  const row = eq(db.tables.pds_host_health.host_id, "host");
  const policy = eq(db.tables.pds_host_verifier_policies.host_id, "host");
  await db.update("pds_host_health", { claim_expires_at: 0 }, row);
  await assert.rejects(store.complete(claim, observation), conflict);
  await db.update(
    "pds_host_health",
    { claim_expires_at: (await db.databaseTime()) + 30_000 },
    row,
  );
  await db.update("pds_host_verifier_policies", { generation: 2 }, policy);
  await assert.rejects(store.complete(claim, observation), conflict);
  await db.update("pds_host_verifier_policies", { generation: 1 }, policy);
  await db.update("pds_host_verifier_policies", { revision: 2 }, policy);
  await assert.rejects(store.complete(claim, observation), conflict);
  await db.update("pds_host_verifier_policies", { revision: 1 }, policy);
  assert.equal((await store.complete(claim, observation)).failures, 0);
  await assert.rejects(store.complete(claim, observation), conflict);
});

test("a previously healthy sample expiring during a probe cannot be carried forward", async (t) => {
  const { db, store } = await fixture(t);
  await associate(db);
  await sample(store, true, true);
  assert.equal((await sample(store, true, true)).state, "healthy");
  const claim = await store.claim("host", 1, 30_000, 0, "policy");
  await db.update(
    "pds_host_health",
    { observed_at: claim.observedAt - 44_999 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  const result = await store.complete(claim, {
    publicOk: true,
    internalOk: true,
  });
  assert.equal(result.observedAt, claim.observedAt);
  assert.equal(result.state, "unknown");
  assert.equal(result.successes, 1);
  const second = await sample(store, true, true);
  assert.equal(second.state, "healthy");
  assert.equal(second.successes, 2);
});

test("sample interval and verifier policy are fenced across workers", async (t) => {
  const { db, store, other } = await fixture(t);
  await associate(db);
  const first = await store.claim("host", 1, 30_000, 10_000, "policy");
  await store.complete(first, { publicOk: true, internalOk: true });
  await assert.rejects(
    other.claim("host", 1, 30_000, 0, "policy"),
    /PdsHealthNotDue/,
  );
  await db.update(
    "pds_host_health",
    { next_sample_at: 0 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  const pending = await other.claim("host", 1, 30_000, 10_000, "policy");
  await db.update(
    "pds_host_verifier_policies",
    { generation: 2, fingerprint: "new-policy" },
    eq(db.tables.pds_host_verifier_policies.host_id, "host"),
  );
  await assert.rejects(
    other.complete(pending, { publicOk: true, internalOk: true }),
    /PdsHealthClaimConflict/,
  );
  assert.equal((await store.status("host")).fresh, false);
  await assert.rejects(
    store.claim("host", 1, 30_000, 0, "policy"),
    /PdsHealthPolicyConflict/,
  );
  await db.update(
    "pds_host_health",
    { claim_expires_at: 0 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  const changed = await store.claim("host", 1, 30_000, 0, "new-policy");
  const result = await store.complete(changed, {
    publicOk: true,
    internalOk: true,
  });
  assert.equal(result.state, "unknown");
  assert.equal(result.successes, 1);
});

test("a sample under a superseded revision reads as unknown and stale instead of failing", async (t) => {
  const { db, store } = await fixture(t);
  await associate(db);
  const observed = await sample(store, true, true);
  await sample(store, true, true);
  assert.equal(observed.revision, 1);
  assert.equal((await store.status("host")).state, "healthy");
  await db.update(
    "pds_hosts",
    { revision: 2, active_revision: 2 },
    eq(db.tables.pds_hosts.id, "host"),
  );
  const status = await store.status("host");
  assert.equal(status.state, "unknown");
  assert.equal(status.fresh, false);
  assert.equal(status.revision, 1);
});

const FULL_SUMMARY = {
  publisher: "entryway",
  total: 10,
  storesMigrated: 7,
  keysPublished: 6,
  unpublishable: 1,
  deactivated: 1,
  failing: 1,
  sweepFailing: 0,
};

test("health stores, clears, validates, and strips stale spacesMigration telemetry", async (t) => {
  const { db, store } = await fixture(t);
  await associate(db);
  const put = async (spacesMigration) =>
    store.complete(await store.claim("host", 1, 30_000, 0, "policy"), {
      publicOk: true,
      internalOk: true,
      ...(spacesMigration === undefined ? {} : { spacesMigration }),
    });

  assert.deepEqual((await put(FULL_SUMMARY)).spacesMigration, FULL_SUMMARY);
  assert.deepEqual((await store.status("host")).spacesMigration, FULL_SUMMARY);
  assert.deepEqual((await put({ publisher: "entryway" })).spacesMigration, {
    publisher: "entryway",
  });
  assert.equal("spacesMigration" in (await put(undefined)), false);
  assert.equal("spacesMigration" in (await store.status("host")), false);

  await put(FULL_SUMMARY);
  await db.update(
    "pds_host_verifier_policies",
    { generation: 2, fingerprint: "next-policy" },
    eq(db.tables.pds_host_verifier_policies.host_id, "host"),
  );
  const policyStale = await store.status("host");
  assert.equal(policyStale.state, "unknown");
  assert.equal("spacesMigration" in policyStale, false);

  const resetClaim = await store.claim("host", 1, 30_000, 0, "next-policy");
  const [afterReset] = await db.read("pds_host_health", {
    where: eq(db.tables.pds_host_health.host_id, "host"),
  });
  assert.equal(afterReset.spaces_migration, null);
  await store.complete(resetClaim, {
    publicOk: true,
    internalOk: true,
    spacesMigration: FULL_SUMMARY,
  });
  await db.update(
    "pds_hosts",
    { revision: 2, active_revision: 2 },
    eq(db.tables.pds_hosts.id, "host"),
  );
  const revStale = await store.status("host");
  assert.equal(revStale.state, "unknown");
  assert.equal("spacesMigration" in revStale, false);

  await db.update(
    "pds_hosts",
    { revision: 1, active_revision: 1 },
    eq(db.tables.pds_hosts.id, "host"),
  );
  const badClaim = await store.claim("host", 1, 30_000, 0, "next-policy");
  for (const spacesMigration of [
    { publisher: "entryway", total: 1 },
    { ...FULL_SUMMARY, total: -1 },
    { ...FULL_SUMMARY, extra: 1 },
  ]) {
    await assert.rejects(
      store.complete(badClaim, {
        publicOk: true,
        internalOk: true,
        spacesMigration,
      }),
      /InvalidPdsHealthObservation/,
    );
  }
});

test("parseSpacesMigrationHealth and probePdsHealth validate strictly and stay fail-open", async (t) => {
  assert.deepEqual(
    parseSpacesMigrationHealth({ spacesMigration: FULL_SUMMARY }),
    FULL_SUMMARY,
  );
  assert.deepEqual(
    parseSpacesMigrationHealth({ spacesMigration: { publisher: "entryway" } }),
    { publisher: "entryway" },
  );
  for (const raw of [
    null,
    {},
    { spacesMigration: null },
    { spacesMigration: "entryway" },
    { spacesMigration: [] },
    { spacesMigration: { publisher: "BAD!" } },
    { spacesMigration: { publisher: "entryway", total: 1 } },
    { spacesMigration: { ...FULL_SUMMARY, total: -1 } },
    { spacesMigration: { ...FULL_SUMMARY, total: 1.5 } },
    { spacesMigration: { ...FULL_SUMMARY, unknown: 0 } },
  ]) {
    assert.equal(parseSpacesMigrationHealth(raw), null);
  }

  const dir = mkdtempSync(join(tmpdir(), "entryway-health-probe-"));
  const key = join(dir, "k.pem");
  const cert = join(dir, "c.pem");
  const openssl = [
    "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1",
    "-subj /CN=fixture.test -addext subjectAltName=DNS:fixture.test",
  ]
    .join(" ")
    .split(" ")
    .concat(["-keyout", key, "-out", cert]);
  execFileSync("/usr/bin/openssl", openssl, { stdio: "ignore" });
  let body = {};
  const server = https.createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    },
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = `https://fixture.test:${server.address().port}`;
  const verifier = {
    targets: new Map([[origin, ["127.0.0.1"]]]),
    ca: readFileSync(cert),
  };
  const rev = { publicUrl: `${origin}/`, internalUrl: `${origin}/` };
  const ok = { publicOk: true, internalOk: true };
  for (const [payload, expected] of [
    [
      { spacesMigration: FULL_SUMMARY },
      { ...ok, spacesMigration: FULL_SUMMARY },
    ],
    [
      { spacesMigration: { publisher: "entryway" } },
      { ...ok, spacesMigration: { publisher: "entryway" } },
    ],
    [{ spacesMigration: { publisher: "entryway", total: -1 } }, ok],
  ]) {
    body = payload;
    assert.deepEqual(await probePdsHealth(rev, verifier, 5_000), expected);
  }
});

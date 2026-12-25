import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountDirectory } from "../../dist/src/database/drizzle/account-directory.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createSpacesMigrationStore } from "../../dist/src/database/drizzle/spaces-migration.js";
import { createStatusChange } from "../../dist/src/features/account-settings/change-status.mjs";
import { createAccountTakedown } from "../../dist/src/features/account-takedown/set-takedown.js";
import { createSpacesMigrationWorker } from "../../dist/src/features/spaces-migration/worker.js";
import { createOAuth } from "../../dist/src/features/oauth-authorization/provider.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { createBrowser, createOAuthClient } from "../support/oauth-client.mjs";
import { createProtocolWorld } from "../support/protocol-world.mjs";

let seq = 1;

async function openFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "entryway-kem-worker-"));
  const cfg = await testDatabaseConfiguration(join(dir, "authority.sqlite"));
  const db = await openDatabase(cfg);
  const peer = db.backend === "postgresql" ? await openDatabase(cfg) : db;
  t.after(async () => {
    if (peer !== db) await peer.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    db,
    peer,
    store: createSpacesMigrationStore(db),
    peerStore: createSpacesMigrationStore(peer),
    health: createPdsHealthStore(db),
    directory: createAccountDirectory(db),
  };
}

async function seedHost(db, hostId, spacesMigration) {
  const url = `https://${hostId}.example`;
  await createPdsRegistry(db).stageHost(
    {
      hostId,
      serviceDid: `did:web:${hostId}.example`,
      publicUrl: url,
      internalUrl: url,
      order: 1,
    },
    0,
    `stage-${hostId}`,
  );
  await db.update(
    "pds_hosts",
    { association: "associated", active_revision: 1 },
    eq(db.tables.pds_hosts.id, hostId),
  );
  const now = await db.databaseTime();
  await db.insert("pds_host_verifier_policies", {
    host_id: hostId,
    revision: 1,
    generation: 1,
    fingerprint: "fp",
  });
  await db.insert("pds_host_health", {
    host_id: hostId,
    revision: 1,
    state: "healthy",
    public_ok: true,
    internal_ok: true,
    failures: 0,
    successes: 2,
    observed_at: now,
    completed_at: now,
    generation: 1,
    policy_generation: 1,
    policy_fingerprint: "fp",
    spaces_migration:
      spacesMigration === null ? null : JSON.stringify(spacesMigration),
  });
}

async function seedAccount(db, did, pdsId, overrides = {}) {
  const id = seq++;
  const status = overrides.status ?? "active";
  const takedownRef = overrides.takedownRef ?? null;
  await db.insert("accounts", {
    did,
    email: `kem-${id}@example.test`,
    handle: `kem-${id}.example.test`,
    pds_id: pdsId,
    status,
    takedown_ref: takedownRef,
    takedown_sync_pending: false,
    data: JSON.stringify({
      did,
      email: `kem-${id}@example.test`,
      emailVerified: true,
      handle: `kem-${id}.example.test`,
      pdsId,
      pdsUrl: `https://${pdsId}.example`,
      pdsRevision: 1,
      status,
      ...(takedownRef ? { takedownRef } : {}),
    }),
    sequence: id,
  });
}

function makeWorker(db, store, owner, publishKem, overrides = {}) {
  const health = createPdsHealthStore(db);
  const directory = createAccountDirectory(db);
  return createSpacesMigrationWorker({
    store,
    publishKem,
    listAssociatedHostIds: async () => overrides.hostIds ?? ["host-a"],
    readHostHealth: (hostId) => health.status(hostId),
    listActiveAccounts: (hostIds, limit, before) =>
      directory.list({ hostIds, status: "active", limit, before }),
    owner,
    enabled: true,
    publishIntervalMs: overrides.publishIntervalMs ?? 0,
    jitterWindowMs: overrides.jitterWindowMs ?? 0,
    batchLimit: overrides.batchLimit ?? 10,
  });
}

const okOutcome = (did) => ({
  status: "published",
  kemKey: `did:key:z${did.slice(-6)}`,
  alreadyPublished: false,
  plcOpCid: `cid-${did}`,
});

const activeSummary = (total) => ({
  publisher: "entryway",
  total,
  storesMigrated: total,
  keysPublished: 0,
  unpublishable: 0,
  deactivated: 0,
  failing: 0,
  sweepFailing: 0,
});

test("multi-node workers claim each DID once, enforce DB jitter/pacing, and let priority bypass", async (t) => {
  const { db, peer, store, peerStore } = await openFixture(t);
  await seedHost(db, "host-a", activeSummary(3));
  const dids = ["did:plc:m1", "did:plc:m2", "did:plc:m3"];
  for (const did of dids) await seedAccount(db, did, "host-a");

  // With jitter active, normal DIDs wait while a priority=1 DID publishes immediately.
  const published = [];
  const workerA = makeWorker(
    db,
    store,
    "node-a",
    async (did) => {
      published.push(["a", did]);
      return okOutcome(did);
    },
    { jitterWindowMs: 60_000, publishIntervalMs: 60_000 },
  );
  const workerB = makeWorker(
    peer,
    peerStore,
    "node-b",
    async (did) => {
      published.push(["b", did]);
      return okOutcome(did);
    },
    { jitterWindowMs: 60_000, publishIntervalMs: 60_000 },
  );
  await store.ensureGlobalState(60_000);
  await workerA.runPass();
  assert.equal(published.length, 0);

  await store.bumpPriority("did:plc:m2", "host-a");
  await workerB.runPass();
  assert.deepEqual(published, [["b", "did:plc:m2"]]);

  // Clear jitter window: concurrent passes across two nodes honor interval pacing (at most 1 normal DID).
  const now = await db.databaseTime();
  await db.update(
    "spaces_kem_migration_state",
    { publish_start_at: now - 1, next_publish_at: null },
    eq(db.tables.spaces_kem_migration_state.id, 1),
  );
  await Promise.all([workerA.runPass(), workerB.runPass()]);
  assert.equal(published.length, 2);

  // Clear pacing window: remaining DID publishes once across both nodes.
  await db.update(
    "spaces_kem_migration_state",
    { next_publish_at: now - 1 },
    eq(db.tables.spaces_kem_migration_state.id, 1),
  );
  await Promise.all([workerA.runPass(), workerB.runPass()]);
  const uniqueDids = new Set(published.map(([, did]) => did));
  assert.equal(published.length, 3);
  assert.equal(uniqueDids.size, 3);
});

test("global PLC 429 backoff pauses sibling nodes including priority rows and resets on success", async (t) => {
  const { db, peer, store, peerStore } = await openFixture(t);
  await seedHost(db, "host-a", activeSummary(2));
  await seedAccount(db, "did:plc:b1", "host-a");
  await seedAccount(db, "did:plc:b2", "host-a");

  const workerA = makeWorker(db, store, "node-a", async () => {
    throw Object.assign(new Error("plc 429"), { status: 429 });
  });
  await workerA.runPass();
  const backedOff = await store.readGlobalState();
  assert.ok(backedOff && backedOff.backoffMs >= 30_000);
  assert.ok(backedOff.backoffUntil !== null);

  await store.bumpPriority("did:plc:b2", "host-a");
  let siblingCalls = 0;
  const workerB = makeWorker(peer, peerStore, "node-b", async (did) => {
    siblingCalls++;
    return okOutcome(did);
  });
  await workerB.runPass();
  assert.equal(siblingCalls, 0);

  const now = await db.databaseTime();
  await db.update(
    "spaces_kem_migration_state",
    { backoff_until: now - 1 },
    eq(db.tables.spaces_kem_migration_state.id, 1),
  );
  await workerB.runPass();
  assert.equal(siblingCalls, 1);
  const reset = await store.readGlobalState();
  assert.equal(reset.backoffMs, 0);
  assert.equal(reset.backoffUntil, null);
});

test("host gating skips pre-0.7.1 and counter-omitted complete hosts until numeric counters appear", async (t) => {
  const { db, store } = await openFixture(t);
  await seedHost(db, "host-old", null);
  await seedHost(db, "host-done", { publisher: "entryway" });
  await seedAccount(db, "did:plc:old1", "host-old");
  await seedAccount(db, "did:plc:done1", "host-done");
  await seedAccount(db, "did:plc:td1", "host-done", { takedownRef: "td-1" });

  const called = [];
  const worker = makeWorker(
    db,
    store,
    "node-a",
    async (did) => {
      called.push(did);
      return okOutcome(did);
    },
    { hostIds: ["host-old", "host-done"] },
  );
  await worker.runPass();
  assert.deepEqual(called, []);

  await db.update(
    "pds_host_health",
    { spaces_migration: JSON.stringify(activeSummary(2)) },
    eq(db.tables.pds_host_health.host_id, "host-done"),
  );
  await worker.runPass();
  assert.deepEqual(called, ["did:plc:done1"]);
  assert.equal(await store.read("did:plc:td1"), null);
});

test("reactivation, takedown reversal, and host-change enqueue update spaces_kem_migrations atomically", async (t) => {
  const { db, store } = await openFixture(t);
  await seedHost(db, "host-a", { publisher: "entryway" });
  await seedHost(db, "host-b", { publisher: "entryway" });
  await seedAccount(db, "did:plc:deact", "host-a", { status: "deactivated" });
  await seedAccount(db, "did:plc:taken", "host-a", { takedownRef: "ref-1" });
  await store.enqueue({ did: "did:plc:deact", pdsId: "host-a" });
  await store.park("did:plc:deact");
  await store.enqueue({ did: "did:plc:taken", pdsId: "host-a" });
  await store.park("did:plc:taken");

  const storage = createAccountStorage(db);
  const setStatus = createStatusChange({
    db,
    get: (did) => storage.getByDid(did),
    save: (row) => storage.saveAccount(row),
    journal: async () => {},
    serialized: (_did, fn) => fn(),
    assertNoMigration: async () => {},
    admin: async () => {},
    onReactivated: (did, pdsId) => store.unpark(did, pdsId),
  });
  await setStatus("did:plc:deact", "active");
  assert.equal((await store.read("did:plc:deact")).state, "pending");

  const takedown = createAccountTakedown({
    db,
    storage,
    get: (did) => storage.getByDid(did),
    pdsFor: async () => ({ id: "host-a" }),
    pds: { write: async () => {}, read: async () => false },
    serialized: (_did, fn) => fn(),
    assertNoMigration: async () => {},
    unfinishedMoveTarget: async () => null,
    revokeAccount: async () => {},
    recordEvent: async () => {},
    onTakedownReversed: (did, pdsId) => store.unpark(did, pdsId),
  });
  await takedown.set("did:plc:taken", {
    applied: false,
    actor: { did: null, role: "fleet-admin" },
  });
  assert.equal((await store.read("did:plc:taken")).state, "pending");

  // Reopen on host change (post-move / post-activation) syncs pds_id and re-queues published rows.
  await seedAccount(db, "did:plc:moved", "host-a");
  await store.enqueue({ did: "did:plc:moved", pdsId: "host-a" });
  const lease = await store.claimNext({
    owner: "w1",
    leaseMs: 30_000,
    publishIntervalMs: 0,
    eligibleHostIds: ["host-a"],
  });
  await store.recordPublished(lease.did, "w1");
  await store.enqueue({
    did: "did:plc:moved",
    pdsId: "host-b",
    reopenOnHostChange: true,
  });
  const reopened = await store.read("did:plc:moved");
  assert.equal(reopened.state, "pending");
  assert.equal(reopened.pdsId, "host-b");
});

test("OAuth onTokenCreated bumps priority for direct and include: space scopes and fails open on DB error", async (t) => {
  const publicId = "http://localhost";
  const publicRedirect = "http://127.0.0.1/";
  const directScope = "atproto space:*?authority=*&action=read_self";
  const includeScope = "atproto include:org.example.spaces.read";
  const clientIdFor = (scope) =>
    `${publicId}?scope=${encodeURIComponent(scope)}`;
  const world = await createProtocolWorld();
  t.after(() => world.close());
  const account = await world.signUp("spacesoauth");
  const browser = createBrowser(world);
  await browser.signIn(account.email);
  const store = createSpacesMigrationStore(world.db);
  const hidden = (html, name) =>
    html.match(new RegExp(`name="${name}"[^>]*value="([^"]+)"`))?.[1];
  const issueForScope = async (scope) => {
    const clientId = clientIdFor(scope);
    const client = await createOAuthClient(world, {
      clientId,
      redirectUri: publicRedirect,
      scope,
    });
    const pushed = await client.push();
    assert.equal(pushed.status, 201, JSON.stringify(pushed.body));
    const page = await browser.send(
      `/oauth/authorize?client_id=${encodeURIComponent(clientId)}&request_uri=${encodeURIComponent(pushed.body.request_uri)}`,
    );
    const approved = await browser.send("/auth/consent", {
      flow: hidden(page.text, "flow"),
      csrf: hidden(page.text, "csrf"),
      did: hidden(page.text, "did"),
      decision: "approve",
      acknowledge: "acknowledged",
    });
    assert.equal(approved.status, 303);
    const callback = new URL(approved.headers.location);
    const tokens = await client.exchange({
      code: callback.searchParams.get("code"),
      verifier: pushed.verifier,
    });
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return tokens.body;
  };

  // Non-space scope does not create or bump a migration row.
  await issueForScope("atproto");
  assert.equal(await store.read(account.did), null);

  // Direct space: scope bumps priority to 1.
  await issueForScope(directScope);
  const directRow = await store.read(account.did);
  assert.equal(directRow?.priority, 1);

  // Expanded include: permission set containing a space permission also bumps priority.
  await store.remove(account.did);
  const now = new Date();
  await world.db.set("oauth:lexicons", "org.example.spaces.read", {
    createdAt: now,
    updatedAt: now,
    lastSucceededAt: now,
    uri: null,
    lexicon: {
      lexicon: 1,
      id: "org.example.spaces.read",
      defs: {
        main: {
          type: "permission-set",
          permissions: [
            {
              type: "permission",
              resource: "space",
              authority: "self",
              spaceType: "org.example.spaces.chat",
              collection: ["org.example.spaces.note"],
              action: ["read_self"],
            },
          ],
        },
      },
    },
  });
  await issueForScope(includeScope);
  assert.equal((await store.read(account.did))?.priority, 1);

  // Fail-open: a throwing onSpaceTokenIssued never cancels token creation.
  let called = 0;
  const oauth = await createOAuth({
    app: { get() {}, post() {}, use() {} },
    db: world.db,
    config: world.config,
    accounts: {
      associatedPds: async () => [],
      get: async () => null,
    },
    accountAccess: {},
    mail: {},
    onSpaceTokenIssued: async () => {
      called++;
      throw Object.assign(new Error("db unavailable"), {
        code: "DatabaseUnavailable",
      });
    },
  });
  await assert.doesNotReject(() =>
    oauth.provider.hooks.onTokenCreated({
      account: { did: account.did },
      scope: "atproto space:*?authority=*&action=read_self",
    }),
  );
  assert.equal(called, 1);
});

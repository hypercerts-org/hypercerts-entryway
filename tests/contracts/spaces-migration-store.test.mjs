import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import {
  assertNoPdsAuthorityReferences,
  assertNoPdsHostReferences,
} from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { createSpacesMigrationStore } from "../../dist/src/database/drizzle/spaces-migration.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

let nextSequence = 1;

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-spaces-migration-"));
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
  return {
    db,
    store: createSpacesMigrationStore(db),
    other: createSpacesMigrationStore(peer),
  };
}

const claim = (store, owner = "w1", overrides = {}) =>
  store.claimNext({
    owner,
    leaseMs: 30_000,
    publishIntervalMs: 0,
    eligibleHostIds: ["host-a"],
    ...overrides,
  });

async function seedAccount(
  db,
  did,
  pdsId,
  pdsUrl = `https://${pdsId}.example`,
) {
  const seq = nextSequence++;
  await db.insert("accounts", {
    did,
    email: `user-${seq}@example.test`,
    handle: `user-${seq}.example.test`,
    pds_id: pdsId,
    status: "active",
    data: JSON.stringify({ did, pdsId, pdsUrl, pdsRevision: 1 }),
    sequence: seq,
  });
}

async function associateHost(db, hostId) {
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
  await db.insert("pds_host_enrollment_events", {
    id: `evt-${hostId}`,
    host_id: hostId,
    revision: 1,
    kind: "associate",
    principal_class: "admin",
    idempotency_key: `assoc-${hostId}`,
    request: "{}",
    receipt_id: `rcpt-${hostId}`,
    attestation_id: `att-${hostId}`,
    generation: 1,
    policy_generation: 1,
    manifest_fingerprint: "fp",
    receipt_snapshot: "{}",
    expires_at: now + 60_000,
    created_at: now,
    result: "{}",
  });
}

test("singleton global state preserves publishStartAt and rejects id !== 1", async (t) => {
  const { db, store } = await fixture(t);
  assert.equal(await store.readGlobalState(), null);
  const first = await store.ensureGlobalState(60_000);
  assert.ok(first.publishStartAt !== null);
  assert.equal(
    (await store.ensureGlobalState(120_000)).publishStartAt,
    first.publishStartAt,
  );
  await assert.rejects(
    db.insert("spaces_kem_migration_state", {
      id: 2,
      publish_start_at: null,
      next_publish_at: null,
      backoff_until: null,
      backoff_ms: 0,
      updated_at: await db.databaseTime(),
    }),
  );
});

test("seedPending, enqueue, reopenOnHostChange, and countByState work idempotently", async (t) => {
  const { db, store } = await fixture(t);
  const didA = "did:plc:aaaa11111111111111111111";
  const didB = "did:plc:bbbb22222222222222222222";
  await seedAccount(db, didA, "host-a");
  await seedAccount(db, didB, "host-b");
  assert.equal(
    await store.seedPending([
      { did: didA, pdsId: "host-a" },
      { did: didB, pdsId: "host-b" },
    ]),
    2,
  );
  assert.equal(await store.seedPending([{ did: didA, pdsId: "host-a" }]), 0);
  const counts = (pdsId) => store.countByState(pdsId);
  assert.deepEqual(await counts(), {
    pending: 2,
    published: 0,
    unpublishable: 0,
    parked: 0,
  });
  assert.deepEqual(await counts("host-a"), {
    pending: 1,
    published: 0,
    unpublishable: 0,
    parked: 0,
  });
  assert.equal((await claim(store))?.did, didA);
  assert.equal(await store.recordPublished(didA, "w1"), true);
  await store.enqueue({ did: didA, pdsId: "host-b", reopenOnHostChange: true });
  const reopened = await store.read(didA);
  assert.equal(reopened?.pdsId, "host-b");
  assert.equal(reopened?.state, "pending");
});

test("claimNext enforces jitter, priority bypass, cross-node pacing, global backoff, host filter, and lease fencing", async (t) => {
  const { db, store, other } = await fixture(t);
  const didNorm1 = "did:plc:norm11111111111111111111";
  const didNorm2 = "did:plc:norm22222222222222222222";
  const didPrio = "did:plc:prio33333333333333333333";
  const didOtherHost = "did:plc:othr44444444444444444444";
  for (const [did, pdsId] of [
    [didNorm1, "host-a"],
    [didNorm2, "host-a"],
    [didPrio, "host-a"],
    [didOtherHost, "host-b"],
  ]) {
    await seedAccount(db, did, pdsId);
  }
  await store.ensureGlobalState(60_000);
  await store.seedPending([
    { did: didNorm1, pdsId: "host-a" },
    { did: didNorm2, pdsId: "host-a" },
    { did: didOtherHost, pdsId: "host-b" },
  ]);
  assert.equal(await claim(store, "w1", { publishIntervalMs: 4_500 }), null);
  await store.bumpPriority(didPrio, "host-a");
  const prio = await claim(store, "w1", { publishIntervalMs: 4_500 });
  assert.equal(prio?.did, didPrio);
  assert.equal(prio?.priority, 1);

  await db.update(
    "spaces_kem_migration_state",
    { publish_start_at: 0, next_publish_at: 0 },
    eq(db.tables.spaces_kem_migration_state.id, 1),
  );
  const contenders = await Promise.all([
    claim(store, "w1", { publishIntervalMs: 60_000 }),
    claim(other, "w2", { publishIntervalMs: 60_000 }),
  ]);
  const claimed = contenders.filter(Boolean);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].pdsId, "host-a");

  await db.update(
    "spaces_kem_migrations",
    { lease_expires_at: 0 },
    eq(db.tables.spaces_kem_migrations.did, claimed[0].did),
  );
  await db.update(
    "spaces_kem_migration_state",
    { next_publish_at: 0 },
    eq(db.tables.spaces_kem_migration_state.id, 1),
  );
  assert.equal((await claim(other, "w2"))?.did, claimed[0].did);
  assert.equal(await store.recordPublished(claimed[0].did, "w1"), false);
  assert.equal(
    await store.recordUnpublishable(claimed[0].did, "w1", "did-web"),
    false,
  );
  assert.equal(
    await store.recordRetryableFailure({
      did: claimed[0].did,
      leaseOwner: "w1",
      errorCode: "PlcUnavailable",
      delayMs: 1_000,
    }),
    false,
  );
  assert.equal(await store.defer(claimed[0].did, "w1", 1_000), false);

  assert.equal((await store.recordGlobalBackoff()).backoffMs, 30_000);
  assert.equal((await store.recordGlobalBackoff()).backoffMs, 60_000);
  assert.equal(
    (await store.recordGlobalBackoff({ retryAfterMs: 120_000 })).backoffMs,
    120_000,
  );
  await store.bumpPriority(didNorm2, "host-a");
  assert.equal(await claim(other, "w2"), null);
  await store.clearGlobalBackoff();
  assert.equal((await claim(other, "w2"))?.did, didNorm2);
});

test("park, unpark, retryable failure, defer, unpublishable, and remove transitions", async (t) => {
  const { db, store } = await fixture(t);
  const did = "did:plc:tran55555555555555555555";
  await seedAccount(db, did, "host-a");
  await store.enqueue({ did, pdsId: "host-a" });
  assert.equal(await store.park(did), true);
  assert.equal(await claim(store), null);
  assert.equal(await store.unpark(did, "host-a"), true);

  assert.equal((await claim(store))?.did, did);
  assert.equal(await store.defer(did, "w1", 0), true);
  assert.equal((await store.read(did))?.attempts, 0);
  assert.equal((await store.read(did))?.lastError, null);

  assert.equal((await claim(store))?.did, did);
  assert.equal(
    await store.recordRetryableFailure({
      did,
      leaseOwner: "w1",
      errorCode: "AuthorityNotDelegated",
      delayMs: 0,
    }),
    true,
  );
  const failed = await store.read(did);
  assert.equal(failed?.attempts, 1);
  assert.equal(failed?.lastError, "AuthorityNotDelegated");

  assert.equal((await claim(store))?.did, did);
  assert.equal(await store.recordUnpublishable(did, "w1", "did-web"), true);
  const terminal = await store.read(did);
  assert.equal(terminal?.state, "unpublishable");
  assert.equal(terminal?.unpublishableReason, "did-web");
  assert.equal(await store.remove(did), true);
  assert.equal(await store.read(did), null);
});

test("enrollment guard decodes spaces_kem_migrations.pds_id and ignores singleton pacing state", async (t) => {
  const { db, store } = await fixture(t);
  const checkAuth = () => db.transact(() => assertNoPdsAuthorityReferences(db));
  const checkHost = (h) => db.transact(() => assertNoPdsHostReferences(db, h));
  await store.ensureGlobalState(0);
  await checkAuth();
  await associateHost(db, "host-a");
  await associateHost(db, "host-b");
  const did = "did:plc:enrl66666666666666666666";
  await seedAccount(db, did, "host-a");
  await store.enqueue({ did, pdsId: "host-a" });

  await assert.rejects(checkAuth(), /PdsEnrollmentReferencesExist/);
  await checkHost("host-b");
  await assert.rejects(checkHost("host-a"), /PdsEnrollmentReferencesExist/);

  await db.update(
    "spaces_kem_migrations",
    { pds_id: "host-b" },
    eq(db.tables.spaces_kem_migrations.did, did),
  );
  await assert.rejects(checkHost("host-b"), /PdsEnrollmentReferencesUnmapped/);

  const movedData = JSON.stringify({
    did,
    pdsId: "host-b",
    pdsUrl: "https://host-b.example",
    pdsRevision: 1,
  });
  await db.update(
    "accounts",
    { pds_id: "host-b", data: movedData },
    eq(db.tables.accounts.did, did),
  );
  await checkHost("host-a");
});

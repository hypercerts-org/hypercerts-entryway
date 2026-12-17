import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import {
  testDatabaseConfiguration,
  failureTrigger,
  removeFailureTrigger,
  hasFailure,
} from "../support/database-fixture.mjs";
import {
  seedRegistry,
  insertPlacedAccount,
  placementClaimVerifier,
} from "../support/registry-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

const host = (id, order) => ({
  id,
  did: `did:web:${id}.example`,
  url: `https://${id}.example`,
  order,
});
const didFor = (name) => `did:plc:${name.padEnd(24, "a").slice(0, 24)}`;

/** A seeded registry with enabled hosts `source`, `target`, `other` and
 * `gone`, a stored-but-unassociated host `staged`, and a drain store on each
 * connection. PostgreSQL gets a second connection for racing writers. */
async function fixture(t, { activate = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-drain-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(configuration),
    peer = db.backend === "postgresql" ? await openDatabase(configuration) : db;
  t.after(async () => {
    if (peer !== db) await peer.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(
    db,
    [host("source", 0), host("target", 1), host("other", 2), host("gone", 3)],
    { activate },
  );
  await seeded.registry.stageHostWithCredentials(
    {
      host: {
        hostId: "staged",
        serviceDid: "did:web:staged.example",
        publicUrl: "https://staged.example",
        internalUrl: "https://staged.example",
        order: 4,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "stage-staged",
  );
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "pds-drain-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const nodeFor = (connection) => {
    const registry = createPdsRegistry(
      connection,
      seeded.keyring,
      () => seeded.trust,
    );
    return createPdsDrainStore(
      connection,
      createPdsLifecycle(
        connection,
        registry,
        createPdsHealthStore(connection),
        () => seeded.trust,
        seeded.policyFor,
      ),
    );
  };
  const ports = { db, placement, ownership, storage };
  return {
    db,
    peer,
    path: join(directory, "authority.sqlite"),
    seeded,
    nodeFor,
    drains: nodeFor(db),
    peerDrains: nodeFor(peer),
    /** Account placed through the real placement authority (host must be enabled). */
    async place(hostId, name, status = "active") {
      await insertPlacedAccount(ports, {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pdsId: hostId,
        pdsUrl: `https://${hostId}.example`,
        status,
        createdAt: new Date().toISOString(),
      });
      return didFor(name);
    },
    /** A row landing on a host after its drain started, as an in-flight signup would. */
    async land(hostId, name, sequence) {
      await db.insert("accounts", {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pds_id: hostId,
        status: "active",
        data: "{}",
        sequence,
      });
      return didFor(name);
    },
    /** `count` active rows landing on a host, written 500 rows a statement.
     * Names are `<prefix>00000`, `<prefix>00001`, …, so DID order is name
     * order and also the order the rows are written in. Sequences rise from
     * `firstSequence`, or fall to it when `descending`, so sequence order
     * can be the reverse of both. Returns the DIDs in sequence order. */
    async landMany(
      hostId,
      count,
      { prefix, firstSequence, descending = false },
    ) {
      const rows = Array.from({ length: count }, (_, index) => {
        const name = `${prefix}${String(index).padStart(5, "0")}`;
        return {
          did: didFor(name),
          email: `${name}@example.test`,
          handle: `${name}.example.test`,
          pds_id: hostId,
          status: "active",
          data: "{}",
          sequence: firstSequence + (descending ? count - 1 - index : index),
        };
      });
      for (let offset = 0; offset < rows.length; offset += 500)
        await db.insert("accounts", rows.slice(offset, offset + 500));
      return rows.sort((a, b) => a.sequence - b.sequence).map((row) => row.did);
    },
    host: (id) => seeded.registry.readHost(id),
    /** Everything a refused start must leave untouched. */
    async snapshot() {
      const hosts = {};
      for (const id of ["source", "target", "other", "gone", "staged"])
        hosts[id] = await seeded.registry.readHost(id);
      return {
        hosts,
        runs: await db.read("pds_host_drains"),
        items: await db.read("pds_host_drain_items"),
        events: (await db.read("pds_host_lifecycle_events")).length,
      };
    },
  };
}
const start = (version = 1, extra = {}) => ({
  revision: 1,
  expectedLifecycleVersion: version,
  commandKey: "drain-1",
  ...extra,
});

/** A drain store on a connection that records each insert into
 * `pds_host_drain_items`: the DIDs of the statement, and whether the
 * database stored it. */
function recordingItemInserts(db, nodeFor) {
  const statements = [];
  const drains = nodeFor({
    ...db,
    async insert(table, value, options) {
      if (table !== "pds_host_drain_items")
        return db.insert(table, value, options);
      const statement = {
        dids: [value].flat().map((row) => row.did),
        stored: false,
      };
      statements.push(statement);
      await db.insert(table, value, options);
      statement.stored = true;
    },
  });
  return { drains, statements };
}
/** A drain store on a connection that counts its reads by table. */
function countingReads(db, nodeFor) {
  const reads = {};
  const drains = nodeFor({
    ...db,
    async read(table, options) {
      reads[table] = (reads[table] ?? 0) + 1;
      return db.read(table, options);
    },
  });
  return { drains, reads };
}

/** A drain store on a connection that records how many rows each read of
 * `pds_host_drain_items` returned, and how often its items were counted. */
function observingItemReads(db, nodeFor) {
  const seen = { itemRows: [], counts: 0 };
  const drains = nodeFor({
    ...db,
    async read(table, options) {
      const rows = await db.read(table, options);
      if (table === "pds_host_drain_items") seen.itemRows.push(rows.length);
      return rows;
    },
    async countBy(table, by, where) {
      if (table === "pds_host_drain_items") seen.counts++;
      return db.countBy(table, by, where);
    },
  });
  return { drains, seen };
}

test("starting a drain sets the host draining and creates one pending item per account, touching no other host", async (t) => {
  const { drains, place, host, db } = await fixture(t);
  const mine = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
  ];
  const theirs = [await place("other", "dave"), await place("other", "erin")];
  const otherBefore = await host("other");
  const targetBefore = await host("target");
  const run = await drains.start("source", start());
  assert.equal(run.state, "active");
  assert.equal(run.version, 1);
  assert.equal(run.hostId, "source");
  assert.equal(run.targetHostId, null);
  assert.deepEqual(run.counts, {
    pending: 3,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  const source = await host("source");
  assert.equal(source.lifecycle, "draining");
  assert.equal(source.lifecycleVersion, 2);
  const pending = await drains.listPending(run.id, 10);
  assert.deepEqual(pending.map((item) => item.did).sort(), [...mine].sort());
  assert.ok(pending.every((item) => item.state === "pending"));
  assert.deepEqual(await host("other"), otherBefore);
  assert.deepEqual(await host("target"), targetBefore);
  assert.equal(await drains.read("other"), null);
  const items = await db.read("pds_host_drain_items");
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => !theirs.includes(item.did)));
});

test("an exact retry returns the same run without new items or events; the same key with another target conflicts", async (t) => {
  const { drains, place, host, snapshot } = await fixture(t);
  await place("source", "alice");
  await place("source", "bob");
  const first = await drains.start(
    "source",
    start(1, { targetHostId: "target" }),
  );
  assert.equal(first.targetHostId, "target");
  const before = await snapshot();
  const again = await drains.start(
    "source",
    start(1, { targetHostId: "target" }),
  );
  assert.deepEqual(again, first);
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(
    drains.start("source", start(1, { targetHostId: "other" })),
    /PdsDrainConflict/,
  );
  await assert.rejects(drains.start("source", start(1)), /PdsDrainConflict/);
  for (const changed of [
    start(2, { targetHostId: "target" }),
    start(1, { targetHostId: "target", revision: 2 }),
  ])
    await assert.rejects(drains.start("source", changed), /PdsDrainConflict/);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await host("source")).lifecycleVersion, 2);
});

test("a command key is scoped to its host", async (t) => {
  const { drains, place, host } = await fixture(t);
  await place("source", "alice");
  await place("other", "bob");
  const first = await drains.start("source", start());
  const second = await drains.start("other", start());
  assert.notEqual(second.id, first.id);
  assert.equal(second.hostId, "other");
  assert.equal(first.hostId, "source");
  assert.equal((await drains.read("other")).id, second.id);
  assert.equal((await drains.read("source")).id, first.id);
  assert.equal((await host("other")).lifecycle, "draining");
  assert.deepEqual(await drains.start("other", start()), second);
});

test("a second start with a new key is refused while a run is active", async (t) => {
  const { drains, place, snapshot } = await fixture(t);
  await place("source", "alice");
  await drains.start("source", start());
  const before = await snapshot();
  await assert.rejects(
    drains.start("source", start(2, { commandKey: "drain-2" })),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await snapshot(), before);
});

const postgresOnly = {
  skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
};

// Starts serialize on the authority transaction, so on an already-draining
// host (no lifecycle write to fail first) the loser is refused by the
// single-active-run rule, and the partial unique index backs it up.
test(
  "racing starts on a draining host leave exactly one active run",
  postgresOnly,
  async (t) => {
    const { db, drains, peerDrains, place, seeded } = await fixture(t);
    await place("source", "alice");
    await seeded.lifecycle.transition("source", "drain", 1, 1, "plain-drain");
    const results = await Promise.allSettled([
      drains.start("source", start(2, { commandKey: "race-a" })),
      peerDrains.start("source", start(2, { commandKey: "race-b" })),
    ]);
    const lost = results.filter((r) => r.status === "rejected");
    assert.equal(results.length - lost.length, 1);
    assert.match(lost[0].reason.message, /PdsDrainConflict/);
    const runs = await db.read("pds_host_drains");
    assert.equal(runs.filter((run) => run.state === "active").length, 1);
    assert.equal((await db.read("pds_host_drain_items")).length, 1);
  },
);

test(
  "racing starts on an enabled host leave exactly one active run",
  postgresOnly,
  async (t) => {
    const { db, drains, peerDrains, place } = await fixture(t);
    await place("source", "alice");
    const results = await Promise.allSettled([
      drains.start("source", start(1, { commandKey: "race-a" })),
      peerDrains.start("source", start(1, { commandKey: "race-b" })),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const runs = await db.read("pds_host_drains");
    assert.equal(runs.filter((run) => run.state === "active").length, 1);
    assert.equal((await db.read("pds_host_drain_items")).length, 1);
  },
);

test(
  "concurrent topUp calls report each added item once",
  postgresOnly,
  async (t) => {
    const { db, drains, peerDrains, place, land } = await fixture(t);
    await place("source", "alice");
    const run = await drains.start("source", start());
    await land("source", "frank", 1_000_001);
    const counts = await Promise.all([
      drains.topUp(run.id),
      peerDrains.topUp(run.id),
    ]);
    assert.equal(counts[0] + counts[1], 1);
    assert.equal((await db.read("pds_host_drain_items")).length, 2);
  },
);

test("topUp adds one item for an account that appeared after the start, ignores deleted and other-host accounts, and is repeatable", async (t) => {
  const { drains, place, land, db } = await fixture(t);
  const alice = await place("source", "alice");
  await place("source", "bob");
  const deleted = await place("source", "dora", "deleted");
  const run = await drains.start("source", start());
  assert.equal((await drains.read("source")).counts.pending, 2);
  await drains.recordAdmitted(run.id, alice, "transfer-1");
  const late = await land("source", "frank", 1_000_001);
  await land("other", "gina", 1_000_002);
  assert.equal(await drains.topUp(run.id), 1);
  assert.equal(await drains.topUp(run.id), 0);
  const items = await db.read("pds_host_drain_items");
  assert.equal(items.length, 3);
  assert.ok(
    items.some((item) => item.did === late && item.state === "pending"),
  );
  assert.ok(items.every((item) => item.did !== deleted));
  assert.equal(
    items.find((item) => item.did === alice).state,
    "admitted",
    "topUp leaves existing items alone",
  );
});

test("start, topUp and complete leave out departed accounts while tracking active ones", async (t) => {
  const { drains, place, land, db } = await fixture(t);
  const byOrder = (a, b) => Number(a > b) - Number(a < b);
  const insertDeparted = async (hostId, name, sequence) => {
    const did = didFor(name);
    await db.insert("accounts", {
      did,
      email: `${name}@example.test`,
      handle: `${name}.example.test`,
      pds_id: hostId,
      status: "departed",
      data: "{}",
      sequence,
    });
    return did;
  };
  const alice = await place("source", "alice");
  const departedBefore = await insertDeparted("source", "dora", 1_000_001);
  const run = await drains.start("source", start());
  assert.equal(run.counts.pending, 1);
  assert.deepEqual(
    (await drains.listPending(run.id, 10)).map((item) => item.did),
    [alice],
  );
  const lateActive = await land("source", "frank", 1_000_002);
  const departedAfter = await insertDeparted("source", "gina", 1_000_003);
  assert.equal(await drains.topUp(run.id), 1);
  assert.equal(await drains.topUp(run.id), 0);
  const items = await db.read("pds_host_drain_items");
  assert.deepEqual(
    items.map((item) => item.did).sort(byOrder),
    [alice, lateActive].sort(byOrder),
  );
  assert.ok(
    items.every(
      (item) => item.did !== departedBefore && item.did !== departedAfter,
    ),
  );
  for (const [did, transferId] of [
    [alice, "transfer-1"],
    [lateActive, "transfer-2"],
  ]) {
    await drains.recordAdmitted(run.id, did, transferId);
    await drains.recordOutcome(run.id, did, transferId, {
      state: "complete",
      errorCode: null,
    });
  }
  const done = await drains.complete(run.id, run.version);
  assert.equal(done.state, "complete");
  assert.equal(done.counts.complete, 2);
  const accounts = await db.read("accounts");
  for (const did of [departedBefore, departedAfter])
    assert.equal(accounts.find((row) => row.did === did)?.status, "departed");
});

test("complete is refused while an account landed after the last top-up, and succeeds once it has an item", async (t) => {
  const { drains, place, land } = await fixture(t);
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, alice, "transfer-1");
  await drains.recordOutcome(run.id, alice, "transfer-1", {
    state: "complete",
    errorCode: null,
  });
  const grace = await land("source", "grace", 1_000_001);
  await assert.rejects(drains.complete(run.id, 1), /PdsDrainConflict/);
  assert.equal((await drains.read("source")).state, "active");
  assert.equal(await drains.topUp(run.id), 1);
  await drains.recordAdmitted(run.id, grace, "transfer-2");
  await drains.recordOutcome(run.id, grace, "transfer-2", {
    state: "complete",
    errorCode: null,
  });
  const done = await drains.complete(run.id, 1);
  assert.equal(done.state, "complete");
  assert.equal(done.counts.complete, 2);
});

test("complete is refused exactly while a top-up would add an item: one accounts read finds the accounts without one, in sequence order, whatever else is on the host", async (t) => {
  const { db, drains, nodeFor, place, land } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, alice, "transfer-1");
  await drains.recordOutcome(run.id, alice, "transfer-1", {
    state: "complete",
    errorCode: null,
  });
  const now = await db.databaseTime();
  const row = (name, hostId, status, sequence) => ({
    did: didFor(name),
    email: `${name}@example.test`,
    handle: `${name}.example.test`,
    pds_id: hostId,
    status,
    data: "{}",
    sequence,
  });
  // Rows a drain never tracks: gone, on another host, or held on the
  // current hosting generation by a hold recorded for this host.
  await db.insert("accounts", [
    row("dora", "source", "deleted", 1_000_001),
    row("dina", "source", "departed", 1_000_002),
    row("gina", "other", "active", 1_000_003),
  ]);
  const held = await land("source", "held", 1_000_004);
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: held,
      source: "source",
      now,
      idPrefix: "held",
    }),
  );
  // Rows without an item. They are written in DID order with falling
  // sequences, so only the sequence order gives [late, elsewhere, moved].
  // `moved` carries a hold on a generation it has left.
  const moved = await land("source", "moved", 1_000_008);
  await db.update(
    "accounts",
    { hosting_generation: 2 },
    eq(db.tables.accounts.did, moved),
  );
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: moved,
      source: "source",
      now,
      hostingGeneration: 1,
      idPrefix: "stale",
    }),
  );
  // `elsewhere` is held on its current generation, but the hold names
  // another host as its source. Production never writes such a hold: a
  // hold's source is the account's host at that generation, and moving an
  // account to another host starts a new generation. The row is a fixture
  // that guards the two hold lookups against drifting into each other. The
  // untracked lookup only leaves out holds recorded for the run's host, so
  // this account gets an item; the release of held items matches a hold
  // from any host, so the next top-up cancels it.
  const elsewhere = await land("source", "nora", 1_000_007);
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: elsewhere,
      source: "other",
      now,
      idPrefix: "other-source",
    }),
  );
  const late = await land("source", "zoe", 1_000_006);

  // No item is open; only the three rows without an item refuse completion.
  const counted = countingReads(db, nodeFor);
  await assert.rejects(counted.drains.complete(run.id, 1), /PdsDrainConflict/);
  assert.equal(counted.reads.accounts, 1);
  assert.equal(counted.reads.account_departure_holds, undefined);
  assert.equal(counted.reads.pds_host_drain_items, 1);

  // The top-up adds exactly those three, in sequence order.
  const recorded = recordingItemInserts(db, nodeFor);
  assert.equal(await recorded.drains.topUp(run.id), 3);
  assert.deepEqual(
    recorded.statements.flatMap((statement) => statement.dids),
    [late, elsewhere, moved],
  );
  // Nothing is left to add. This top-up releases the item of `elsewhere`.
  assert.equal(await drains.topUp(run.id), 0);
  const stateOf = async (did) =>
    (await db.read("pds_host_drain_items")).find((item) => item.did === did)
      ?.state;
  assert.equal(await stateOf(elsewhere), "cancelled");

  // Once the other two are finished, completion passes with the untracked
  // kinds of row still on the host.
  for (const [did, transferId] of [
    [late, "transfer-2"],
    [moved, "transfer-3"],
  ]) {
    await drains.recordAdmitted(run.id, did, transferId);
    await drains.recordOutcome(run.id, did, transferId, {
      state: "complete",
      errorCode: null,
    });
  }
  const done = await drains.complete(run.id, 1);
  assert.equal(done.state, "complete");
  assert.equal(done.counts.complete, 3);
  assert.equal(done.counts.cancelled, 1);
  const tracked = (await db.read("pds_host_drain_items")).map(
    (item) => item.did,
  );
  for (const name of ["dora", "dina", "gina", "held"])
    assert.ok(!tracked.includes(didFor(name)), name);
});

test("topUp refuses a run that is not active", async (t) => {
  const { drains } = await fixture(t);
  const run = await drains.start("source", start());
  await drains.complete(run.id, 1);
  await assert.rejects(drains.topUp(run.id), /PdsDrainConflict/);
  await assert.rejects(drains.topUp("missing"), /PdsDrainConflict/);
});

test("a failure while inserting items leaves the host enabled with no event and no run", async (t) => {
  const { db, drains, place, host, snapshot } = await fixture(t);
  await place("source", "alice");
  const before = await snapshot();
  await failureTrigger(
    db,
    "drain_item_failure",
    "pds_host_drain_items",
    "Injected drain item failure",
  );
  await assert.rejects(
    drains.start("source", start()),
    hasFailure("Injected drain item failure"),
  );
  const source = await host("source");
  assert.equal(source.lifecycle, "enabled");
  assert.equal(source.lifecycleVersion, 1);
  assert.deepEqual(await snapshot(), before);
  await removeFailureTrigger(db, "drain_item_failure", "pds_host_drain_items");
  assert.equal((await drains.start("source", start())).counts.pending, 1);
});

test("a start over more than one chunk creates one pending item per account, in sequence order, at most 500 rows a statement", async (t) => {
  const { db, nodeFor, landMany } = await fixture(t);
  const byOrder = (a, b) => Number(a > b) - Number(a < b);
  // Sequences fall while the rows are written and their DIDs rise, so the
  // sequence order is the reverse of both the write order and the DID order.
  const bySequence = await landMany("source", 1_201, {
    prefix: "b",
    firstSequence: 2_000_000,
    descending: true,
  });
  const { drains, statements } = recordingItemInserts(db, nodeFor);
  const run = await drains.start("source", start());
  assert.equal(run.counts.pending, 1_201);
  assert.deepEqual(
    statements.map((statement) => statement.dids.length),
    [500, 500, 201],
  );
  assert.ok(statements.every((statement) => statement.stored));
  assert.deepEqual(
    statements.flatMap((statement) => statement.dids),
    bySequence,
  );
  const items = await db.read("pds_host_drain_items");
  assert.deepEqual(
    items.map((item) => item.did).sort(byOrder),
    [...bySequence].sort(byOrder),
  );
  assert.ok(
    items.every((item) => item.state === "pending" && item.drain_id === run.id),
  );
  assert.equal(await drains.topUp(run.id), 0);
});

test("a failure in the middle of the second chunk rolls the whole start back: no item of the first chunk, no run, and the host still enabled", async (t) => {
  const { db, nodeFor, landMany, host, snapshot } = await fixture(t);
  const bySequence = await landMany("source", 1_001, {
    prefix: "c",
    firstSequence: 2_000_000,
  });
  const before = await snapshot();
  // Row 251 of the second statement.
  await failureTrigger(
    db,
    "drain_item_failure",
    "pds_host_drain_items",
    "Injected drain item failure",
    { column: "did", value: bySequence[750] },
  );
  const { drains, statements } = recordingItemInserts(db, nodeFor);
  await assert.rejects(
    drains.start("source", start()),
    hasFailure("Injected drain item failure"),
  );
  // The first chunk was stored inside the transaction before the failure.
  assert.deepEqual(
    statements.map((statement) => [statement.dids.length, statement.stored]),
    [
      [500, true],
      [500, false],
    ],
  );
  const source = await host("source");
  assert.equal(source.lifecycle, "enabled");
  assert.equal(source.lifecycleVersion, 1);
  assert.deepEqual(await snapshot(), before);
  await removeFailureTrigger(db, "drain_item_failure", "pds_host_drain_items");
  assert.equal((await drains.start("source", start())).counts.pending, 1_001);
});

test("topUp over more than one chunk reports exactly the items it added", async (t) => {
  const { db, drains, place, landMany } = await fixture(t);
  await place("source", "alice");
  const run = await drains.start("source", start());
  await landMany("source", 501, { prefix: "d", firstSequence: 2_000_000 });
  await landMany("other", 2, { prefix: "e", firstSequence: 3_000_000 });
  await db.insert("accounts", {
    did: didFor("dora"),
    email: "dora@example.test",
    handle: "dora.example.test",
    pds_id: "source",
    status: "deleted",
    data: "{}",
    sequence: 3_100_000,
  });
  assert.equal(await drains.topUp(run.id), 501);
  assert.equal(await drains.topUp(run.id), 0);
  const report = await drains.read("source");
  assert.equal(report.counts.pending, 502);
  assert.equal((await db.read("pds_host_drain_items")).length, 502);
});

test("refused starts write nothing", async (t) => {
  const { drains, place, host, snapshot, seeded } = await fixture(t);
  // Retirement requires that no account was ever placed in the registry.
  await seeded.lifecycle.transition("gone", "drain", 1, 1, "gone-drain");
  await seeded.lifecycle.transition("gone", "retire", 1, 2, "gone-retire");
  await place("source", "alice");
  assert.equal((await host("gone")).lifecycle, "retired");
  const before = await snapshot();
  const refusals = [
    ["source", start(0), /PdsLifecycleConflict/],
    ["source", start(2), /PdsLifecycleConflict/],
    ["source", start(1, { revision: 2 }), /PdsLifecycleConflict/],
    ["staged", start(0), /PdsLifecycleConflict/],
    ["gone", start(3), /PdsLifecycleConflict/],
    ["missing", start(0), /PdsLifecycleConflict/],
    ["source", start(1, { targetHostId: "source" }), /PdsDrainConflict/],
    ["source", start(1, { targetHostId: "staged" }), /PdsLifecycleIneligible/],
    ["source", start(1, { targetHostId: "gone" }), /PdsLifecycleIneligible/],
    ["source", start(1, { targetHostId: "missing" }), /PdsLifecycleIneligible/],
    ["source", start(1, { commandKey: "" }), /InvalidPdsDrainRequest/],
    [
      "source",
      start(1, { commandKey: "k".repeat(129) }),
      /InvalidPdsDrainRequest/,
    ],
    ["source", start(1.5), /InvalidPdsDrainRequest/],
    ["source", start(1, { revision: 0 }), /InvalidPdsDrainRequest/],
    ["source", start(1, { targetHostId: "" }), /InvalidPdsDrainRequest/],
  ];
  for (const [hostId, request, code] of refusals) {
    await assert.rejects(drains.start(hostId, request), code, hostId);
    assert.deepEqual(
      await snapshot(),
      before,
      `${hostId} ${request.commandKey}`,
    );
  }
});

test("a start in the bootstrap phase is refused and writes nothing", async (t) => {
  const { drains, place, snapshot } = await fixture(t, { activate: false });
  await place("source", "alice");
  const before = await snapshot();
  await assert.rejects(
    drains.start("source", start()),
    /PdsLifecycleModeConflict/,
  );
  assert.deepEqual(await snapshot(), before);
});

test("a start on a host that is already draining creates the run and leaves the lifecycle version alone", async (t) => {
  const { drains, place, host, seeded, db } = await fixture(t);
  await place("source", "alice");
  await place("source", "bob");
  await seeded.lifecycle.transition("source", "drain", 1, 1, "plain-drain");
  const events = (await db.read("pds_host_lifecycle_events")).length;
  const run = await drains.start("source", start(2));
  assert.equal(run.counts.pending, 2);
  const source = await host("source");
  assert.equal(source.lifecycle, "draining");
  assert.equal(source.lifecycleVersion, 2);
  assert.equal((await db.read("pds_host_lifecycle_events")).length, events);
});

test("item and run transitions refuse a wrong prior state and change nothing", async (t) => {
  const { drains, place, db } = await fixture(t);
  const [alice, bob, carol] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
  ];
  const run = await drains.start("source", start());
  const items = async () =>
    (await db.read("pds_host_drain_items")).sort(
      (a, b) => Number(a.did > b.did) - Number(a.did < b.did),
    );

  await drains.recordAdmitted(run.id, alice, "transfer-a");
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  assert.equal((await drains.read("source")).counts.admitted, 1);
  await assert.rejects(
    drains.recordAdmitted(run.id, alice, "transfer-other"),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.recordAdmitted(run.id, didFor("nobody"), "transfer-x"),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.recordAdmitted(run.id, bob, "transfer-a"),
    /PdsDrainConflict/,
  );
  assert.equal((await drains.read("source")).counts.admitted, 1);
  assert.deepEqual(
    (await drains.listPending(run.id, 10)).map((item) => item.did).sort(),
    [bob, carol].sort(),
  );
  assert.deepEqual(
    (await drains.listPending(run.id, 1)).map((item) => item.did),
    [[bob, carol].sort()[0]],
  );

  // A second item is not admitted while the first is under a progressing
  // move.
  await assert.rejects(
    drains.recordAdmitted(run.id, bob, "transfer-b"),
    /PdsDrainConflict/,
  );
  // The first item's move ends; the second is admitted after it.
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "complete",
    errorCode: null,
  });
  const settled = await items();
  await assert.rejects(
    drains.recordOutcome(run.id, alice, "transfer-a", {
      state: "pending",
      errorCode: null,
    }),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.recordAdmitted(run.id, alice, "transfer-again"),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await items(), settled);
  await drains.recordAdmitted(run.id, bob, "transfer-b");
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "pending",
    errorCode: "TransferRejected",
  });
  let report = await drains.read("source");
  assert.deepEqual(report.errors, [
    { did: bob, errorCode: "TransferRejected" },
  ]);
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "pending",
    errorCode: null,
  });
  assert.deepEqual((await drains.read("source")).errors, []);
  await assert.rejects(
    drains.recordOutcome(run.id, bob, "transfer-b", {
      state: "cancelled",
      errorCode: null,
    }),
    /InvalidPdsDrainRequest/,
  );

  await assert.rejects(drains.complete(run.id, 1), /PdsDrainConflict/);
  assert.equal((await drains.read("source")).state, "active");
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "complete",
    errorCode: null,
  });
  await assert.rejects(drains.complete(run.id, 1), /PdsDrainConflict/);
  await drains.recordAdmitted(run.id, carol, "transfer-c");
  await assert.rejects(drains.complete(run.id, 1), /PdsDrainConflict/);
  await drains.recordOutcome(run.id, carol, "transfer-c", {
    state: "complete",
    errorCode: null,
  });

  await assert.rejects(drains.complete(run.id, 2), /PdsDrainConflict/);
  assert.equal((await drains.read("source")).state, "active");
  const done = await drains.complete(run.id, 1);
  assert.equal(done.state, "complete");
  assert.equal(done.version, 2);
  assert.ok(done.endedAt !== null);
  assert.equal(done.counts.complete, 3);
  assert.deepEqual(await drains.read("source"), { ...done, errors: [] });
  await assert.rejects(drains.complete(run.id, 2), /PdsDrainConflict/);
});

test("an outcome from a superseded transfer changes nothing", async (t) => {
  const { drains, place, db } = await fixture(t);
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  const item = async () =>
    (await db.read("pds_host_drain_items")).find((row) => row.did === alice);

  await assert.rejects(
    drains.recordOutcome(run.id, alice, "transfer-1", {
      state: "complete",
      errorCode: null,
    }),
    /PdsDrainConflict/,
    "an item that was never admitted has no transfer to report",
  );
  await drains.recordAdmitted(run.id, alice, "transfer-1");
  await drains.recordOutcome(run.id, alice, "transfer-1", {
    state: "pending",
    errorCode: "Retry",
  });
  await drains.recordAdmitted(run.id, alice, "transfer-2");
  const held = await item();
  assert.equal(held.state, "admitted");
  assert.equal(held.transfer_id, "transfer-2");

  // The delayed outcome of the first transfer.
  for (const stale of [
    { state: "complete", errorCode: null },
    { state: "pending", errorCode: "Late" },
  ])
    await assert.rejects(
      drains.recordOutcome(run.id, alice, "transfer-1", stale),
      /PdsDrainConflict/,
    );
  assert.deepEqual(await item(), held);
  await assert.rejects(drains.complete(run.id, 1), /PdsDrainConflict/);

  const outcome = { state: "complete", errorCode: null };
  await drains.recordOutcome(run.id, alice, "transfer-2", outcome);
  const settled = await item();
  assert.equal(settled.state, "complete");
  await drains.recordOutcome(run.id, alice, "transfer-2", outcome);
  assert.deepEqual(await item(), settled);
  await assert.rejects(
    drains.recordOutcome(run.id, alice, "transfer-1", outcome),
    /PdsDrainConflict/,
  );
  assert.equal((await drains.complete(run.id, 1)).state, "complete");
});

test("a run admits one progressing move at a time: a second item is refused until the first carries an error code or has ended", async (t) => {
  const { drains, place, db } = await fixture(t);
  const [alice, bob, carol] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
  ];
  const run = await drains.start("source", start());
  const stored = async (did) => {
    const { state, transfer_id, last_error_code } = (
      await db.read("pds_host_drain_items")
    ).find((item) => item.did === did);
    return [state, transfer_id, last_error_code];
  };

  await drains.recordAdmitted(run.id, alice, "transfer-a");
  // Alice's move is in flight and has not failed.
  await assert.rejects(
    drains.recordAdmitted(run.id, bob, "transfer-b"),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(bob), ["pending", null, null]);
  // The item itself is admitted again under its own id.
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  assert.deepEqual(await stored(alice), ["admitted", "transfer-a", null]);

  // Alice's move failed and waits: it no longer holds the run.
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "admitted",
    errorCode: "OperationRecoveryRequired",
  });
  await drains.recordAdmitted(run.id, bob, "transfer-b");
  // Bob's move is the one progressing now.
  await assert.rejects(
    drains.recordAdmitted(run.id, carol, "transfer-c"),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(carol), ["pending", null, null]);
  // Alice's move is not restarted while bob's progresses.
  await assert.rejects(
    drains.recordAdmitted(run.id, alice, "transfer-a"),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(alice), [
    "admitted",
    "transfer-a",
    "OperationRecoveryRequired",
  ]);
  // Bob's move ended.
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "complete",
    errorCode: null,
  });
  // Alice is restarted under her saved id: the code goes, and her move is
  // the one progressing now.
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  assert.deepEqual(await stored(alice), ["admitted", "transfer-a", null]);
  await assert.rejects(
    drains.recordAdmitted(run.id, carol, "transfer-c"),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(carol), ["pending", null, null]);
});

test("an item whose DID is far longer than a command key can be admitted and finished", async (t) => {
  const { drains, db } = await fixture(t);
  // The account write path bounds a DID by its "did:" prefix alone.
  const long = `did:web:${"z".repeat(400)}.example`;
  await db.insert("accounts", {
    did: long,
    email: "long@example.test",
    handle: "long.example.test",
    pds_id: "source",
    status: "active",
    data: "{}",
    sequence: 1_000_001,
  });
  const run = await drains.start("source", start());
  assert.deepEqual(
    (await drains.listPending(run.id, 5)).map((item) => item.did),
    [long],
  );
  await drains.recordAdmitted(run.id, long, "transfer-long");
  await drains.recordOutcome(run.id, long, "transfer-long", {
    state: "complete",
    errorCode: null,
  });
  assert.equal((await drains.complete(run.id, 1)).counts.complete, 1);
  await assert.rejects(
    drains.recordAdmitted(run.id, "not-a-did", "transfer-x"),
    /InvalidPdsDrainRequest/,
  );
});

test("read reports the latest run with the 50 lowest errored DIDs in DID order", async (t) => {
  const { drains, place, db } = await fixture(t);
  await place("source", "alice");
  const run = await drains.start("source", start());
  const now = await db.databaseTime();
  // Inserted in a shuffled order that is neither ascending nor descending, so
  // the storage order cannot stand in for the DID order the port promises.
  for (let step = 0; step < 55; step++) {
    const index = (step * 17) % 55;
    await db.insert("pds_host_drain_items", {
      drain_id: run.id,
      did: `did:plc:err${String(index).padStart(3, "0")}`,
      state: "pending",
      last_error_code: "Boom",
      created_at: now,
      updated_at: now,
    });
  }
  const report = await drains.read("source");
  assert.equal(report.counts.pending, 56);
  assert.deepEqual(
    report.errors,
    Array.from({ length: 50 }, (_, index) => ({
      did: `did:plc:err${String(index).padStart(3, "0")}`,
      errorCode: "Boom",
    })),
  );
  assert.equal(await drains.read("target"), null);
});

test("a run's counts are the exact number of its items in each state, zero for a state without items, and never another run's items", async (t) => {
  const { db, drains, place } = await fixture(t);
  await place("source", "alice");
  await place("other", "bob");
  const run = await drains.start("source", start());
  const otherRun = await drains.start("other", start());
  const now = await db.databaseTime();
  const many = (drainId, state, count) =>
    Array.from({ length: count }, (_, index) => ({
      drain_id: drainId,
      did: `did:plc:${state}${String(index).padStart(3, "0")}`,
      state,
      created_at: now,
      updated_at: now,
    }));
  await db.insert("pds_host_drain_items", [
    ...many(run.id, "pending", 6),
    ...many(run.id, "admitted", 2),
    ...many(run.id, "complete", 5),
    ...many(run.id, "cancelled", 3),
    ...many(run.id, "abandoned", 1),
    ...many(otherRun.id, "complete", 4),
  ]);
  const mine = {
    pending: 7,
    admitted: 2,
    complete: 5,
    cancelled: 3,
    abandoned: 1,
  };
  assert.deepEqual((await drains.read("source")).counts, mine);
  assert.deepEqual((await drains.read("other")).counts, {
    pending: 1,
    admitted: 0,
    complete: 4,
    cancelled: 0,
    abandoned: 0,
  });
  // A replayed start answers the run as it is now.
  assert.deepEqual((await drains.start("source", start())).counts, mine);
  // A cancel counts after its own writes: the 7 pending items and the 2
  // admitted ones without a move end cancelled.
  const cancelled = await drains.cancel("source", run.id, 1);
  assert.deepEqual(cancelled.counts, {
    pending: 0,
    admitted: 0,
    complete: 5,
    cancelled: 12,
    abandoned: 1,
  });
  assert.equal(cancelled.finishing, 0);
  assert.equal((await drains.read("other")).counts.complete, 4);
});

test("a drain's status counts its items in the database and reads only the reported errors, however many items the run has", async (t) => {
  const { db, nodeFor, place } = await fixture(t);
  await place("source", "alice");
  const { drains, seen } = observingItemReads(db, nodeFor);
  const run = await drains.start("source", start());
  // The start answers with counts without reading an item back.
  assert.deepEqual(seen, { itemRows: [], counts: 1 });
  const now = await db.databaseTime();
  // 120 more items in an order that is neither ascending nor descending;
  // the 55 with an odd index below 110 carry an error code.
  await db.insert(
    "pds_host_drain_items",
    Array.from({ length: 120 }, (_, step) => {
      const index = (step * 17) % 120;
      return {
        drain_id: run.id,
        did: `did:plc:item${String(index).padStart(3, "0")}`,
        state: "pending",
        last_error_code: index % 2 === 1 && index < 110 ? "Boom" : null,
        created_at: now,
        updated_at: now,
      };
    }),
  );
  seen.itemRows.length = 0;
  seen.counts = 0;
  const report = await drains.read("source");
  assert.equal(report.counts.pending, 121);
  assert.deepEqual(
    report.errors,
    Array.from({ length: 50 }, (_, index) => ({
      did: `did:plc:item${String(2 * index + 1).padStart(3, "0")}`,
      errorCode: "Boom",
    })),
  );
  // One read of 50 error rows and one count; never the 121 items.
  assert.deepEqual(seen, { itemRows: [50], counts: 1 });
});

test("listOpen lists pending and admitted items, least recently updated first, and leaves out finished items", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { and, eq } = await import("drizzle-orm");
  const items = db.tables.pds_host_drain_items;
  const [alice, bob, carol, dora] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
    await place("source", "dora"),
  ];
  const run = await drains.start("source", start());
  const open = async (limit = 10) => drains.listOpen(run.id, limit);
  // Created together, the items list by DID.
  assert.deepEqual(
    (await open()).map((item) => item.did),
    [alice, bob, carol, dora],
  );
  // Past stamps decide the order until the store's own writes refresh them.
  const { created_at } = (await db.read("pds_host_drain_items")).find(
    (item) => item.did === bob,
  );
  for (const [name, offset] of [
    ["dora", -40],
    ["alice", -30],
    ["carol", -20],
    ["bob", -10],
  ])
    await db.update(
      "pds_host_drain_items",
      { updated_at: created_at + offset },
      and(eq(items.drain_id, run.id), eq(items.did, didFor(name))),
    );
  const listed = async () => (await open()).map((item) => item.did);
  assert.deepEqual(await listed(), [dora, alice, carol, bob]);
  // A store write puts its item last, after every stamped one. A finished item
  // leaves. Writes are made in DID order, so a tie of the clock's resolution
  // cannot change the order.
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "pending",
    errorCode: "TransferRejected",
  });
  assert.deepEqual(await listed(), [dora, carol, bob, alice]);
  // Dora leaves before carol is written: a second item is not admitted while
  // one is under a progressing move.
  await drains.recordAdmitted(run.id, dora, "transfer-d");
  assert.deepEqual(await listed(), [carol, bob, alice, dora]);
  await drains.recordOutcome(run.id, dora, "transfer-d", {
    state: "complete",
    errorCode: null,
  });
  assert.deepEqual(await listed(), [carol, bob, alice]);
  await drains.recordAdmitted(run.id, carol, "transfer-c");
  assert.deepEqual(await listed(), [bob, alice, carol]);
  assert.deepEqual(
    (await open()).map(({ updatedAt, ...item }) => ({
      ...item,
      written: updatedAt > created_at - 10,
    })),
    [
      {
        did: bob,
        state: "pending",
        transferId: null,
        lastErrorCode: null,
        written: false,
      },
      {
        did: alice,
        state: "pending",
        transferId: "transfer-a",
        lastErrorCode: "TransferRejected",
        written: true,
      },
      {
        did: carol,
        state: "admitted",
        transferId: "transfer-c",
        lastErrorCode: null,
        written: true,
      },
    ],
  );
  assert.deepEqual(
    (await open(2)).map((item) => item.did),
    [bob, alice],
  );
  assert.deepEqual(await drains.listOpen("missing", 10), []);
  await assert.rejects(drains.listOpen(run.id, 0), /InvalidPdsDrainRequest/);
});

test("readable asks for an associated, trusted host that is not retired and has a fresh, both-pass healthy observation on its serving revision, whatever its lifecycle", async (t) => {
  const { db, seeded } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const { health, lifecycle, registry } = seeded;
  const sample = async (hostId, publicOk, internalOk = publicOk) =>
    health.complete(
      await health.claim(
        hostId,
        1,
        30_000,
        0,
        seeded.policyFor(await registry.readHostRevision(hostId, 1)),
      ),
      { publicOk, internalOk },
    );
  const healthy = async (hostId) => {
    await sample(hostId, true);
    await sample(hostId, true);
  };
  const observe = (hostId, values) =>
    db.update(
      "pds_host_health",
      values,
      eq(db.tables.pds_host_health.host_id, hostId),
    );

  assert.equal(await lifecycle.readable("missing"), false);
  assert.equal(await lifecycle.readable("staged"), false, "not associated");
  assert.equal(await lifecycle.readable("source"), true, "enabled");
  await lifecycle.transition("source", "drain", 1, 1, "readable-drain");
  assert.equal((await registry.readHost("source")).lifecycle, "draining");
  assert.equal(await lifecycle.readable("source"), true, "draining");

  await observe("source", { observed_at: (await db.databaseTime()) - 45_000 });
  assert.equal(await lifecycle.readable("source"), false, "stale");

  await sample("source", true);
  await sample("source", true);
  assert.equal(await lifecycle.readable("source"), true);
  await sample("source", true, false);
  assert.equal((await health.status("source")).state, "healthy");
  assert.equal(await lifecycle.readable("source"), false, "split");

  await healthy("source");
  assert.equal(await lifecycle.readable("source"), true);
  for (let failure = 0; failure < 3; failure++) await sample("source", false);
  assert.equal((await health.status("source")).state, "unhealthy");
  assert.equal(await lifecycle.readable("source"), false, "unhealthy");

  await healthy("source");
  assert.equal(await lifecycle.readable("source"), true);
  await observe("source", { revision: 2 });
  assert.equal(
    await lifecycle.readable("source"),
    false,
    "observed on another revision",
  );

  await db.update(
    "pds_host_verifier_policies",
    { generation: 2, fingerprint: "changed" },
    eq(db.tables.pds_host_verifier_policies.host_id, "target"),
  );
  assert.equal(await lifecycle.readable("target"), false, "policy changed");

  await healthy("gone");
  await lifecycle.transition("gone", "drain", 1, 1, "readable-gone-drain");
  await lifecycle.transition("gone", "retire", 1, 2, "readable-gone-retire");
  const retired = await health.status("gone");
  assert.ok(
    retired.fresh && retired.state === "healthy",
    "still observed healthy",
  );
  assert.equal(await lifecycle.readable("gone"), false, "retired");
});

test("releaseDeparted closes an item whose account is no longer live on the host, leaves a live account's item alone, and is fenced by the transfer id", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const accounts = db.tables.accounts;
  const [alice, bob, carol] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
  ];
  const run = await drains.start("source", start());
  const items = () => db.read("pds_host_drain_items");
  const stored = async (did) => {
    const { state, transfer_id, last_error_code } = (await items()).find(
      (item) => item.did === did,
    );
    return [state, transfer_id, last_error_code];
  };
  // An item that was never admitted has no transfer to release under.
  await assert.rejects(
    drains.releaseDeparted(run.id, alice, "transfer-a"),
    /PdsDrainConflict/,
  );
  for (const [did, transferId] of [
    [alice, "transfer-a"],
    [bob, "transfer-b"],
    [carol, "transfer-c"],
  ]) {
    // Each is given its code before the next is admitted: an item under a
    // progressing move holds the run.
    await drains.recordAdmitted(run.id, did, transferId);
    await drains.recordOutcome(run.id, did, transferId, {
      state: "admitted",
      errorCode: "TransferRejected",
    });
  }
  // A live account, whatever its status: nothing changes.
  const before = await items();
  assert.equal(
    await drains.releaseDeparted(run.id, alice, "transfer-a"),
    false,
  );
  await db.update(
    "accounts",
    { status: "deactivated" },
    eq(accounts.did, alice),
  );
  assert.equal(
    await drains.releaseDeparted(run.id, alice, "transfer-a"),
    false,
  );
  assert.deepEqual(await items(), before);
  // A superseded transfer may not release, also while the account is live.
  await assert.rejects(
    drains.releaseDeparted(run.id, alice, "transfer-old"),
    /PdsDrainConflict/,
  );

  // Deleted, and placed on another host. The error code goes with the item.
  await db.update("accounts", { status: "deleted" }, eq(accounts.did, alice));
  await db.update("accounts", { pds_id: "other" }, eq(accounts.did, bob));
  assert.equal(await drains.releaseDeparted(run.id, alice, "transfer-a"), true);
  assert.deepEqual(await stored(alice), ["cancelled", "transfer-a", null]);
  assert.equal(await drains.releaseDeparted(run.id, bob, "transfer-b"), true);
  assert.deepEqual(await stored(bob), ["cancelled", "transfer-b", null]);

  // A superseded transfer is refused. Releasing again changes nothing.
  const closed = await items();
  await assert.rejects(
    drains.releaseDeparted(run.id, alice, "transfer-old"),
    /PdsDrainConflict/,
  );
  assert.equal(await drains.releaseDeparted(run.id, alice, "transfer-a"), true);
  assert.equal(await drains.releaseDeparted(run.id, bob, "transfer-b"), true);
  assert.deepEqual(await items(), closed);

  // Released items no longer hold the run open.
  await assert.rejects(
    drains.complete(run.id, 1),
    /PdsDrainConflict/,
    "carol is still open",
  );
  await drains.recordOutcome(run.id, carol, "transfer-c", {
    state: "complete",
    errorCode: null,
  });
  const done = await drains.complete(run.id, 1);
  assert.deepEqual(done.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 2,
    abandoned: 0,
  });
  // The run is no longer active, and the request is checked like the others.
  await assert.rejects(
    drains.releaseDeparted(run.id, alice, "transfer-a"),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.releaseDeparted(run.id, "not-a-did", "transfer-a"),
    /InvalidPdsDrainRequest/,
  );
  await assert.rejects(
    drains.releaseDeparted(run.id, alice, ""),
    /InvalidPdsDrainRequest/,
  );
});

test("releaseDeparted changes nothing and returns false while the move journal holds a row for the transfer id, even with no live account left on the host", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const journal = db.tables.key_value_state;
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  // The account has left the host, as it has once its move completed.
  await db.update(
    "accounts",
    { pds_id: "other" },
    eq(db.tables.accounts.did, alice),
  );
  // The move's journal row under the item's id. Only the row is read; its
  // content is nothing a journal holds.
  await db.insert("key_value_state", {
    namespace: "migration:history",
    key: "transfer-a",
    value: "opaque: the drain store does not read the journal",
  });
  const before = await db.read("pds_host_drain_items");
  assert.equal(
    await drains.releaseDeparted(run.id, alice, "transfer-a"),
    false,
  );
  assert.deepEqual(await db.read("pds_host_drain_items"), before);

  // A row under another transfer id holds nothing.
  await db.remove("key_value_state", eq(journal.key, "transfer-a"));
  await db.insert("key_value_state", {
    namespace: "migration:history",
    key: "transfer-other",
    value: "opaque",
  });
  assert.equal(await drains.releaseDeparted(run.id, alice, "transfer-a"), true);
  assert.equal(
    (await db.read("pds_host_drain_items")).find((item) => item.did === alice)
      .state,
    "cancelled",
  );
});

test("releaseDeparted closes an item whose account row on the host is departed, leaves the account row unchanged, and refuses while a move exists", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const accounts = db.tables.accounts;
  const alice = await place("source", "alice");
  const bob = await place("source", "bob");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "admitted",
    errorCode: "DrainAccountIneligible",
  });
  await drains.recordAdmitted(run.id, bob, "transfer-b");
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "admitted",
    errorCode: "DrainAccountIneligible",
  });
  await db.update("accounts", { status: "departed" }, eq(accounts.did, alice));
  await db.update("accounts", { status: "departed" }, eq(accounts.did, bob));
  await db.insert("key_value_state", {
    namespace: "migration:history",
    key: "transfer-b",
    value: "opaque: the drain store does not read the journal",
  });
  const aliceRowBefore = (
    await db.read("accounts", { where: eq(accounts.did, alice) })
  )[0];
  assert.equal(await drains.releaseDeparted(run.id, alice, "transfer-a"), true);
  assert.equal(await drains.releaseDeparted(run.id, bob, "transfer-b"), false);
  const items = await db.read("pds_host_drain_items");
  const itemA = items.find((item) => item.did === alice);
  const itemB = items.find((item) => item.did === bob);
  assert.deepEqual(
    [itemA.state, itemA.transfer_id, itemA.last_error_code],
    ["cancelled", "transfer-a", null],
  );
  assert.deepEqual(
    [itemB.state, itemB.transfer_id, itemB.last_error_code],
    ["admitted", "transfer-b", "DrainAccountIneligible"],
  );
  assert.equal(await drains.releaseDeparted(run.id, alice, "transfer-a"), true);
  assert.deepEqual(
    (await db.read("accounts", { where: eq(accounts.did, alice) }))[0],
    aliceRowBefore,
  );
  // Once bob's move is gone too and bob's item is released, completing the run
  // succeeds even though both departed rows remain on the source host.
  const journal = db.tables.key_value_state;
  await db.remove("key_value_state", eq(journal.key, "transfer-b"));
  assert.equal(await drains.releaseDeparted(run.id, bob, "transfer-b"), true);
  const completed = await drains.complete(run.id, run.version);
  assert.equal(completed.state, "complete");
  assert.deepEqual(completed.counts, {
    pending: 0,
    admitted: 0,
    complete: 0,
    cancelled: 2,
    abandoned: 0,
  });
});

// Cancelling a run.
/** Item counts of a run: pending, admitted, complete and cancelled, in that
 * order. Nothing is `abandoned` unless the test says so. */
const tally = (pending, admitted, complete, cancelled) => ({
  pending,
  admitted,
  complete,
  cancelled,
  abandoned: 0,
});
/** Every row a move out of the host could have left, and the accounts
 * themselves: what a cancel must leave as it was. */
const untouched = async (db) => ({
  accounts: await db.read("accounts"),
  journal: await db.read("key_value_state"),
  reservations: await db.read("pds_placement_reservations"),
  transfers: await db.read("active_did_transfers"),
  attempts: await db.read("external_operation_attempts"),
});
/** The move journal's row for a transfer id: what makes a move exist under
 * that id. Its content is nothing the drain store reads. */
const startedMove = (db, transferId) =>
  db.insert("key_value_state", {
    namespace: "migration:history",
    key: transferId,
    value: "opaque: the drain store does not read the journal",
  });
/** State, transfer id and error code of one stored item. */
const itemState = (db) => async (did) => {
  const { state, transfer_id, last_error_code } = (
    await db.read("pds_host_drain_items")
  ).find((item) => item.did === did);
  return [state, transfer_id, last_error_code];
};

test("cancelling a run cancels every pending item, ends the run one version on, and leaves the host draining without a move, a reservation or an attempt", async (t) => {
  const { db, drains, place, host } = await fixture(t);
  for (const name of ["alice", "bob", "carol"]) await place("source", name);
  const run = await drains.start("source", start());
  assert.equal(run.finishing, 0);
  const before = await untouched(db);
  const cancelled = await drains.cancel("source", run.id, run.version);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.version, run.version + 1);
  assert.ok(cancelled.endedAt !== null);
  assert.equal(cancelled.finishing, 0);
  assert.deepEqual(cancelled.counts, tally(0, 0, 0, 3));
  assert.deepEqual(await drains.read("source"), { ...cancelled, errors: [] });
  assert.deepEqual(await drains.listOpen(run.id, 10), []);
  assert.ok(
    (await db.read("pds_host_drain_items")).every(
      (item) =>
        item.state === "cancelled" &&
        item.last_error_code === null &&
        item.transfer_id === null,
    ),
  );
  // The run's end leaves the lifecycle to the operator.
  const source = await host("source");
  assert.equal(source.lifecycle, "draining");
  assert.equal(source.lifecycleVersion, 2);
  assert.deepEqual(await untouched(db), before);
});

test("cancelling ends only the items whose move has not started: an admitted item with a journal row stays admitted, keeps its code and counts as finishing", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const [alice, bob, carol, dora, erin] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
    await place("source", "dora"),
    await place("source", "erin"),
  ];
  const run = await drains.start("source", start());
  const admit = async (did, transferId) => {
    await drains.recordAdmitted(run.id, did, transferId);
    await startedMove(db, transferId);
  };
  // A move that started and is unfinished: the item shows its error.
  await admit(alice, "transfer-alice");
  await drains.recordOutcome(run.id, alice, "transfer-alice", {
    state: "admitted",
    errorCode: "OperationRecoveryRequired",
  });
  // A move that completed: the account is on the destination.
  await admit(bob, "transfer-bob");
  await drains.recordOutcome(run.id, bob, "transfer-bob", {
    state: "complete",
    errorCode: null,
  });
  await db.update(
    "accounts",
    { pds_id: "target" },
    eq(db.tables.accounts.did, bob),
  );
  // A move refused at admission: the item waits again under its spent id.
  await drains.recordAdmitted(run.id, carol, "transfer-carol");
  await drains.recordOutcome(run.id, carol, "transfer-carol", {
    state: "pending",
    errorCode: "PdsLifecycleIneligible",
  });
  // An item whose move left nothing, blocked with a code.
  await drains.recordAdmitted(run.id, dora, "transfer-dora");
  await drains.recordOutcome(run.id, dora, "transfer-dora", {
    state: "admitted",
    errorCode: "DrainAccountIneligible",
  });
  const accounts = await db.read("accounts");
  const cancelled = await drains.cancel("source", run.id, run.version);
  assert.deepEqual(cancelled.counts, tally(0, 1, 1, 3));
  assert.equal(cancelled.finishing, 1);
  assert.deepEqual(await drains.read("source"), {
    ...cancelled,
    errors: [{ did: alice, errorCode: "OperationRecoveryRequired" }],
  });
  const stored = itemState(db);
  assert.deepEqual(await stored(alice), [
    "admitted",
    "transfer-alice",
    "OperationRecoveryRequired",
  ]);
  assert.deepEqual(await stored(bob), ["complete", "transfer-bob", null]);
  // The error codes of cancelled items go with them.
  assert.deepEqual(await stored(carol), ["cancelled", "transfer-carol", null]);
  assert.deepEqual(await stored(dora), ["cancelled", "transfer-dora", null]);
  assert.deepEqual(await stored(erin), ["cancelled", null, null]);
  assert.deepEqual(await db.read("accounts"), accounts);
});

test("the same cancel answers the same run; another version, a run that is over, another host's run and a missing run are refused and change nothing", async (t) => {
  const { drains, place, snapshot } = await fixture(t);
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  const cancelled = await drains.cancel("source", run.id, run.version);
  const before = await snapshot();
  assert.deepEqual(
    await drains.cancel("source", run.id, run.version),
    cancelled,
  );
  // A cancelled run is final: it is not cancelled again, completed or added to.
  for (const version of [run.version + 1, run.version + 2])
    await assert.rejects(
      drains.cancel("source", run.id, version),
      /PdsDrainConflict/,
    );
  await assert.rejects(
    drains.complete(run.id, run.version + 1),
    /PdsDrainConflict/,
  );
  await assert.rejects(drains.topUp(run.id), /PdsDrainConflict/);
  // The run named must be the path's host's: another host asked for this
  // run, a host with no run, and a run that does not exist.
  for (const [hostId, drainId] of [
    ["target", run.id],
    ["missing", run.id],
    ["source", "missing"],
  ])
    await assert.rejects(
      drains.cancel(hostId, drainId, run.version),
      /PdsDrainConflict/,
      `${hostId} ${drainId}`,
    );
  for (const version of [0, 1.5, "1", null, undefined])
    await assert.rejects(
      drains.cancel("source", run.id, version),
      /InvalidPdsDrainRequest/,
    );
  for (const drainId of ["", 7, null, undefined, "d".repeat(129)])
    await assert.rejects(
      drains.cancel("source", drainId, run.version),
      /InvalidPdsDrainRequest/,
    );
  assert.deepEqual(await snapshot(), before);
  // A run that completed is not cancelled either, under any version.
  const second = await drains.start(
    "source",
    start(2, { commandKey: "drain-2" }),
  );
  await drains.recordAdmitted(second.id, alice, "transfer-2");
  await drains.recordOutcome(second.id, alice, "transfer-2", {
    state: "complete",
    errorCode: null,
  });
  assert.equal((await drains.complete(second.id, 1)).state, "complete");
  const finished = await snapshot();
  for (const version of [1, 2, 3])
    await assert.rejects(
      drains.cancel("source", second.id, version),
      /PdsDrainConflict/,
    );
  assert.deepEqual(await snapshot(), finished);
});

test("cancelling one host's run changes no row of another host's run, items or lifecycle", async (t) => {
  const { db, drains, place, host } = await fixture(t);
  const bob = await place("other", "bob");
  const run = await drains.start("source", start());
  const theirs = await drains.start("other", start());
  await drains.recordAdmitted(theirs.id, bob, "transfer-bob");
  const theirItems = (await db.read("pds_host_drain_items")).filter(
    (item) => item.drain_id === theirs.id,
  );
  assert.equal(theirItems.length, 1);
  const otherRun = await drains.read("other");
  const otherBefore = await host("other");
  const targetBefore = await host("target");
  const sourceBefore = await host("source");
  await drains.cancel("source", run.id, run.version);
  assert.deepEqual(await host("other"), otherBefore);
  assert.deepEqual(await host("target"), targetBefore);
  assert.deepEqual(await host("source"), sourceBefore);
  assert.deepEqual(await drains.read("other"), otherRun);
  assert.equal(otherRun.state, "active", "the other run is still active");
  assert.deepEqual(
    (await db.read("pds_host_drain_items")).filter(
      (item) => item.drain_id === theirs.id,
    ),
    theirItems,
  );
  // The other run is still active, and is cancelled on its own.
  const otherCancel = await drains.cancel("other", theirs.id, theirs.version);
  assert.equal(otherCancel.id, theirs.id);
  assert.equal(otherCancel.state, "cancelled");
});

test("assertAdmitted passes only for an item that an active run holds admitted under that id", async (t) => {
  const { db, drains, place } = await fixture(t);
  const [alice, bob] = [
    await place("source", "alice"),
    await place("source", "bob"),
  ];
  const run = await drains.start("source", start());
  // A pending item has no move to admit.
  await assert.rejects(
    drains.assertAdmitted(run.id, alice, "transfer-a"),
    /PdsDrainConflict/,
  );
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  await drains.assertAdmitted(run.id, alice, "transfer-a");
  // Another id, another item's id, and a run that does not exist.
  for (const [drainId, did, transferId] of [
    [run.id, alice, "transfer-other"],
    [run.id, bob, "transfer-a"],
    ["missing", alice, "transfer-a"],
  ])
    await assert.rejects(
      drains.assertAdmitted(drainId, did, transferId),
      /PdsDrainConflict/,
    );
  // Alice's item is given a code, as a failed move leaves it. A coded item
  // does not hold the run, so bob's item can be admitted.
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "admitted",
    errorCode: "OperationRecoveryRequired",
  });
  // bob's move has started, so the cancel leaves the item admitted. alice's
  // did not, so hers is cancelled.
  await drains.recordAdmitted(run.id, bob, "transfer-b");
  await startedMove(db, "transfer-b");
  assert.equal(
    (await drains.cancel("source", run.id, run.version)).finishing,
    1,
  );
  await assert.rejects(
    drains.assertAdmitted(run.id, alice, "transfer-a"),
    /PdsDrainConflict/,
    "a cancelled item",
  );
  await assert.rejects(
    drains.assertAdmitted(run.id, bob, "transfer-b"),
    /PdsDrainConflict/,
    "a cancelled run",
  );
  for (const [did, transferId] of [
    ["not-a-did", "transfer-a"],
    [alice, ""],
    [alice, 7],
  ])
    await assert.rejects(
      drains.assertAdmitted(run.id, did, transferId),
      /InvalidPdsDrainRequest/,
    );
});

test("on a cancelled run an outcome is stored as given unless it is pending, which ends the item cancelled; the transfer fence holds and the run is never reopened", async (t) => {
  const { db, drains, place } = await fixture(t);
  const [alice, bob, carol, dora, erin] = [
    await place("source", "alice"),
    await place("source", "bob"),
    await place("source", "carol"),
    await place("source", "dora"),
    await place("source", "erin"),
  ];
  const run = await drains.start("source", start());
  for (const [did, transferId] of [
    [alice, "transfer-a"],
    [bob, "transfer-b"],
    [carol, "transfer-c"],
    [dora, "transfer-d"],
    [erin, "transfer-e"],
  ]) {
    // Each is given its code before the next is admitted: an item under a
    // progressing move holds the run.
    await drains.recordAdmitted(run.id, did, transferId);
    await drains.recordOutcome(run.id, did, transferId, {
      state: "admitted",
      errorCode: "OperationRecoveryRequired",
    });
  }
  // Three moves have started; two items' moves have not.
  for (const transferId of ["transfer-a", "transfer-b", "transfer-c"])
    await startedMove(db, transferId);
  assert.equal(
    (await drains.cancel("source", run.id, run.version)).finishing,
    3,
  );
  const stored = itemState(db);
  // complete and admitted are stored as given.
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "complete",
    errorCode: null,
  });
  assert.deepEqual(await stored(alice), ["complete", "transfer-a", null]);
  await drains.recordOutcome(run.id, bob, "transfer-b", {
    state: "admitted",
    errorCode: "IdentityChanged",
  });
  assert.deepEqual(await stored(bob), [
    "admitted",
    "transfer-b",
    "IdentityChanged",
  ]);
  // pending ends the item cancelled, with the move's code.
  await drains.recordOutcome(run.id, carol, "transfer-c", {
    state: "pending",
    errorCode: "PdsLifecycleIneligible",
  });
  assert.deepEqual(await stored(carol), [
    "cancelled",
    "transfer-c",
    "PdsLifecycleIneligible",
  ]);
  assert.equal((await drains.read("source")).finishing, 1);
  // The fence: an item the cancel closed is not reopened, under its own id
  // or a superseded one.
  for (const [did, transferId, outcome] of [
    [dora, "transfer-d", { state: "admitted", errorCode: null }],
    [dora, "transfer-d", { state: "complete", errorCode: null }],
    [erin, "transfer-old", { state: "complete", errorCode: null }],
    [alice, "transfer-old", { state: "complete", errorCode: null }],
  ])
    await assert.rejects(
      drains.recordOutcome(run.id, did, transferId, outcome),
      /PdsDrainConflict/,
    );
  assert.deepEqual(await stored(dora), ["cancelled", "transfer-d", null]);
  assert.deepEqual(await stored(erin), ["cancelled", "transfer-e", null]);
  const after = await drains.read("source");
  assert.equal(after.state, "cancelled");
  assert.equal(after.version, run.version + 1);
  assert.deepEqual(after.counts, tally(0, 1, 1, 3));
});

test("an abandoned outcome is stored on a cancelled run under the id that holds the item, and is refused on an active run or under another id", async (t) => {
  const { db, drains, place } = await fixture(t);
  const [alice, bob] = [
    await place("source", "alice"),
    await place("source", "bob"),
  ];
  const carol = await place("other", "carol");
  const stored = itemState(db);
  const abandoned = { state: "abandoned", errorCode: null };
  // An active run never has an abandoned item.
  const active = await drains.start(
    "other",
    start(1, { commandKey: "drain-other" }),
  );
  await drains.recordAdmitted(active.id, carol, "transfer-carol");
  await assert.rejects(
    drains.recordOutcome(active.id, carol, "transfer-carol", abandoned),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(carol), ["admitted", "transfer-carol", null]);

  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, alice, "transfer-a");
  // Alice's item is given its code before the next is admitted: an item
  // under a progressing move holds the run.
  await drains.recordOutcome(run.id, alice, "transfer-a", {
    state: "admitted",
    errorCode: "OperationRecoveryRequired",
  });
  await drains.recordAdmitted(run.id, bob, "transfer-b");
  // Both moves have started, so the cancel leaves their items to finish.
  await startedMove(db, "transfer-a");
  await startedMove(db, "transfer-b");
  assert.equal(
    (await drains.cancel("source", run.id, run.version)).finishing,
    2,
  );
  await drains.recordOutcome(run.id, alice, "transfer-a", abandoned);
  assert.deepEqual(await stored(alice), ["abandoned", "transfer-a", null]);
  // The same outcome again is a no-op. Under another id it is refused, and
  // so is any later outcome for the item it ended.
  await drains.recordOutcome(run.id, alice, "transfer-a", abandoned);
  await assert.rejects(
    drains.recordOutcome(run.id, bob, "transfer-old", abandoned),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.recordOutcome(run.id, alice, "transfer-a", {
      state: "complete",
      errorCode: null,
    }),
    /PdsDrainConflict/,
  );
  assert.deepEqual(await stored(bob), ["admitted", "transfer-b", null]);
  const after = await drains.read("source");
  assert.equal(after.state, "cancelled");
  assert.equal(after.finishing, 1);
  assert.deepEqual(after.counts, { ...tally(0, 1, 0, 0), abandoned: 1 });
  assert.deepEqual(after.errors, []);
});

test("after a cancel a start with a new command key makes a new run with its own items, and leaves the cancelled run and the lifecycle as they were", async (t) => {
  const { db, drains, place, host } = await fixture(t);
  await place("source", "alice");
  const first = await drains.start("source", start());
  await drains.cancel("source", first.id, first.version);
  const cancelledItems = await db.read("pds_host_drain_items");
  const draining = await host("source");
  // The host is still draining, so the start names the version the first
  // start left it at.
  const second = await drains.start(
    "source",
    start(draining.lifecycleVersion, { commandKey: "drain-2" }),
  );
  assert.notEqual(second.id, first.id);
  assert.equal(second.state, "active");
  assert.equal(second.version, 1);
  assert.equal(second.finishing, 0);
  assert.deepEqual(second.counts, tally(1, 0, 0, 0));
  assert.deepEqual(await drains.read("source"), { ...second, errors: [] });
  assert.deepEqual(
    (await db.read("pds_host_drain_items")).filter(
      (item) => item.drain_id !== second.id,
    ),
    cancelledItems,
  );
  assert.equal(
    (await db.read("pds_host_drains")).find((item) => item.id === first.id)
      .state,
    "cancelled",
  );
  assert.deepEqual(await host("source"), draining);
});

test("cancelling a new run leaves an earlier run's item for the same account as it was", async (t) => {
  const { db, drains, place } = await fixture(t);
  const alice = await place("source", "alice");
  // The first run's move for the account started, and is still finishing.
  const first = await drains.start("source", start());
  await drains.recordAdmitted(first.id, alice, "transfer-1");
  await startedMove(db, "transfer-1");
  await drains.cancel("source", first.id, first.version);
  // A new run makes its own item for the account. Its move has not started.
  const second = await drains.start(
    "source",
    start(2, { commandKey: "drain-2" }),
  );
  await drains.recordAdmitted(second.id, alice, "transfer-2");
  const cancelled = await drains.cancel("source", second.id, second.version);
  assert.deepEqual(cancelled.counts, tally(0, 0, 0, 1));
  assert.equal(cancelled.finishing, 0);
  const byRun = async (drainId) =>
    (await db.read("pds_host_drain_items"))
      .filter((item) => item.drain_id === drainId)
      .map(({ state, transfer_id, last_error_code }) => [
        state,
        transfer_id,
        last_error_code,
      ]);
  assert.deepEqual(await byRun(second.id), [["cancelled", "transfer-2", null]]);
  assert.deepEqual(await byRun(first.id), [["admitted", "transfer-1", null]]);
  // The earlier run's move can still end its item.
  await drains.recordOutcome(first.id, alice, "transfer-1", {
    state: "complete",
    errorCode: null,
  });
  assert.deepEqual(await byRun(first.id), [["complete", "transfer-1", null]]);
});

test("of two ended runs made in one millisecond the host's run is the one that ended later", async (t) => {
  const { db, drains } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const first = await drains.start("source", start());
  await drains.cancel("source", first.id, first.version);
  const second = await drains.start(
    "source",
    start(2, { commandKey: "drain-2" }),
  );
  const secondCancelled = await drains.cancel(
    "source",
    second.id,
    second.version,
  );
  // The earlier run is stamped as made in the same millisecond and ended
  // just before, and is given the greater id, which alone would answer it.
  // No item refers to either run: the host has no accounts.
  await db.update(
    "pds_host_drains",
    {
      id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      created_at: second.createdAt,
      ended_at: secondCancelled.endedAt - 1,
      updated_at: secondCancelled.endedAt - 1,
    },
    eq(db.tables.pds_host_drains.id, first.id),
  );
  const current = await drains.read("source");
  assert.equal(current.id, second.id);
  assert.deepEqual(current, { ...secondCancelled, errors: [] });
});

test("a cancel sent again after a new run started answers the run it names and leaves the new run active", async (t) => {
  const { drains, place } = await fixture(t);
  await place("source", "alice");
  const first = await drains.start("source", start());
  const cancelled = await drains.cancel("source", first.id, first.version);
  const second = await drains.start(
    "source",
    start(2, { commandKey: "drain-2" }),
  );
  const before = await drains.read("source");
  assert.equal(before.id, second.id);
  assert.equal(before.state, "active");
  // The first cancel's request, sent again: the same answer as before.
  assert.deepEqual(
    await drains.cancel("source", first.id, first.version),
    cancelled,
  );
  assert.deepEqual(await drains.read("source"), before);
  // Nothing else the first run's request could say reaches the new run.
  for (const version of [first.version + 1, second.version + 1])
    await assert.rejects(
      drains.cancel("source", first.id, version),
      /PdsDrainConflict/,
    );
  assert.deepEqual(await drains.read("source"), before);
  // The new run ends only by a request that names it.
  const ended = await drains.cancel("source", second.id, second.version);
  assert.equal(ended.id, second.id);
  assert.equal(ended.state, "cancelled");
  assert.equal(ended.version, second.version + 1);
});

test("the drain status reads take no authority lock: they answer from committed state while another connection holds it with an uncommitted item write", async (t) => {
  const { db, peer, path, drains, peerDrains, place } = await fixture(t);
  const alice = await place("source", "alice");
  const run = await drains.start("source", start());
  // PostgreSQL: another node holds the advisory lock. SQLite: another
  // connection holds the write lock that BEGIN IMMEDIATE would wait for.
  // Each has admitted Alice's item without committing.
  let release;
  if (db.backend === "postgresql") {
    const entered = Promise.withResolvers(),
      released = Promise.withResolvers();
    const holding = peer.transact(async () => {
      await peerDrains.recordAdmitted(run.id, alice, "transfer-uncommitted");
      entered.resolve();
      await released.promise;
      throw Error("roll back the uncommitted admission");
    });
    await entered.promise;
    release = async () => {
      released.resolve();
      await assert.rejects(holding, /roll back the uncommitted admission/);
    };
  } else {
    const writer = new Database(path);
    writer.exec("BEGIN IMMEDIATE");
    writer
      .prepare(
        "UPDATE pds_host_drain_items SET state = 'admitted', transfer_id = 'transfer-uncommitted' WHERE drain_id = ? AND did = ?",
      )
      .run(run.id, alice);
    release = async () => {
      writer.exec("ROLLBACK");
      writer.close();
    };
  }
  const blocked = Symbol("blocked");
  const answered = (promise) =>
    Promise.race([promise, sleep(2000, blocked, { ref: false })]);
  try {
    const status = await answered(drains.read("source"));
    assert.notEqual(status, blocked, "read waited for the authority lock");
    assert.equal(status.id, run.id);
    assert.equal(status.counts.pending, 1);
    assert.equal(status.counts.admitted, 0);
    const cancelled = await answered(drains.cancelledWithAdmitted("source"));
    assert.notEqual(
      cancelled,
      blocked,
      "cancelledWithAdmitted waited for the authority lock",
    );
    assert.deepEqual(cancelled, []);
  } finally {
    await release();
  }
});

test("cancelledWithAdmitted answers the cancelled runs of the host that still hold an admitted item, oldest first: no active run, no run without one, no other host's run", async (t) => {
  const { db, drains, place } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const [alice, bob] = [
    await place("source", "alice"),
    await place("source", "bob"),
  ];
  const dave = await place("other", "dave");
  const runsOf = async (hostId) =>
    (await drains.cancelledWithAdmitted(hostId)).map((run) => run.id);
  const first = await drains.start("source", start());
  // An active run is not answered, with an admitted item or without.
  await drains.recordAdmitted(first.id, alice, "transfer-a");
  assert.deepEqual(await runsOf("source"), []);
  // Alice's item is given its code before the next is admitted: an item
  // under a progressing move holds the run.
  await drains.recordOutcome(first.id, alice, "transfer-a", {
    state: "admitted",
    errorCode: "OperationRecoveryRequired",
  });
  await drains.recordAdmitted(first.id, bob, "transfer-b");
  // Both moves have started, so the cancel leaves their items admitted.
  await startedMove(db, "transfer-a");
  await startedMove(db, "transfer-b");
  await drains.cancel("source", first.id, first.version);
  // A cancelled run is answered once, with its counts.
  assert.deepEqual(
    (await drains.cancelledWithAdmitted("source")).map((run) => [
      run.id,
      run.state,
      run.finishing,
    ]),
    [[first.id, "cancelled", 2]],
  );
  // A newer run of the host is answered only once it is cancelled, after the
  // older one. The clock is made to tell the two apart.
  const second = await drains.start(
    "source",
    start(2, { commandKey: "drain-2" }),
  );
  await drains.recordAdmitted(second.id, alice, "transfer-2");
  await startedMove(db, "transfer-2");
  assert.deepEqual(await runsOf("source"), [first.id]);
  await drains.cancel("source", second.id, second.version);
  const runs = db.tables.pds_host_drains;
  await db.update(
    "pds_host_drains",
    { created_at: first.createdAt - 1 },
    eq(runs.id, first.id),
  );
  assert.deepEqual(await runsOf("source"), [first.id, second.id]);
  // A run is left out once its last admitted item has ended.
  await drains.recordOutcome(first.id, alice, "transfer-a", {
    state: "complete",
    errorCode: null,
  });
  assert.deepEqual(await runsOf("source"), [first.id, second.id]);
  await drains.recordOutcome(first.id, bob, "transfer-b", {
    state: "abandoned",
    errorCode: null,
  });
  assert.deepEqual(await runsOf("source"), [second.id]);
  await drains.recordOutcome(second.id, alice, "transfer-2", {
    state: "pending",
    errorCode: null,
  });
  assert.deepEqual(await runsOf("source"), []);
  // Another host's cancelled run is answered for that host only.
  const other = await drains.start(
    "other",
    start(1, { commandKey: "drain-other" }),
  );
  await drains.recordAdmitted(other.id, dave, "transfer-d");
  await startedMove(db, "transfer-d");
  await drains.cancel("other", other.id, other.version);
  assert.deepEqual(await runsOf("source"), []);
  assert.deepEqual(await runsOf("other"), [other.id]);
  assert.deepEqual(await runsOf("gone"), []);
});

test("a re-admitted item carries no error code from the transfer it replaces", async (t) => {
  const { drains, place } = await fixture(t);
  await place("source", "alice");
  const did = didFor("alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, did, "transfer-1");
  await drains.recordOutcome(run.id, did, "transfer-1", {
    state: "pending",
    errorCode: "TransferRejected",
  });
  assert.deepEqual((await drains.read("source")).errors, [
    { did, errorCode: "TransferRejected" },
  ]);
  await drains.recordAdmitted(run.id, did, "transfer-2");
  const report = await drains.read("source");
  assert.equal(report.counts.admitted, 1);
  assert.deepEqual(report.errors, []);
  await drains.recordOutcome(run.id, did, "transfer-2", {
    state: "complete",
    errorCode: null,
  });
  assert.equal((await drains.complete(run.id, 1)).counts.complete, 1);
});

test("recordAdmitted rejects a cancelled drain run", async (t) => {
  const { db, drains, place } = await fixture(t);
  await place("source", "alice");
  const did = didFor("alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, did, "t-1");
  await startedMove(db, "t-1");
  await drains.recordOutcome(run.id, did, "t-1", {
    state: "admitted",
    errorCode: "TransientErr",
  });
  await drains.cancel("source", run.id, 1);
  await assert.rejects(() => drains.recordAdmitted(run.id, did, "t-1"), {
    message: "PdsDrainConflict",
  });
});

test("recordOutcome rejects non-null errorCode for complete and abandoned states", async (t) => {
  const { drains, place } = await fixture(t);
  await place("source", "alice");
  const did = didFor("alice");
  const run = await drains.start("source", start());
  await drains.recordAdmitted(run.id, did, "t-1");
  for (const state of ["complete", "abandoned"]) {
    await assert.rejects(
      () =>
        drains.recordOutcome(run.id, did, "t-1", {
          state,
          errorCode: "ShouldBeNull",
        }),
      { message: "InvalidPdsDrainRequest" },
    );
  }
});

test("accounts with an active departure hold are excluded from drain start/topUp/complete, refused by admission, and have unstarted items released", async (t) => {
  const { db, drains, place, land } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const [held, active, preAdmitted, started] = [
    await place("source", "held"),
    await place("source", "active"),
    await place("source", "preadmitted"),
    await place("source", "started"),
  ];
  const now = await db.databaseTime();
  // Seed a hold before drain start on `held` (gen 1).
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: held,
      source: "source",
      now,
      idPrefix: "held-before-start",
    }),
  );

  // `held` is excluded from drain selection at start().
  const run = await drains.start("source", start());
  assert.deepEqual(
    (await drains.listPending(run.id, 10)).map((item) => item.did).sort(),
    [active, preAdmitted, started].sort(),
  );

  // A hold on an older hosting_generation does not exclude a current generation.
  const moved = await land("source", "moved", 1_000_001);
  await db.update(
    "accounts",
    { hosting_generation: 2 },
    eq(db.tables.accounts.did, moved),
  );
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: moved,
      source: "source",
      now,
      hostingGeneration: 1,
      idPrefix: "stale-gen",
    }),
  );
  assert.equal(await drains.topUp(run.id), 1);

  // Admit `preAdmitted` (no move journal row) and `started` (has move journal row).
  await drains.recordAdmitted(run.id, preAdmitted, "transfer-pre");
  await drains.recordOutcome(run.id, preAdmitted, "transfer-pre", {
    state: "admitted",
    errorCode: "Waiting",
  });
  await drains.recordAdmitted(run.id, started, "transfer-started");
  await startedMove(db, "transfer-started");
  await drains.recordOutcome(run.id, started, "transfer-started", {
    state: "admitted",
    errorCode: "Paused",
  });

  // Now record holds on `preAdmitted`, `started`, and `moved` (current gen 2).
  for (const [did, hostingGeneration, idPrefix] of [
    [preAdmitted, 1, "hold-pre"],
    [started, 1, "hold-started"],
    [moved, 2, "hold-moved"],
  ])
    await db.insert(
      "account_departure_holds",
      await departureHold(db, {
        did,
        source: "source",
        now,
        hostingGeneration,
        idPrefix,
      }),
    );

  // Direct admission checks refuse held accounts fail-closed.
  await assert.rejects(
    drains.recordAdmitted(run.id, moved, "transfer-moved"),
    /PdsDrainConflict/,
  );
  await assert.rejects(
    drains.assertAdmitted(run.id, preAdmitted, "transfer-pre"),
    /PdsDrainConflict/,
  );

  // releaseDeparted closes an unstarted admitted item for a held account
  // without mutating the account row, and never releases a started move.
  assert.equal(
    await drains.releaseDeparted(run.id, started, "transfer-started"),
    false,
  );
  assert.equal(
    await drains.releaseDeparted(run.id, preAdmitted, "transfer-pre"),
    true,
  );
  assert.equal(
    (await db.read("accounts")).find((row) => row.did === preAdmitted).status,
    "active",
  );

  // topUp cancels remaining unstarted pending items (`moved`) while leaving
  // the started move (`started`) untouched.
  assert.equal(await drains.topUp(run.id), 0);
  const items = await db.read("pds_host_drain_items");
  const stateOf = (did) => items.find((row) => row.did === did)?.state;
  assert.equal(stateOf(held), undefined);
  assert.equal(stateOf(preAdmitted), "cancelled");
  assert.equal(stateOf(moved), "cancelled");
  assert.equal(stateOf(started), "admitted");

  // Complete remaining open items (`active` and `started`); held accounts on
  // the host do not block drain completion.
  await drains.recordAdmitted(run.id, active, "transfer-active");
  await drains.recordOutcome(run.id, active, "transfer-active", {
    state: "complete",
    errorCode: null,
  });
  await drains.recordOutcome(run.id, started, "transfer-started", {
    state: "complete",
    errorCode: null,
  });
  const done = await drains.complete(run.id, 1);
  assert.equal(done.state, "complete");
  assert.equal(done.counts.complete, 2);
  assert.equal(done.counts.cancelled, 2);
});

test("topUp releases the unstarted items of newly held accounts among more than 500 open items, whichever host the hold was recorded for, without a hold or account read per DID list", async (t) => {
  const { db, drains, nodeFor, landMany } = await fixture(t);
  const { eq } = await import("drizzle-orm");
  const dids = await landMany("source", 600, {
    prefix: "f",
    firstSequence: 2_000_000,
  });
  const run = await drains.start("source", start());
  assert.equal(run.counts.pending, 600);
  const now = await db.databaseTime();
  const [stale, elsewhere, held] = [dids[10], dids[300], dids[550]];
  // `stale` moved on to generation 2; its hold is on generation 1.
  await db.update(
    "accounts",
    { hosting_generation: 2 },
    eq(db.tables.accounts.did, stale),
  );
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: stale,
      source: "source",
      now,
      hostingGeneration: 1,
      idPrefix: "stale",
    }),
  );
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: held,
      source: "source",
      now,
      idPrefix: "held",
    }),
  );
  // A current-generation hold recorded for another host releases the item
  // too: this lookup has no source-host condition, unlike the lookup of
  // accounts without an item. Production never writes such a hold: a hold's
  // source is the account's host at that generation, and moving an account
  // to another host starts a new generation. The row is a fixture that
  // guards the two lookups against drifting into each other.
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: elsewhere,
      source: "other",
      now,
      idPrefix: "other-source",
    }),
  );
  const counted = countingReads(db, nodeFor);
  assert.equal(await counted.drains.topUp(run.id), 0);
  assert.equal(counted.reads.account_departure_holds, undefined);
  assert.equal(counted.reads.accounts, 1);
  const items = await db.read("pds_host_drain_items");
  const stateOf = (did) => items.find((item) => item.did === did)?.state;
  assert.equal(stateOf(held), "cancelled");
  assert.equal(stateOf(elsewhere), "cancelled");
  assert.equal(stateOf(stale), "pending");
  assert.equal(items.filter((item) => item.state === "pending").length, 598);
});

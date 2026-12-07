import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    seeded,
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

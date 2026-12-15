import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createMailFeature } from "../../dist/src/mail/delivery.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { nodeProcesses } from "../support/multi-node-process.mjs";
import {
  insertPlacedAccount,
  placementClaimVerifier,
  registryWorkerContext,
  seedRegistry,
} from "../support/registry-fixture.mjs";

// Every node runs every periodic worker. These contracts run each worker in
// three independent processes on one schema at once and count the external
// effects: the only coordination between them is the database.
const threeNodes = {
  skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
  // Seeding, three process starts and the passes on PostgreSQL.
  timeout: 120_000,
};
const byText = (a, b) => Number(a > b) - Number(a < b);
const hosts = (ids) =>
  ids.map((id, order) => ({
    id,
    did: `did:web:${id}.example`,
    url: `https://${id}.example`,
    order,
  }));
/** How many times each value occurs. */
const tally = (values) => {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
};
const onceEach = (keys) => Object.fromEntries(keys.map((key) => [key, 1]));
const didFor = (name) => `did:plc:${name.padEnd(24, "a")}`;

/** A fresh schema, seeded by `seed` on the test's own connection, and three
 * node processes on it. The registry context is passed when `seed` returns a
 * seeded registry. */
async function threeNodeFixture(t, seed) {
  const configuration = await testDatabaseConfiguration();
  const db = await openDatabase(configuration);
  t.after(() => db.close());
  const seeded = await seed?.(db);
  const processes = await nodeProcesses(
    t,
    configuration,
    seeded && registryWorkerContext(seeded),
  );
  t.diagnostic(
    JSON.stringify({ nodes: processes.nodes.map((node) => node.identity) }),
  );
  return { db, seeded, processes };
}

const reported = (processes, name) =>
  processes.events.filter((event) => event.event === name);

test(
  "three nodes sampling together probe each due host once",
  threeNodes,
  async (t) => {
    const due = ["alpha", "beta", "gamma"];
    // Associated but never sampled, so every host is due.
    const { db, processes } = await threeNodeFixture(t, (db) =>
      seedRegistry(db, hosts(due), { enable: false }),
    );
    await processes.each("sample");
    const probed = () =>
      tally(reported(processes, "probe").map((event) => event.hostId));
    assert.deepEqual(
      probed(),
      onceEach(due),
      "one probe per due host, not one per node",
    );
    // Straight after, no host is due again for the sampling interval.
    await processes.each("sample");
    assert.deepEqual(
      probed(),
      onceEach(due),
      "no host probed by a second pass",
    );
    assert.deepEqual(reported(processes, "sample-failed"), []);
    const rows = (await db.read("pds_host_health")).sort((a, b) =>
      byText(a.host_id, b.host_id),
    );
    assert.deepEqual(
      rows.map((row) => [
        row.host_id,
        row.generation,
        row.successes,
        row.claim_id,
      ]),
      due.map((hostId) => [hostId, 1, 1, null]),
      "each host has one claim, completed once",
    );
  },
);

test(
  "three nodes retrying mail together deliver each queued row once",
  threeNodes,
  async (t) => {
    const { db, processes } = await threeNodeFixture(t);
    const queue = createMailFeature({
      outbox: createMailOutbox(db),
      transport: {
        async deliver() {
          throw new Error("QueuedRowsAreLeftToTheNodes");
        },
      },
    });
    const recipients = Array.from(
      { length: 5 },
      (_, index) => `node-mail-${index}@example.test`,
    );
    // Queued and not dispatched, as a request leaves a row its delivery lost.
    for (const email of recipients)
      await queue.queueOtp({ email, otp: "12345678", type: "sign-in" });
    const results = await processes.each("mail");
    assert.deepEqual(
      tally(reported(processes, "deliver").map((event) => event.recipient)),
      onceEach(recipients),
      "one delivery per row, not one per node",
    );
    assert.equal(
      results.reduce((sum, result) => sum + result.delivered, 0),
      recipients.length,
    );
    const rows = await db.read("mail_outbox");
    assert.deepEqual(
      rows
        .map((row) => [row.recipient, row.state, row.attempt_count])
        .sort((a, b) => byText(a[0], b[0])),
      recipients.map((recipient) => [recipient, "delivered", 1]),
      "every row delivered on its first attempt",
    );
  },
);

/** Seeds hosts `source`, `target` and `other`, places `names` on `source`
 * through the real placement authority, and starts a drain of `source`
 * towards `target`. */
async function seedDrain(db, names) {
  const seeded = await seedRegistry(db, hosts(["source", "target", "other"]));
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "multi-node-drain-fixture",
  });
  const ports = {
    db,
    placement,
    ownership,
    storage: createAccountStorage(
      db,
      placementClaimVerifier(placement, ownership),
    ),
  };
  for (const name of names)
    await insertPlacedAccount(ports, {
      did: didFor(name),
      email: `${name}@example.test`,
      handle: `${name}.example.test`,
      pdsId: "source",
      pdsUrl: "https://source.example",
      status: "active",
      createdAt: new Date().toISOString(),
    });
  const drains = createPdsDrainStore(db, seeded.lifecycle);
  await drains.start("source", {
    revision: 1,
    expectedLifecycleVersion: 1,
    commandKey: "drain-1",
    targetHostId: "target",
  });
  return { ...seeded, drains };
}

/** One drain pass in every node together. A move that starts stays in flight
 * until every node has either finished its pass or is holding a move itself,
 * so a node that would start a second move of the run does so while the
 * first is still in flight. `flight` records the transfer ids in flight and
 * the most seen at once. */
async function drainRound(processes, flight) {
  const held = [];
  let busy = processes.nodes.length;
  const releaseWhenQuiet = () => {
    if (held.length === busy) for (const answer of held.splice(0)) answer();
  };
  processes.onAsk((event, answer) => {
    if (event.phase === "end") {
      flight.now.delete(event.transferId);
      return answer();
    }
    flight.now.add(event.transferId);
    flight.most = Math.max(flight.most, flight.now.size);
    held.push(answer);
    releaseWhenQuiet();
  });
  await Promise.all(
    processes.nodes.map((node) =>
      node.command("drain").finally(() => {
        busy--;
        releaseWhenQuiet();
      }),
    ),
  );
}

test(
  "three nodes draining together start one move per account, one at a time",
  threeNodes,
  async (t) => {
    const names = ["alice", "bob", "carol", "dave"];
    const { db, seeded, processes } = await threeNodeFixture(t, (db) =>
      seedDrain(db, names),
    );
    const flight = { now: new Set(), most: 0 };
    let rounds = 0;
    for (; rounds < 10; rounds++) {
      if ((await seeded.drains.read("source")).state !== "active") break;
      await drainRound(processes, flight);
    }
    assert.equal(flight.most, 1, "one move of the run in flight at a time");
    const moves = reported(processes, "move");
    // A node that read an item between another node's admission and its
    // move's first journal row calls the same move: it resumes, not starts.
    t.diagnostic(
      JSON.stringify({
        rounds,
        resumed: moves.filter((event) => event.admitted === false).length,
      }),
    );
    const dids = names.map(didFor);
    assert.deepEqual(
      tally(
        moves
          .filter((event) => event.phase === "start" && event.admitted)
          .map((event) => event.did),
      ),
      onceEach(dids),
      "one move started per account, not one per node",
    );
    const run = await seeded.drains.read("source");
    assert.equal(run.state, "complete");
    assert.deepEqual(run.counts, {
      pending: 0,
      admitted: 0,
      complete: names.length,
      cancelled: 0,
      abandoned: 0,
    });
    const items = await db.read("pds_host_drain_items");
    for (const did of dids) {
      const ids = new Set(
        moves.filter((event) => event.did === did).map((e) => e.transferId),
      );
      assert.deepEqual(
        [...ids],
        [items.find((item) => item.did === did).transfer_id],
        "one transfer id per account",
      );
    }
  },
);

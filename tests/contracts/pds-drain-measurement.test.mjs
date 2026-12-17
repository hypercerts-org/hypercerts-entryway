import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import test from "node:test";
import pg from "pg";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import {
  query,
  testDatabaseConfiguration,
} from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";

// What the store calls of a host drain cost on the shared authority lock on
// a host with many accounts: the start, the calls of one worker pass, the
// completion, and the status read once the run has ended. Each call is one
// top-level authority transaction on an otherwise idle schema, so its
// duration is the time the lock is held plus the BEGIN and lock round trips.
// `calls` counts the statements the store issued inside it and `rows` the
// rows those statements returned; on a real network each statement adds a
// round trip. It reports and asserts no threshold: the numbers depend on the
// machine and the database settings recorded with them. Run it alone:
//   PDS_DRAIN_MEASURE=1 DATABASE_CONTRACT_CONCURRENCY=1 \
//     DATABASE_DOMAIN=registry npm run test:pg
const ACCOUNTS = Number(process.env.PDS_DRAIN_MEASURE_ACCOUNTS ?? 15_000);
const OTHER_HOST_ACCOUNTS = 1_000;
const DATA_BYTES = 512;
const ROUNDS = 3;
const REPEATS = 5;
const COUNTED = [
  "read",
  "countBy",
  "insert",
  "update",
  "remove",
  "execute",
  "databaseTime",
];
const output = new URL(
  "../artifacts/pds-drain-measurement.json",
  import.meta.url,
);

const host = (id, order) => ({
  id,
  did: `did:web:${id}.example`,
  url: `https://${id}.example`,
  order,
});
const median = (values) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The connection with every statement-issuing call counted by method, and
 * the rows its reads returned added up. */
function counting(db) {
  let calls = {};
  let rows = 0;
  const counted = { ...db };
  for (const method of COUNTED)
    counted[method] = async (...args) => {
      calls[method] = (calls[method] ?? 0) + 1;
      const result = await db[method](...args);
      if (Array.isArray(result)) rows += result.length;
      else if (result instanceof Map) rows += result.size;
      return result;
    };
  return {
    db: counted,
    take() {
      const taken = { calls, rows };
      calls = {};
      rows = 0;
      return taken;
    },
  };
}

/** Times one store call and takes the statements it issued. */
async function timed(counter, work) {
  counter.take();
  const started = performance.now();
  const result = await work();
  const ms = performance.now() - started;
  return { result, sample: { ms, ...counter.take() } };
}

/** `count` active accounts on a host, written in one statement. `offset`
 * keeps DIDs, handles and sequences of two calls apart. PostgreSQL SQL
 * (`generate_series`, `lpad`, `::text`): it runs only behind the gate of the
 * test below, which skips every other backend. */
const seedAccounts = (db, hostId, count, offset) =>
  query(
    db,
    `INSERT INTO accounts (did, email, handle, pds_id, status, data, sequence)
     SELECT 'did:plc:' || lpad((CAST(? AS integer) + i)::text, 24, '0'),
            'measure-' || (CAST(? AS integer) + i) || '@example.test',
            'measure-' || (CAST(? AS integer) + i) || '.example.test',
            CAST(? AS text), 'active', CAST(? AS text),
            1000000 + CAST(? AS integer) + i
       FROM generate_series(1, CAST(? AS integer)) AS i`,
    [
      offset,
      offset,
      offset,
      hostId,
      JSON.stringify({ pad: "x".repeat(DATA_BYTES) }),
      offset,
      count,
    ],
    "run",
  );

/** What the numbers depend on, reported with them. */
async function conditions() {
  const configuration = await testDatabaseConfiguration();
  const client = new pg.Client({ connectionString: configuration.url });
  await client.connect();
  try {
    const show = async (name) =>
      (await client.query(`SHOW ${name}`)).rows[0][name];
    return {
      node: process.version,
      postgresql: await show("server_version"),
      fsync: await show("fsync"),
      synchronousCommit: await show("synchronous_commit"),
      // Host and port only. `npm run test:pg` publishes the server's Unix
      // socket through a Node TCP bridge on 127.0.0.1, so every statement
      // crosses that bridge.
      databaseHost: new URL(configuration.url).host,
      cores: availableParallelism(),
      accounts: ACCOUNTS,
      otherHostAccounts: OTHER_HOST_ACCOUNTS,
      accountDataBytes: DATA_BYTES,
      rounds: ROUNDS,
      repeats: REPEATS,
    };
  } finally {
    await client.end();
  }
}

/** One drain on a fresh schema: the start, the lock-holding calls of a pass
 * while every item is still pending, the calls of the last pass, and the
 * status read the worker keeps making once the run has ended. */
async function measure(t) {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [
    host("source", 0),
    host("target", 1),
    host("other", 2),
  ]);
  await seedAccounts(db, "source", ACCOUNTS, 0);
  await seedAccounts(db, "other", OTHER_HOST_ACCOUNTS, ACCOUNTS);
  const counter = counting(db);
  const drains = createPdsDrainStore(
    counter.db,
    createPdsLifecycle(
      counter.db,
      createPdsRegistry(counter.db, seeded.keyring, () => seeded.trust),
      createPdsHealthStore(counter.db),
      () => seeded.trust,
      seeded.policyFor,
    ),
  );
  const started = await timed(counter, () =>
    drains.start("source", {
      revision: 1,
      expectedLifecycleVersion: 1,
      targetHostId: "target",
      commandKey: "measure",
    }),
  );
  const run = started.result;
  assert.equal(run.counts.pending, ACCOUNTS);
  const statusRead = [];
  const topUp = [];
  for (let repeat = 0; repeat < REPEATS; repeat++) {
    statusRead.push((await timed(counter, () => drains.read("source"))).sample);
    const added = await timed(counter, () => drains.topUp(run.id));
    assert.equal(added.result, 0);
    topUp.push(added.sample);
  }
  // Close every item as its finished move would, so the run can complete.
  await query(
    db,
    "UPDATE pds_host_drain_items SET state = 'complete' WHERE drain_id = ?",
    [run.id],
    "run",
  );
  const lastTopUp = await timed(counter, () => drains.topUp(run.id));
  assert.equal(lastTopUp.result, 0);
  const completed = await timed(counter, () =>
    drains.complete(run.id, run.version),
  );
  assert.equal(completed.result.state, "complete");
  const statusReadEnded = [];
  for (let repeat = 0; repeat < REPEATS; repeat++) {
    const ended = await timed(counter, () => drains.read("source"));
    assert.equal(ended.result.counts.complete, ACCOUNTS);
    statusReadEnded.push(ended.sample);
  }
  return {
    start: started.sample,
    statusRead,
    topUp,
    lastTopUp: lastTopUp.sample,
    complete: completed.sample,
    statusReadEnded,
  };
}

test(
  "measure drain bookkeeping on the shared authority lock",
  {
    skip:
      process.env.PDS_DRAIN_MEASURE !== "1" ||
      process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
    timeout: 600_000,
  },
  async (t) => {
    assert.ok(Number.isSafeInteger(ACCOUNTS) && ACCOUNTS >= 1);
    const rounds = [];
    for (let round = 1; round <= ROUNDS; round++)
      await t.test(`round ${round}`, async (step) => {
        rounds.push(await measure(step));
      });
    assert.equal(rounds.length, ROUNDS, "every round ran");
    const ms = (pick) => median(rounds.flatMap(pick).map(({ ms }) => ms));
    const start = ms((round) => [round.start]);
    const statusRead = ms((round) => round.statusRead);
    const topUp = ms((round) => round.topUp);
    const lastTopUp = ms((round) => [round.lastTopUp]);
    const complete = ms((round) => [round.complete]);
    const statusReadEnded = ms((round) => round.statusReadEnded);
    const document = {
      conditions: await conditions(),
      // A pass while items are open is one status read and one top-up. The
      // last pass adds a second top-up and the completion. Afterwards every
      // pass still reads the status of the ended run.
      medianMs: {
        start,
        statusRead,
        topUp,
        lastTopUp,
        complete,
        statusReadEnded,
        openPass: statusRead + topUp,
        lastPass: statusRead + topUp + lastTopUp + complete,
      },
      rounds,
    };
    assert.deepEqual(JSON.parse(JSON.stringify(document)), document);
    const text = `${JSON.stringify(document, null, 2)}\n`;
    await mkdir(new URL(".", output), { recursive: true });
    await writeFile(output, text);
    process.stdout.write(text);
  },
);

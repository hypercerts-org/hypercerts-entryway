import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { openDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { nodeProcesses } from "../support/multi-node-process.mjs";
import {
  registryWorkerContext,
  seedRegistry,
} from "../support/registry-fixture.mjs";

// What N node processes cost on the shared authority lock, idle and under a
// fixed write load. It reports and asserts no threshold: the numbers depend on
// the machine and the database settings recorded with them. Run it alone:
//   MULTI_NODE_MEASURE=1 DATABASE_CONTRACT_CONCURRENCY=1 \
//     DATABASE_DOMAIN=registry npm run test:pg
const ROUNDS = 10;
const WRITES = 50;
const SAMPLE_PERIOD_MS = 5;
const NODE_NAME = "entryway-measure-node";
const SAMPLER_NAME = "entryway-measure-sampler";
const combinations = [1, 2, 3].flatMap((processes) =>
  [2, 20].flatMap((hosts) =>
    [10, 3].map((poolMax) => ({ processes, hosts, poolMax })),
  ),
);
const output = new URL(
  "../artifacts/multi-node-measurement.json",
  import.meta.url,
);

const byNumber = (a, b) => a - b;
function latency(values) {
  const sorted = [...values].sort(byNumber);
  const at = (share) =>
    sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
  return { median: at(0.5), p95: at(0.95), max: sorted.at(-1) };
}
const elapsed = async (work) => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};
const named = (configuration, name) => {
  const url = new URL(configuration.url);
  url.searchParams.set("application_name", name);
  return { ...configuration, url: String(url) };
};

/** Samples, from its own connection, how many sessions wait for this schema's
 * authority lock and how many sessions the node processes hold open. */
async function lockSampler(configuration) {
  const client = new pg.Client({
    connectionString: named(configuration, SAMPLER_NAME).url,
  });
  await client.connect();
  const tick = () =>
    client.query(
      `SELECT
         (SELECT count(*)::int FROM pg_locks
           WHERE locktype = 'advisory' AND NOT granted AND objsubid = 2
             AND database = (SELECT oid FROM pg_database
                              WHERE datname = current_database())
             AND classid = 727014682
             AND objid = (hashtext(coalesce(current_schema(), ''))::bigint
                          & 4294967295)::oid) AS waiting,
         (SELECT count(*)::int FROM pg_stat_activity
           WHERE application_name = $1) AS sessions`,
      [NODE_NAME],
    );
  return {
    /** Samples until `work` settles. */
    async during(work) {
      const seen = { samples: 0, waits: 0, longestQueue: 0, sessions: 0 };
      let running = true;
      const sampling = (async () => {
        while (running) {
          const { waiting, sessions } = (await tick()).rows[0];
          seen.samples++;
          if (waiting > 0) seen.waits++;
          seen.longestQueue = Math.max(seen.longestQueue, waiting);
          seen.sessions = Math.max(seen.sessions, sessions);
          await delay(SAMPLE_PERIOD_MS);
        }
      })();
      try {
        await work();
      } finally {
        running = false;
        await sampling;
      }
      return seen;
    },
    close: () => client.end(),
  };
}

/** What the numbers depend on, reported with them. */
async function conditions() {
  const client = new pg.Client({
    connectionString: (await testDatabaseConfiguration()).url,
  });
  await client.connect();
  try {
    const show = async (name) =>
      (await client.query(`SHOW ${name}`)).rows[0][name];
    return {
      node: process.version,
      postgresql: await show("server_version"),
      fsync: await show("fsync"),
      synchronousCommit: await show("synchronous_commit"),
      maxConnections: await show("max_connections"),
      cores: availableParallelism(),
      samplePeriodMs: SAMPLE_PERIOD_MS,
    };
  } finally {
    await client.end();
  }
}

const hostRows = (count) =>
  Array.from({ length: count }, (_, order) => ({
    id: `host-${order}`,
    did: `did:web:host-${order}.example`,
    url: `https://host-${order}.example`,
    order,
  }));

/** One combination on a fresh schema: seed, start the nodes, then the write
 * baseline, the idle phase and the load phase, each with a node starting. */
async function measure(t, { processes, hosts, poolMax }) {
  const configuration = {
    ...(await testDatabaseConfiguration()),
    poolMax,
  };
  const db = await openDatabase(configuration);
  t.after(() => db.close());
  const seeded = await seedRegistry(db, hostRows(hosts), { enable: false });
  const nodes = await nodeProcesses(
    t,
    named(configuration, NODE_NAME),
    registryWorkerContext(seeded),
    processes,
  );
  const sampler = await lockSampler(configuration);
  t.after(() => sampler.close());
  let written = 0;
  const writes = async () => {
    const latencies = [];
    for (let index = 0; index < WRITES; index++) {
      const key = `write-${++written}`;
      latencies.push(
        await elapsed(() =>
          db.transact(() => db.set("measurement:load", key, { index })),
        ),
      );
    }
    return latencies;
  };
  // How long a node starting now waits for, and holds, the migration lock on
  // this already-migrated schema.
  const startup = () =>
    elapsed(async () => (await openDatabase(configuration)).close());
  const loop = () =>
    Promise.all(
      nodes.nodes.map((node) => node.command("loop", { rounds: ROUNDS })),
    );
  let baseline, withNodes, idleStartup, loadStartup, idleLoops, loadLoops;
  const baselinePhase = await sampler.during(async () => {
    baseline = await writes();
  });
  const idle = await sampler.during(async () => {
    [idleStartup, idleLoops] = await Promise.all([startup(), loop()]);
  });
  const load = await sampler.during(async () => {
    [withNodes, loadStartup, loadLoops] = await Promise.all([
      writes(),
      startup(),
      loop(),
    ]);
  });
  // Each lock statement opens one top-level authority transaction.
  const perNodeRound = (loops) =>
    loops.reduce((sum, { lockTransactions }) => sum + lockTransactions, 0) /
    (processes * ROUNDS);
  const lockWaits = ({ samples, waits, longestQueue }) => ({
    samples,
    waits,
    longestQueue,
  });
  return {
    processes,
    hosts,
    poolMax,
    rounds: ROUNDS,
    writes: WRITES,
    lockTransactionsPerNodeRound: {
      idle: perNodeRound(idleLoops),
      load: perNodeRound(loadLoops),
    },
    lockWaits: {
      baseline: lockWaits(baselinePhase),
      idle: lockWaits(idle),
      load: lockWaits(load),
    },
    writeLatencyMs: {
      baseline: latency(baseline),
      withNodes: latency(withNodes),
    },
    // Node processes share one application name, so this is their mean.
    sessionsPerProcess: Math.max(idle.sessions, load.sessions) / processes,
    startupMs: { idle: idleStartup, load: loadStartup },
  };
}

test(
  "measure node processes on the shared authority lock",
  {
    skip:
      process.env.MULTI_NODE_MEASURE !== "1" ||
      process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
    timeout: 600_000,
  },
  async (t) => {
    const results = [];
    for (const combination of combinations)
      await t.test(JSON.stringify(combination), async (step) => {
        results.push(await measure(step, combination));
      });
    const document = { conditions: await conditions(), results };
    assert.equal(results.length, combinations.length, "every combination ran");
    assert.deepEqual(JSON.parse(JSON.stringify(document)), document);
    const text = `${JSON.stringify(document, null, 2)}\n`;
    await mkdir(new URL(".", output), { recursive: true });
    await writeFile(output, text);
    process.stdout.write(text);
  },
);

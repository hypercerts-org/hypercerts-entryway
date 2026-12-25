import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
const profile = process.argv[2];
assert.ok(
  [
    "sqlite-single-node",
    "postgresql-single-node",
    "postgresql-multi-node",
  ].includes(profile),
);
const directory = "/app/artifacts";
const read = async (file) =>
  JSON.parse(await readFile(`${directory}/${file}`, "utf8"));
const configuration = await read("profile-configuration.json");
assert.equal(configuration.profile, profile);
const count = profile === "postgresql-multi-node" ? 2 : 1;
assert.equal(configuration.nodeCount, count);
assert.equal(configuration.accountLeaseMs, 120000);
assert.equal(configuration.mailLeaseMs, 30000);
assert.equal(configuration.probeMs, 2000);
assert.equal(configuration.shutdownMs, 15000);
const backend = profile.startsWith("sqlite") ? "sqlite" : "postgresql";
const mode = count === 2 ? "multi-node" : "single-node";
assert.equal(configuration.backend, backend);
assert.equal(configuration.mode, mode);
const phases = [
  "journey",
  "rejoin",
  "kill-rejoin",
  "database-refusal",
  "final-session",
  ...(count === 2
    ? ["graceful-survivor", "kill-survivor", "cross-node-signin"]
    : []),
];
const results = await Promise.all(
  phases.map((phase) => read(`profile-${phase}.json`)),
);
assert.equal(
  results.every(
    (result) =>
      result.status === "passed" &&
      result.nodeCount === count &&
      result.backend === backend &&
      result.deploymentMode === mode,
  ),
  true,
);
assert.equal(results[0].coldMetadataConsistent, true);
assert.ok(results[0].mainWorkerClaims.length > 0);
const commands = [
  "readiness-initial",
  "journey",
  "graceful-stop",
  "graceful-ingress",
  "graceful-rejoin",
  "readiness-rejoin",
  "rejoin",
  "kill",
  "kill-ingress",
  "kill-rejoin",
  "kill-rejoin-browser",
  "database-browser",
  "readiness-lost",
  "readiness-recovered",
  "final-session",
  ...(backend === "postgresql"
    ? ["database-stop", "database-start"]
    : ["sqlite-probe-disable", "sqlite-probe-restore"]),
  ...(count === 2
    ? [
        "shipped-ingress-build",
        "shipped-ingress-up",
        "shipped-ingress-loop",
        "worker-takeover",
        "graceful-survivor",
        "kill-survivor",
        "cross-node-signin",
      ]
    : []),
];
for (const name of commands) {
  assert.equal(
    (await readFile(`${directory}/${name}.exit`, "utf8")).trim(),
    "0",
  );
  assert.ok((await readFile(`${directory}/${name}.command`, "utf8")).trim());
}
const initial = await read("readiness-initial.json");
const rejoined = await read("readiness-rejoin.json");
const killRejoined = await read("readiness-kill-rejoin.json");
const unavailable = await read("readiness-lost.json");
const recovered = await read("readiness-recovered.json");
for (const [receipt, bound] of [
  [initial, 10000],
  [rejoined, 10000],
  [killRejoined, 10000],
  [unavailable, 8000],
  [recovered, 10000],
]) {
  assert.equal(receipt.boundMs, bound);
  assert.ok(receipt.elapsedMs >= 0 && receipt.elapsedMs <= bound);
  assert.equal(receipt.observed.length, count);
}
assert.equal(
  new Set(initial.observed.map((row) => row.instanceId)).size,
  count,
);
assert.ok(
  results[0].mainWorkerClaims.every((claim) =>
    initial.observed.some((node) => node.instanceId === claim.workerId),
  ),
);
assert.equal(
  initial.observed[0].instanceId !== rejoined.observed[0].instanceId,
  true,
);
assert.equal(
  unavailable.observed.every((row) => row.status === 503),
  true,
);
assert.deepEqual(
  unavailable.observed.map((row) => row.instanceId),
  recovered.observed.map((row) => row.instanceId),
);
assert.equal((await read("graceful-state.json")).ExitCode, 0);
assert.equal((await read("kill-state.json")).ExitCode, 137);
if (count === 2) {
  const workers = await read("profile-workers.json");
  assert.equal(workers.status, "passed");
  assert.equal(
    new Set(workers.identities.map((identity) => identity.processId)).size,
    2,
  );
  assert.equal(
    new Set(workers.identities.map((identity) => identity.backendId)).size,
    2,
  );
  assert.equal(workers.accountLeaseMs, 120000);
  assert.equal(workers.mailLeaseMs, 30000);
  assert.equal(
    workers.accountTakeoverMs <= 190000 && workers.mailTakeoverMs <= 75000,
    true,
  );
}
for (const phase of ["graceful-ingress", "kill-ingress"]) {
  const receipt = await read(`${phase}.json`);
  assert.equal(
    receipt.elapsedMs <= receipt.boundMs && receipt.boundMs === 8000,
    true,
  );
}
const runtime = results[0].identity;
assert.equal(
  results.every(
    (result) => JSON.stringify(result.identity) === JSON.stringify(runtime),
  ),
  true,
);
const nodes = ["entryway", ...(count === 2 ? ["entryway-replica"] : [])];
if (count === 2) {
  // One OAuth sign-in alternated nodes A, B, A, B, each served by that node.
  const { steps } = results[phases.indexOf("cross-node-signin")];
  assert.deepEqual(
    steps.map((step) => step.node),
    ["entryway", "entryway-replica", "entryway", "entryway-replica"],
  );
  for (const step of steps) {
    assert.ok(step.responses > 0);
    assert.equal(
      step.instanceId,
      initial.observed[nodes.indexOf(step.node)].instanceId,
    );
  }
}
// The request loop through the shipped ingress (two-node profile only) against
// the accepted failover bounds, measured from the runner's recorded triggers.
async function evaluateShippedIngress() {
  const lines = async (file) =>
    (await readFile(`${directory}/${file}`, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const requests = await lines("shipped-ingress-requests.jsonl");
  const at = Object.fromEntries(
    (await lines("shipped-ingress-triggers.jsonl")).map(({ name, t }) => [
      name,
      t,
    ]),
  );
  const between = (from, to) => requests.filter(({ t }) => t > from && t <= to);
  const failed = ({ status }) => status === 0 || status >= 500;
  const [stopped, survivor] = initial.observed.map((row) => row.instanceId);
  const restarted = [
    rejoined.observed[0].instanceId,
    (await read("readiness-kill-rejoin.json")).observed[0].instanceId,
  ];
  // From 8 s after a stop or kill until the next fault, every response
  // succeeds and comes from the survivor or from the process that replaced the
  // lost one; the lost process never answers again. A stage may rejoin before
  // 8 s, so the window runs to the next fault rather than to the rejoin.
  const settled = (from, to, allowed) => {
    const window = between(from + 8000, to);
    return (
      window.length > 0 &&
      window.every((row) => !failed(row) && allowed.includes(row.instance))
    );
  };
  const within10s = (from, match) => between(from, from + 10_000).some(match);
  // While the database is down, a request through the ingress either reaches a
  // node (200, or that node's own 503) or gets the ingress's documented 503
  // with Retry-After: 2; it never fails to connect or gets 502 or 504. Once the
  // ingress has refused on its own, no node's 503 follows. The outage is
  // shorter than Caddy's retry window, so an ingress refusal is not required.
  const databaseOutage = (outage) => {
    const refused = outage.findIndex((row) => row.instance === null);
    return (
      outage.every((row) => row.status === 200 || row.status === 503) &&
      outage.every(
        (row) =>
          row.instance !== null ||
          (row.status === 503 && row.retryAfter === "2"),
      ) &&
      (refused < 0 ||
        outage
          .slice(refused)
          .every((row) => row.status !== 503 || row.instance === null))
    );
  };
  const graceful = between(at["graceful-stop"], at["graceful-rejoin"]);
  const bounds = {
    // The loop probes /_readyz, which returns 503 without Retry-After while
    // draining; an ingress refusal (no instance header) still requires Retry-After.
    gracefulStop:
      graceful.every((row) =>
        row.status === 503
          ? row.instance === stopped || row.retryAfter !== null
          : ![0, 502, 504].includes(row.status),
      ) && settled(at["graceful-stop"], at.kill, [survivor, restarted[0]]),
    kill:
      between(at.kill, at["kill-rejoin"]).filter(failed).length <= 1 &&
      settled(at.kill, at["database-stop"], [survivor, restarted[1]]),
    // The loop is sequential, so the record is already in send order.
    databaseOutage: databaseOutage(
      requests.filter(
        ({ sent }) =>
          sent >= at["database-stop"] && sent < at["database-start"],
      ),
    ),
    rejoin:
      within10s(
        at["graceful-rejoin"],
        (row) => row.status === 200 && row.instance === restarted[0],
      ) &&
      within10s(
        at["kill-rejoin"],
        (row) => row.status === 200 && row.instance === restarted[1],
      ) &&
      within10s(at["database-start"], (row) => row.status === 200),
  };
  const instances = [
    ...new Set(requests.map((row) => row.instance).filter(Boolean)),
  ];
  assert.deepEqual(
    new Set(between(0, at["graceful-stop"]).map((row) => row.instance)),
    new Set([stopped, survivor]),
  );
  assert.deepEqual(instances.slice(2), restarted);
  assert.deepEqual(bounds, {
    gracefulStop: true,
    kill: true,
    databaseOutage: true,
    rejoin: true,
  });
  return { requests: requests.length, instances, bounds };
}
const shippedIngress = count === 2 ? await evaluateShippedIngress() : undefined;
const appIdentities = await Promise.all(
  nodes.map((node) => read(`profile-${node}-identity.json`)),
);
const containers = await Promise.all(
  nodes.map((node) => read(`${node}-container.json`)),
);
assert.equal(new Set(containers.map((node) => node.hostProcessId)).size, count);
assert.equal(new Set(containers.map((node) => node.containerId)).size, count);
for (const [index, identity] of appIdentities.entries()) {
  assert.deepEqual(identity.identity, runtime);
  assert.equal(identity.backend, backend);
  assert.equal(identity.mode, mode);
  assert.equal(identity.instanceId, initial.observed[index].instanceId);
  assert.equal(
    identity.configurationSha256,
    appIdentities[0].configurationSha256,
  );
  assert.equal(identity.packageLockSha256, appIdentities[0].packageLockSha256);
  assert.deepEqual(containers[index].command, ["node", "dist/src/main.mjs"]);
  assert.ok(containers[index].hostProcessId > 0);
}
await writeFile(
  `${directory}/resilience-profile.json`,
  JSON.stringify(
    {
      status: "passed",
      profile,
      configuration,
      phases,
      processes: initial.observed,
      runtime,
      appIdentities: appIdentities.map(({ identity, ...value }) => value),
      containers,
      commands,
      shippedIngress,
      knownLimits: [
        "consumer-owned deterministic traffic selection",
        "SQLite refusal uses controlled schema unavailability",
        "SMTP delivery does not claim exactly once",
      ],
    },
    null,
    2,
  ),
);
console.log(
  `PASS ${profile}: ${count} observed independent process(es), complete named phases`,
);

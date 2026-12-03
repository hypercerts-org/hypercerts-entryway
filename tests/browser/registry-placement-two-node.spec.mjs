import { test, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadConfig } from "../../dist/src/config.mjs";
import { openSandboxDatabase } from "../support/sandbox-registry.mjs";
import {
  accountLabel,
  expectNoRepositoryForHandle,
  expectPlcHost,
  hostsHolding,
  prepareXrpcSignup,
} from "../support/helpers/registry-gates.mjs";
import { lifecycleBody, uniqueKey } from "../support/registry-admin.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

// Concurrent placement on the two-node PostgreSQL profile, run by
// `./tests/local.sh fresh-group registry-placement-two-node`. Local
// acceptance only, not a CI gate. Every request names its node with
// `x-profile-node` and carries a unique `x-profile-stage` tag; afterwards the
// ingress receipts must show each tagged request pinned to the node it named,
// answered by that node's own instance. Which host took each account is read
// from the PDSs, the PLC and the authority database (read-only; ids, hosts and
// states only). Stale health is not exercised here: it is the two-connection
// contract "every node refuses a host whose health row is stale".
const nodeIds = ["entryway", "entryway-replica"];
const refused = { status: 409, error: "PdsLifecycleIneligible" };
const settled = ["dispatched"];
let access;
let config;
let db;
const tagsByNode = new Map(nodeIds.map((node) => [node, new Set()]));
const run = randomUUID().slice(0, 8);
let tagCount = 0;

/** Pinning headers for one request group, remembered for the receipt check. */
function pin(node) {
  const tag = `${run}-${++tagCount}`;
  tagsByNode.get(node).add(tag);
  return { "x-profile-node": node, "x-profile-stage": tag };
}

async function topology() {
  const response = await fetch(new URL("/__profile/nodes", config.issuer));
  expect(response.status, "profile topology").toBe(200);
  const { nodes } = await response.json();
  const instances = new Map(
    nodes.map(({ node, instanceId, ready }) => [node, { instanceId, ready }]),
  );
  for (const node of nodeIds)
    expect(instances.get(node)?.ready, node).toBe(true);
  expect(
    new Set([...instances.values()].map(({ instanceId }) => instanceId)).size,
  ).toBe(2);
  return instances;
}

/** Every tagged receipt is pinned and served by the node it named. */
async function expectPinnedToNodes(instances) {
  const response = await fetch(new URL("/__profile/receipts", config.issuer));
  expect(response.status, "profile receipts").toBe(200);
  const receipts = await response.json();
  const served = Object.fromEntries(nodeIds.map((node) => [node, 0]));
  for (const node of nodeIds) {
    const mine = receipts.filter(({ stage }) =>
      tagsByNode.get(node).has(stage),
    );
    for (const receipt of mine)
      expect(
        {
          pinned: receipt.pinned,
          node: receipt.node,
          instanceId: receipt.instanceId,
        },
        `${receipt.method} ${receipt.path}`,
      ).toEqual({
        pinned: true,
        node,
        instanceId: instances.get(node).instanceId,
      });
    served[node] = mine.length;
    expect(
      new Set(mine.map(({ stage }) => stage)).size,
      `${node}: every tagged group was served`,
    ).toBe(tagsByNode.get(node).size);
  }
  return served;
}

const reservations = async () =>
  (await db.read("pds_placement_reservations")).map((row) => ({
    id: row.id,
    operationId: row.operation_id,
    hostId: row.host_id,
    state: row.state,
    dispatched: row.first_attempt_id !== null,
  }));

async function newReservations(before) {
  const known = new Set(before.map(({ id }) => id));
  return (await reservations()).filter(({ id }) => !known.has(id));
}

const countBy = (rows, key) =>
  rows.reduce(
    (counts, row) => ({ ...counts, [row[key]]: (counts[row[key]] ?? 0) + 1 }),
    {},
  );

/** The admin API on a named node, with the registry's own request shapes. */
async function adminCall(node, method, path, body) {
  const response = await fetch(
    new URL(`/admin/pds-registry/${path}`, config.issuer),
    {
      method,
      headers: {
        ...pin(node),
        authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
    },
  );
  return { status: response.status, body: await response.json() };
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async () => {
  access = JSON.parse(readFileSync(process.env.INCOMING_ACCESS_PATH, "utf8"));
  assert.equal(access.project, process.env.INCOMING_PROJECT);
  const serviceConfig = await loadConfig();
  assert.equal(serviceConfig.database.backend, "postgresql");
  config = { ...(await readSandboxConfig()) };
  db = await openSandboxDatabase(serviceConfig.database);
  expect(config.pds.map(({ id }) => id)).toEqual(["pds1", "pds2"]);
});
test.afterAll(async () => {
  await db?.close();
});

test("concurrent signups on both nodes each get one reservation on the host they were given", async () => {
  const instances = await topology();
  const before = await reservations();
  // Node and explicit-host choice are crossed: each node serves both kinds.
  const plan = [
    { node: nodeIds[0], explicit: false },
    { node: nodeIds[1], explicit: true },
    { node: nodeIds[0], explicit: true },
    { node: nodeIds[1], explicit: false },
    { node: nodeIds[0], explicit: false },
    { node: nodeIds[1], explicit: true },
  ];
  const prepared = await Promise.all(
    plan.map(async (item, index) => ({
      ...item,
      signup: await prepareXrpcSignup(config, access, {
        label: accountLabel(`cp${index}`),
        headers: pin(item.node),
      }),
    })),
  );
  const outcomes = await Promise.all(
    prepared.map(({ signup, explicit }) =>
      signup.submit(explicit ? { pdsId: "pds2" } : {}),
    ),
  );
  for (const [index, outcome] of outcomes.entries()) {
    expect(
      { status: outcome.status, error: outcome.error },
      `signup ${index}`,
    ).toEqual({
      status: 200,
      error: null,
    });
    const host = plan[index].explicit ? "pds2" : "pds1";
    expect(
      await hostsHolding(config, outcome.body.did),
      `signup ${index}`,
    ).toEqual([host]);
    await expectPlcHost(config, access, outcome.body.did, host);
  }
  const added = await newReservations(before);
  expect(added.length, "one reservation per signup").toBe(6);
  expect(new Set(added.map(({ operationId }) => operationId)).size).toBe(6);
  expect(countBy(added, "hostId")).toEqual({ pds1: 3, pds2: 3 });
  expect(
    added.every(
      ({ state, dispatched }) => settled.includes(state) && dispatched,
    ),
  ).toBe(true);
  const operations = await db.read("authority_operations");
  for (const { operationId } of added)
    expect(
      operations.some(({ id }) => id === operationId),
      "reservation belongs to a recorded operation",
    ).toBe(true);
  const served = await expectPinnedToNodes(instances);
  expect(served[nodeIds[0]], "first node served its signups").toBeGreaterThan(
    0,
  );
  expect(served[nodeIds[1]], "second node served its signups").toBeGreaterThan(
    0,
  );
  console.log(
    `placement-concurrent signups=6 reservations=${added.length} hosts=${JSON.stringify(countBy(added, "hostId"))} served=${JSON.stringify(served)}`,
  );
});

test("a drain issued on one node while the other places signups leaves consistent outcomes", async () => {
  const instances = await topology();
  const before = await reservations();
  const [drainNode, placeNode] = nodeIds;
  const prepared = await Promise.all(
    Array.from({ length: 6 }, async (_, index) =>
      prepareXrpcSignup(config, access, {
        label: accountLabel(`dr${index}`),
        headers: pin(placeNode),
      }),
    ),
  );
  const shown = await adminCall(drainNode, "GET", "hosts/pds1");
  expect(shown.status, "show pds1").toBe(200);
  const commandKey = uniqueKey("drain", "pds1");
  const [drained, ...outcomes] = await Promise.all([
    adminCall(
      drainNode,
      "POST",
      "hosts/pds1/lifecycle",
      lifecycleBody(shown.body.host, "drain", commandKey),
    ),
    ...prepared.map((signup) => signup.submit()),
  ]);
  expect({ status: drained.status, lifecycle: drained.body.lifecycle }).toEqual(
    {
      status: 200,
      lifecycle: "draining",
    },
  );
  const events = (await db.read("pds_host_lifecycle_events")).filter(
    (event) => event.host_id === "pds1" && event.command_key === commandKey,
  );
  expect(events.length, "the drain is audited once").toBe(1);

  // Outcomes are not ordered by timestamp: database time is per transaction,
  // not commit order, so a drain and a placement are ordered by the lock that
  // tests/contracts/pds-lifecycle.test.mjs ("placement reserves once and
  // commits refusal before dispatch when host drains") exercises. This run
  // asserts only that every outcome is consistent.
  // Each signup either succeeded on a host or was refused for the drain.
  const succeeded = [];
  const turnedAway = [];
  for (const outcome of outcomes) {
    if (outcome.status === 200) succeeded.push(outcome);
    else {
      expect({ status: outcome.status, error: outcome.error }).toEqual(refused);
      turnedAway.push(outcome);
    }
  }
  const landed = { pds1: 0, pds2: 0 };
  for (const outcome of succeeded) {
    const holders = await hostsHolding(config, outcome.body.did);
    expect(holders.length, "exactly one host holds the account").toBe(1);
    await expectPlcHost(config, access, outcome.body.did, holders[0]);
    landed[holders[0]]++;
  }
  for (const outcome of turnedAway)
    await expectNoRepositoryForHandle(config, outcome.handle, ["pds1", "pds2"]);

  // Reservations: each success holds one dispatched reservation on its host;
  // a refusal left either none (turned away when reserving) or one refused
  // reservation that never dispatched; none is left half-finished.
  const added = await newReservations(before);
  const dispatched = added.filter(({ state }) => settled.includes(state));
  expect(dispatched.every(({ dispatched: sent }) => sent)).toBe(true);
  expect(countBy(dispatched, "hostId")).toEqual(
    Object.fromEntries(Object.entries(landed).filter(([, count]) => count)),
  );
  const refusedReservations = added.filter(
    ({ state }) => !settled.includes(state),
  );
  expect(
    refusedReservations.every(
      ({ state, dispatched: sent, hostId }) =>
        state === "refused" && !sent && hostId === "pds1",
    ),
  ).toBe(true);
  expect(refusedReservations.length).toBeLessThanOrEqual(turnedAway.length);
  expect(added.length).toBe(dispatched.length + refusedReservations.length);

  // After the drain returned, a signup on either node goes to the other host.
  const after = await prepareXrpcSignup(config, access, {
    label: accountLabel("drafter"),
    headers: pin(placeNode),
  });
  const placed = await after.submit();
  expect({ status: placed.status, error: placed.error }).toEqual({
    status: 200,
    error: null,
  });
  expect(await hostsHolding(config, placed.body.did)).toEqual(["pds2"]);
  const refusedAfter = await (
    await prepareXrpcSignup(config, access, {
      label: accountLabel("drexpl"),
      headers: pin(drainNode),
    })
  ).submit({ pdsId: "pds1" });
  expect({ status: refusedAfter.status, error: refusedAfter.error }).toEqual(
    refused,
  );

  await expectPinnedToNodes(instances);
  console.log(
    `placement-drain succeeded=${JSON.stringify(landed)} refused=${turnedAway.length} refusedReservations=${refusedReservations.length}`,
  );
});

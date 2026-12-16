import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const config = JSON.parse(await readFile("/config/bootstrap.json", "utf8"));
validateRegistryOrigin(config.issuer);
const auth = adminAuthorization(config.adminPassword);
const nodes = ["bootstrap-a", "bootstrap-b"];
const servingPhase = { phase: "registry-serving", generation: 2 };
// Holds only instance IDs, digests, generations and key IDs; never a
// credential, token, address or response body.
const statePath = "/app/artifacts/registry-skew-state.json";

const request = async (
  node,
  path,
  body,
  authorization = auth,
  timeoutMs = 5000,
) => {
  const response = await registryRequest(config.issuer, path, {
    method: body ? "POST" : "GET",
    headers: {
      "x-bootstrap-node": node,
      ...(authorization ? { authorization } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { status: response.status, body: data };
};

const ready = async (node) => {
  const response = await request(node, "/_ready");
  assert.equal(response.status, 200);
  return response.body;
};
const withoutIdentity = ({ digest: _digest, authority: _authority, ...rest }) =>
  rest;
const readState = async () => JSON.parse(await readFile(statePath, "utf8"));
// Replaces the whole file; a phase that adds to earlier state spreads it.
const writeState = (value) => writeFile(statePath, JSON.stringify(value));

const expectStale = async (node) => {
  assert.equal(
    (await request(node, "/_health")).body.role,
    "registry-bootstrap",
  );
  assert.equal((await request(node, "/_readyz")).status, 503);
  assert.equal((await request(node, "/login")).status, 404);
};
const expectServing = async (node) => {
  assert.equal((await request(node, "/_health")).body.role, "entryway");
  assert.equal((await request(node, "/_readyz")).status, 200);
  assert.equal((await request(node, "/login")).status, 200);
};

const phase = process.argv[2];
if (phase === "activation-stale") {
  const views = {};
  for (const node of nodes) {
    await expectStale(node);
    const body = await ready(node);
    assert.equal(body.fingerprint.authority, "bootstrap");
    assert.deepEqual(body.authorityPhase, servingPhase);
    assert.deepEqual(Object.keys(body), [
      "instance",
      "fingerprint",
      "authorityPhase",
    ]);
    assert.deepEqual(
      (await request(node, "/admin/pds-registry/phase")).body,
      servingPhase,
    );
    views[node] = body;
  }
  const [a, b] = nodes.map((node) => views[node]);
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  assert.notEqual(a.instance.instanceId, b.instance.instanceId);
  assert.equal(
    (
      await request("bootstrap-b", "/admin/pds-registry/activate", {
        expectedGeneration: 1,
        commandKey: "again",
      })
    ).status,
    409,
  );
  await writeState({
    stale: { a: a.instance.instanceId, b: b.instance.instanceId },
    staleDigest: a.fingerprint.digest,
  });
  console.log(
    "skew: both nodes stale after activation, reporting their own bootstrap application and the shared serving phase",
  );
} else if (phase === "activation-one-restarted") {
  const state = await readState();
  await expectServing("bootstrap-a");
  const a = await ready("bootstrap-a");
  assert.equal(a.fingerprint.authority, "registry-serving");
  assert.equal(a.authorityPhase.phase, "registry-serving");
  assert.equal(a.status, "ready");
  assert.notEqual(a.instance.instanceId, state.stale.a);
  await expectStale("bootstrap-b");
  const b = await ready("bootstrap-b");
  assert.equal(b.fingerprint.authority, "bootstrap");
  assert.equal(b.authorityPhase.phase, "registry-serving");
  assert.equal(b.instance.instanceId, state.stale.b);
  assert.equal(b.fingerprint.digest, state.staleDigest);
  assert.deepEqual(
    withoutIdentity(a.fingerprint),
    withoutIdentity(b.fingerprint),
  );
  assert.notEqual(a.fingerprint.digest, b.fingerprint.digest);
  console.log(
    "skew: one node restarted; the nodes differ only in the application they mounted",
  );
} else if (phase === "activation-converged") {
  const state = await readState();
  const views = [];
  for (const node of nodes) {
    await expectServing(node);
    const body = await ready(node);
    assert.equal(body.fingerprint.authority, "registry-serving");
    assert.equal(body.authorityPhase.phase, "registry-serving");
    views.push(body);
  }
  const [a, b] = views;
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  assert.notEqual(a.fingerprint.digest, state.staleDigest);
  assert.notEqual(b.instance.instanceId, state.stale.b);
  await writeState({ ...state, servingDigest: a.fingerprint.digest });
  console.log("skew: both nodes restarted; fingerprints agree again");
} else throw new Error("InvalidTestPhase");

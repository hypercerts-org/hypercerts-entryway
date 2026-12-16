import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

const host = "pds-serving";
const hostPath = `/admin/pds-registry/hosts/${host}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const policy = async (node) => {
  const response = await request(node, `${hostPath}/policy`);
  assert.equal(response.status, 200);
  return response.body;
};
const check = (node) =>
  request(node, `${hostPath}/check`, { expectedRevision: 1 }, auth, 60_000);
const show = async (node) => {
  const response = await request(node, hostPath);
  assert.equal(response.status, 200);
  return response.body;
};
const sampling = async (node, expected) => {
  const before = (await show(node)).health?.observedAt;
  await sleep(3000);
  const after = (await show(node)).health?.observedAt;
  if (expected) assert.ok(after > before);
  else assert.equal(after, before);
};
const awaitHealthy = async (node) => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { health } = await show(node);
    if (health?.state === "healthy" && health.fresh) return;
    await sleep(250);
  }
  throw new Error("HealthDidNotRecover");
};
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// The two fleet addresses stay in local variables: never in the state file, a
// log line or an assertion message.
const fleets = async () => ({
  old: JSON.parse(
    await readFile("/config/bootstrap-health-contacts.json", "utf8"),
  ).fleet,
  changed: JSON.parse(
    await readFile("/config/skew-health-contacts-changed.json", "utf8"),
  ).fleet,
});
const subjects = {
  opened: "Entryway PDS health incident",
  recovered: "Entryway PDS health recovered",
};
const mailCount = async (recipient, subject) => {
  const search = new URL("/api/v1/search", process.env.MAILPIT_URL);
  search.searchParams.set("query", `to:${recipient}`);
  const response = await fetch(search);
  const data = await response.json();
  return data.messages.filter((message) => message.Subject === subject).length;
};
const counts = async () => {
  const addresses = await fleets();
  const result = {};
  for (const key of Object.keys(subjects)) {
    result[key] = {};
    for (const side of ["old", "changed"])
      result[key][side] = await mailCount(addresses[side], subjects[key]);
  }
  return result;
};
// Differences from the recorded baseline, never absolute counts.
const deltas = async (key, baseline) => {
  const addresses = await fleets();
  const result = {};
  for (const side of ["old", "changed"])
    result[side] =
      (await mailCount(addresses[side], subjects[key])) - baseline[key][side];
  return result;
};
const awaitDelta = async (key, expected) => {
  const { mailBaseline } = await readState();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const got = await deltas(key, mailBaseline);
    if (got.old > expected.old || got.changed > expected.changed)
      throw new Error(
        `DuplicateHealthMail ${key} old=${got.old} changed=${got.changed}`,
      );
    if (got.old === expected.old && got.changed === expected.changed) return;
    await sleep(250);
  }
  throw new Error(`HealthMailMissing ${key}`);
};
const closedIncident = async (node) => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { incident } = await show(node);
    if (incident?.state !== "open") return;
    await sleep(250);
  }
  throw new Error("IncidentDidNotClose");
};
const verifierOnly = ({ digest: _d, authority: _a, verifier: _v, ...rest }) =>
  rest;
const contactsOnly = ({
  digest: _d,
  authority: _a,
  healthContacts: _h,
  ...rest
}) => rest;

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
} else if (phase === "policy-added-skewed") {
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.notEqual(a.fingerprint.verifier.digest, b.fingerprint.verifier.digest);
  assert.notEqual(
    a.fingerprint.verifier.targetsDigest,
    b.fingerprint.verifier.targetsDigest,
  );
  assert.equal(
    a.fingerprint.verifier.caDigest,
    b.fingerprint.verifier.caDigest,
  );
  assert.equal(
    b.fingerprint.verifier.origins,
    a.fingerprint.verifier.origins + 1,
  );
  assert.deepEqual(verifierOnly(a.fingerprint), verifierOnly(b.fingerprint));
  assert.notEqual(a.fingerprint.digest, b.fingerprint.digest);
  const pa = await policy("bootstrap-a");
  const pb = await policy("bootstrap-b");
  const fingerprints = new Set([
    pa.current.fingerprint,
    pa.intended.fingerprint,
    pb.current.fingerprint,
    pb.intended.fingerprint,
  ]);
  assert.equal(fingerprints.size, 1);
  assert.equal(pa.current.generation, pb.current.generation);
  const checked = await check("bootstrap-b");
  assert.equal(checked.status, 200);
  assert.equal(checked.body.outbound.last.reason, "ok");
  const shown = await show("bootstrap-a");
  assert.equal(shown.health.state, "healthy");
  assert.equal(shown.health.fresh, true);
  assert.equal(shown.host.lifecycle, "enabled");
  await writeState({
    ...(await readState()),
    g0: pa.current.generation,
  });
  console.log(
    "skew: added origin; digests differ but the existing host's policy is unchanged on both nodes",
  );
} else if (phase === "policy-added-converged") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  assert.notEqual(a.fingerprint.digest, state.servingDigest);
  for (const node of nodes) {
    const p = await policy(node);
    assert.equal(p.current.generation, state.g0);
    assert.equal(p.intended.fingerprint, p.current.fingerprint);
  }
  await sampling("bootstrap-a", true);
  console.log("skew: added origin on both nodes; policy generation unchanged");
} else if (phase === "policy-changed-skewed") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.notEqual(a.fingerprint.verifier.digest, b.fingerprint.verifier.digest);
  const pa = await policy("bootstrap-a");
  const pb = await policy("bootstrap-b");
  assert.equal(pa.intended.fingerprint, pa.current.fingerprint);
  assert.notEqual(pb.intended.fingerprint, pb.current.fingerprint);
  assert.deepEqual(pa.current, pb.current);
  assert.equal(pa.current.generation, state.g0);
  const upgraded = await check("bootstrap-b");
  assert.equal(upgraded.status, 409);
  assert.equal(upgraded.body.error, "OperationConflict");
  const lagging = await check("bootstrap-a");
  assert.equal(lagging.status, 200);
  assert.equal(lagging.body.outbound.last.reason, "ok");
  const refused = await request("bootstrap-a", `${hostPath}/policy`, {
    revision: 1,
    expectedGeneration: state.g0,
    fingerprint: pb.intended.fingerprint,
  });
  assert.equal(refused.status, 409);
  assert.equal((await policy("bootstrap-a")).current.generation, state.g0);
  await sampling("bootstrap-a", true);
  const shown = await show("bootstrap-a");
  assert.equal(shown.health.state, "healthy");
  assert.equal(shown.health.fresh, true);
  await writeState({
    ...state,
    changedFingerprint: pb.intended.fingerprint,
  });
  console.log(
    "skew: changed address list; the upgraded node refuses checks, the lagging node refuses the new fingerprint and keeps monitoring",
  );
} else if (phase === "policy-changed-converged") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  for (const node of nodes) {
    const p = await policy(node);
    assert.equal(p.intended.fingerprint, state.changedFingerprint);
    assert.equal(p.current.generation, state.g0);
    assert.notEqual(p.current.fingerprint, p.intended.fingerprint);
    assert.equal((await check(node)).status, 409);
  }
  await sampling("bootstrap-a", false);
  const shown = await show("bootstrap-a");
  await writeState({
    ...state,
    unsampledSince: shown.health.observedAt,
    incidentMarker: sha256(JSON.stringify(shown.incident ?? null)),
  });
  console.log(
    "skew: changed address list on both nodes; checks refused and monitoring paused until the policy transition",
  );
} else if (phase === "policy-reauthorized") {
  const state = await readState();
  const transitioned = await request("bootstrap-a", `${hostPath}/policy`, {
    revision: 1,
    expectedGeneration: state.g0,
    fingerprint: state.changedFingerprint,
  });
  assert.equal(transitioned.status, 200);
  assert.equal(transitioned.body.policy.generation, state.g0 + 1);
  const checked = await check("bootstrap-b");
  assert.equal(checked.status, 200);
  assert.equal(checked.body.outbound.last.reason, "ok");
  const reauthorized = await request("bootstrap-a", `${hostPath}/reauthorize`, {
    revision: 1,
    policyGeneration: state.g0 + 1,
    receiptId: checked.body.outbound.last.receiptId,
    idempotencyKey: "reauthorize-skew",
  });
  assert.equal(reauthorized.status, 200);
  // Observe the unsampled window: the sweep opens a monitoring-stale
  // incident after 45 seconds without a sample.
  let firstSample;
  const sampleDeadline = Date.now() + 20_000;
  while (Date.now() < sampleDeadline) {
    const observedAt = (await show("bootstrap-a")).health?.observedAt;
    if (typeof observedAt === "number" && observedAt !== state.unsampledSince) {
      firstSample = observedAt;
      break;
    }
    await sleep(250);
  }
  assert.equal(typeof firstSample, "number");
  const unsampledMs = firstSample - state.unsampledSince;
  const staleIncident =
    sha256(JSON.stringify((await show("bootstrap-a")).incident ?? null)) !==
    state.incidentMarker
      ? "opened"
      : "none";
  await awaitHealthy("bootstrap-a");
  await sampling("bootstrap-b", true);
  const shown = await show("bootstrap-b");
  assert.equal(shown.host.lifecycle, "enabled");
  assert.equal(shown.host.association, "associated");
  assert.equal(shown.host.activeRevision, 1);
  for (const node of nodes) {
    const p = await policy(node);
    assert.equal(p.intended.fingerprint, p.current.fingerprint);
    assert.equal(p.current.generation, state.g0 + 1);
  }
  await closedIncident("bootstrap-a");
  const a = await ready("bootstrap-a");
  await writeState({ ...state, servingDigest: a.fingerprint.digest });
  console.log(
    `skew: policy, check and reauthorize restored the host; unsampledMs=${unsampledMs} stale-incident=${staleIncident}`,
  );
} else if (phase === "contacts-skewed") {
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.notEqual(
    a.fingerprint.healthContacts.digest,
    b.fingerprint.healthContacts.digest,
  );
  assert.deepEqual(contactsOnly(a.fingerprint), contactsOnly(b.fingerprint));
  const addresses = await fleets();
  const visible = JSON.stringify(a) + JSON.stringify(b);
  assert.ok(!visible.includes(addresses.old));
  assert.ok(!visible.includes(addresses.changed));
  const shown = await show("bootstrap-a");
  assert.equal(shown.health.state, "healthy");
  assert.equal(shown.health.fresh, true);
  assert.notEqual(shown.incident?.state, "open");
  // Wait for the counts to stop moving so a late notice of an earlier incident
  // cannot arrive after the baseline.
  let previous = JSON.stringify(await counts());
  let stable;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await sleep(2000);
    const current = JSON.stringify(await counts());
    if (current === previous) {
      stable = JSON.parse(current);
      break;
    }
    previous = current;
  }
  assert.ok(stable, "MailBaselineNotStable");
  await writeState({
    ...(await readState()),
    mailBaseline: stable,
    changedContactsDigest: b.fingerprint.healthContacts.digest,
  });
  console.log("skew: contacts differ between nodes as digests only");
} else if (phase === "contacts-skewed-incident") {
  const state = await readState();
  let noticeSide;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !noticeSide) {
    const got = await deltas("opened", state.mailBaseline);
    const total = got.old + got.changed;
    if (total > 1)
      throw new Error(
        `DuplicateHealthMail opened old=${got.old} changed=${got.changed}`,
      );
    if (total === 1) noticeSide = got.old === 1 ? "old" : "changed";
    else await sleep(250);
  }
  if (!noticeSide) throw new Error("HealthMailMissing opened");
  assert.equal((await show("bootstrap-a")).incident.state, "open");
  await writeState({ ...state, noticeSide });
  console.log(
    `skew: one incident, one notice, to the ${noticeSide} contact of the node that recorded it`,
  );
} else if (phase === "contacts-skewed-recovered") {
  const state = await readState();
  await awaitHealthy("bootstrap-a");
  await awaitDelta("recovered", {
    old: state.noticeSide === "old" ? 1 : 0,
    changed: state.noticeSide === "changed" ? 1 : 0,
  });
  assert.equal((await show("bootstrap-a")).incident.state, "closed");
  console.log(
    `skew: recovery notice went to the ${state.noticeSide} contact recorded at opening`,
  );
} else if (phase === "contacts-converged") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  for (const body of [a, b])
    assert.equal(
      body.fingerprint.healthContacts.digest,
      state.changedContactsDigest,
    );
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  assert.notEqual(a.fingerprint.digest, state.servingDigest);
  const shown = await show("bootstrap-b");
  assert.equal(shown.health.state, "healthy");
  assert.equal(shown.health.fresh, true);
  assert.notEqual(shown.incident?.state, "open");
  console.log("skew: both nodes run the changed contacts");
} else if (phase === "contacts-converged-incident") {
  const { noticeSide } = await readState();
  await awaitDelta("opened", {
    old: noticeSide === "old" ? 1 : 0,
    changed: noticeSide === "changed" ? 2 : 1,
  });
  console.log("skew: after convergence only the changed contact was notified");
} else if (phase === "contacts-converged-recovered") {
  const state = await readState();
  await awaitHealthy("bootstrap-a");
  await awaitHealthy("bootstrap-b");
  await awaitDelta("recovered", {
    old: state.noticeSide === "old" ? 1 : 0,
    changed: state.noticeSide === "changed" ? 2 : 1,
  });
  const shown = await show("bootstrap-b");
  assert.equal(shown.incident.state, "closed");
  assert.equal(shown.host.lifecycle, "enabled");
  const a = await ready("bootstrap-a");
  await writeState({ ...state, servingDigest: a.fingerprint.digest });
  console.log("skew: recovery after convergence went to the changed contact");
} else throw new Error("InvalidTestPhase");

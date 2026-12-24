import {
  adminAuthorization,
  registryRequest,
  validateRegistryOrigin,
} from "./registry-http.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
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

const ready = async (node, expectedStatus = 200) => {
  const response = await request(node, "/_ready");
  assert.equal(response.status, expectedStatus);
  return response.body;
};
const withoutIdentity = ({ digest: _digest, authority: _authority, ...rest }) =>
  rest;
const readState = async () => JSON.parse(await readFile(statePath, "utf8"));
// Replaces the whole file; a phase that adds to earlier state spreads it.
const writeState = (value) => writeFile(statePath, JSON.stringify(value));

const host = "pds-serving";
const xrpc = (name) => `/xrpc/org.hypercerts.entryway.admin.${name}`;
const policyPath = `${xrpc("getPdsPolicy")}?hostId=${host}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const policy = async (node) => {
  const response = await request(node, policyPath);
  assert.equal(response.status, 200);
  return response.body;
};
const check = (node) =>
  request(
    node,
    xrpc("checkPdsHost"),
    { hostId: host, expectedRevision: 1 },
    auth,
    60_000,
  );
const show = async (node) => {
  const response = await request(node, `${xrpc("getPdsHost")}?hostId=${host}`);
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
const keyStatus = async (node) => {
  const response = await request(node, xrpc("getKeyringStatus"));
  assert.equal(response.status, 200);
  return response.body;
};
const rewrap = (node, activeKeyId) =>
  request(node, xrpc("rewrapKeyring"), { activeKeyId }, auth, 150_000);
const readyz = (node) => request(node, "/_readyz", undefined, null);
const ascending = (a, b) => Number(a > b) - Number(a < b);
const sorted = (...ids) => [...ids].sort(ascending);
const withoutKeyring = ({
  digest: _digest,
  authority: _authority,
  keyring: _keyring,
  ...rest
}) => rest;
const keyringOf = (fingerprint) => fingerprint.keyring;
const finalKeyring = (state) => ({
  activeKeyId: state.newKey,
  keyIds: [state.newKey],
  keyChecks: { [state.newKey]: state.newKeyCheck },
});
const expectCheckOk = async (node) => {
  const result = await check(node);
  assert.equal(result.status, 200);
  assert.equal(result.body.outbound.last.reason, "ok");
};
const expectReadyz = async (node, status) => {
  assert.equal((await readyz(node)).status, status);
};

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
    const body = await ready(node, 503);
    assert.equal(body.status, "unavailable");
    assert.equal(body.reason, "bootstrap-inactive");
    assert.equal(body.fingerprint.authority, "bootstrap");
    assert.deepEqual(body.authorityPhase, servingPhase);
    assert.deepEqual(Object.keys(body), [
      "status",
      "reason",
      "dependencies",
      "instance",
      "fingerprint",
      "authorityPhase",
    ]);
    assert.deepEqual(
      (await request(node, xrpc("getAuthorityPhase"))).body,
      servingPhase,
    );
    views[node] = body;
  }
  const [a, b] = nodes.map((node) => views[node]);
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  assert.notEqual(a.instance.instanceId, b.instance.instanceId);
  assert.equal(
    (
      await request("bootstrap-b", xrpc("activateAuthority"), {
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
  const b = await ready("bootstrap-b", 503);
  assert.equal(b.status, "unavailable");
  assert.equal(b.reason, "bootstrap-inactive");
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
  const refused = await request("bootstrap-a", xrpc("transitionPdsPolicy"), {
    hostId: host,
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
  const transitioned = await request(
    "bootstrap-a",
    xrpc("transitionPdsPolicy"),
    {
      hostId: host,
      revision: 1,
      expectedGeneration: state.g0,
      fingerprint: state.changedFingerprint,
    },
  );
  assert.equal(transitioned.status, 200);
  assert.equal(transitioned.body.policy.generation, state.g0 + 1);
  const checked = await check("bootstrap-b");
  assert.equal(checked.status, 200);
  assert.equal(checked.body.outbound.last.reason, "ok");
  const reauthorized = await request(
    "bootstrap-a",
    xrpc("reauthorizePdsHost"),
    {
      hostId: host,
      revision: 1,
      policyGeneration: state.g0 + 1,
      receiptId: checked.body.outbound.last.receiptId,
      idempotencyKey: "reauthorize-skew",
    },
  );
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
} else if (phase === "keyring-added-skewed") {
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  const oldKey = a.fingerprint.keyring.activeKeyId;
  const newKey = b.fingerprint.keyring.activeKeyId;
  assert.notEqual(oldKey, newKey);
  assert.deepEqual(a.fingerprint.keyring.keyIds, [oldKey]);
  assert.deepEqual(b.fingerprint.keyring.keyIds, sorted(oldKey, newKey));
  assert.deepEqual(
    withoutKeyring(a.fingerprint),
    withoutKeyring(b.fingerprint),
  );
  assert.notEqual(a.fingerprint.digest, b.fingerprint.digest);
  const checks = b.fingerprint.keyring.keyChecks;
  assert.equal(a.fingerprint.keyring.keyChecks[oldKey], checks[oldKey]);
  assert.deepEqual(sorted(...Object.keys(checks)), sorted(oldKey, newKey));
  for (const value of Object.values(checks))
    assert.match(value, /^[0-9a-f]{12}$/);
  const statusA = await keyStatus("bootstrap-a");
  const statusB = await keyStatus("bootstrap-b");
  assert.equal(statusA.activeKeyId, oldKey);
  assert.equal(statusB.activeKeyId, newKey);
  for (const status of [statusA, statusB]) {
    assert.deepEqual(status.referencedKeyIds, [oldKey]);
    assert.equal(status.ready, true);
    assert.equal(status.missingCount, 0);
  }
  const refused = await rewrap("bootstrap-a", newKey);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "PdsRegistryKeyringMismatch");
  assert.deepEqual((await keyStatus("bootstrap-b")).referencedKeyIds, [oldKey]);
  await expectCheckOk("bootstrap-a");
  await expectCheckOk("bootstrap-b");
  await expectReadyz("bootstrap-a", 200);
  await expectReadyz("bootstrap-b", 200);
  await writeState({
    ...(await readState()),
    oldKey,
    newKey,
    oldKeyCheck: checks[oldKey],
    newKeyCheck: checks[newKey],
  });
  console.log(
    "skew: an older keyring alone neither rewraps nor withdraws a node",
  );
} else if (phase === "keyring-lagging-withdrawn") {
  const state = await readState();
  const { oldKey, newKey } = state;
  const pds = JSON.parse(
    await readFile("/config/outbound-pds1.json", "utf8"),
  ).pds;
  const second = pds.find((item) => item.id === "pds2");
  const staged = await request("bootstrap-b", xrpc("stagePdsHost"), {
    host: {
      hostId: "pds-second",
      serviceDid: second.did,
      publicUrl: second.url,
      internalUrl: second.url,
      order: 2,
    },
    credentials: {
      outboundPassword: second.adminPassword,
      inboundToken: randomBytes(32).toString("base64url"),
    },
    expectedRevision: 0,
    idempotencyKey: "stage-ahead",
  });
  const stagedAt = Date.now();
  assert.equal(staged.status, 200);
  const afterStage = await keyStatus("bootstrap-b");
  assert.deepEqual(afterStage.referencedKeyIds, sorted(oldKey, newKey));
  assert.equal(afterStage.ready, true);
  const deadline = stagedAt + 15_000;
  let withdrawn;
  while (!withdrawn) {
    const answer = await readyz("bootstrap-a");
    if (answer.status === 503 && answer.body?.status === "unavailable") {
      withdrawn = answer.body;
      break;
    }
    if (Date.now() >= deadline) throw new Error("LaggingNodeStillReady");
    await sleep(250);
  }
  const withdrawnAfterMs = Date.now() - stagedAt;
  const health = await request("bootstrap-a", "/_health", undefined, null);
  assert.equal(health.status, 200);
  assert.equal(health.body.role, "entryway");
  assert.equal((await request("bootstrap-a", "/_ready")).status, 503);
  const refused = await check("bootstrap-a");
  assert.equal(refused.status, 503);
  assert.equal(refused.body.error, "ServiceUnavailable");
  console.log("lagging-node=withdrawn readyz=503");
  await expectReadyz("bootstrap-b", 200);
  await expectCheckOk("bootstrap-b");
  const rewrapped = await rewrap("bootstrap-b", newKey);
  assert.equal(rewrapped.status, 200);
  assert.equal(rewrapped.body.conflicts, 0);
  assert.ok(rewrapped.body.rewrapped >= 1);
  const after = await keyStatus("bootstrap-b");
  assert.deepEqual(after.referencedKeyIds, [newKey]);
  assert.equal(after.ready, true);
  await expectReadyz("bootstrap-a", 503);
  await writeState({ ...state, withdrawn: withdrawn.instanceId });
  console.log(
    `skew: lagging node withdrew itself, other node rewrapped withdrawnAfterMs=${withdrawnAfterMs}`,
  );
} else if (phase === "keyring-added-converged") {
  const state = await readState();
  const expected = {
    activeKeyId: state.newKey,
    keyIds: sorted(state.oldKey, state.newKey),
    keyChecks: {
      [state.oldKey]: state.oldKeyCheck,
      [state.newKey]: state.newKeyCheck,
    },
  };
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.deepEqual(keyringOf(a.fingerprint), expected);
  assert.deepEqual(keyringOf(b.fingerprint), expected);
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  const back = await readyz("bootstrap-a");
  assert.equal(back.status, 200);
  assert.notEqual(back.body.instanceId, state.withdrawn);
  const again = await rewrap("bootstrap-a", state.newKey);
  assert.equal(again.status, 200);
  assert.equal(again.body.rewrapped, 0);
  assert.equal(again.body.conflicts, 0);
  for (const node of nodes) {
    const status = await keyStatus(node);
    assert.deepEqual(status.referencedKeyIds, [state.newKey]);
    assert.equal(status.ready, true);
    assert.equal(status.missingCount, 0);
  }
  await expectCheckOk("bootstrap-a");
  console.log(
    "skew: restarted node is back and a repeated rewrap changes nothing",
  );
} else if (phase === "keyring-retired-skewed") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.deepEqual(keyringOf(b.fingerprint), finalKeyring(state));
  assert.deepEqual(
    a.fingerprint.keyring.keyIds,
    sorted(state.oldKey, state.newKey),
  );
  assert.notEqual(a.fingerprint.digest, b.fingerprint.digest);
  assert.equal(
    a.fingerprint.keyring.activeKeyId,
    b.fingerprint.keyring.activeKeyId,
  );
  for (const node of nodes) {
    await expectCheckOk(node);
    assert.equal((await keyStatus(node)).ready, true);
    await expectReadyz(node, 200);
  }
  console.log("skew: old key removed from one node only, both nodes serve");
} else if (phase === "keyring-retired-converged") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.deepEqual(keyringOf(a.fingerprint), finalKeyring(state));
  assert.deepEqual(keyringOf(b.fingerprint), finalKeyring(state));
  assert.equal(a.fingerprint.digest, b.fingerprint.digest);
  for (const node of nodes) {
    const status = await keyStatus(node);
    assert.equal(status.ready, true);
    assert.equal(status.missingCount, 0);
    assert.deepEqual(status.referencedKeyIds, [state.newKey]);
  }
  await expectCheckOk("bootstrap-a");
  await awaitHealthy("bootstrap-b");
  assert.equal((await show("bootstrap-b")).host.lifecycle, "enabled");
  await writeState({ ...state, convergedDigest: a.fingerprint.digest });
  console.log("skew: old key removed from every node");
} else if (phase === "keyring-same-id-skewed") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.deepEqual(a.fingerprint.keyring.keyIds, b.fingerprint.keyring.keyIds);
  assert.equal(
    a.fingerprint.keyring.activeKeyId,
    b.fingerprint.keyring.activeKeyId,
  );
  assert.equal(
    a.fingerprint.keyring.keyChecks[state.newKey],
    state.newKeyCheck,
  );
  assert.notEqual(
    b.fingerprint.keyring.keyChecks[state.newKey],
    state.newKeyCheck,
  );
  assert.notEqual(a.fingerprint.digest, b.fingerprint.digest);
  assert.deepEqual(
    withoutKeyring(a.fingerprint),
    withoutKeyring(b.fingerprint),
  );
  const status = await keyStatus("bootstrap-b");
  assert.equal(status.ready, true);
  assert.equal(status.missingCount, 0);
  // Three withdrawal-check intervals: the nodes' PDS_HEALTH_INTERVAL_MS is
  // 1000 in tests/atmosphere/stacks/registry-bootstrap.yaml, not visible here.
  await sleep(3000);
  await expectReadyz("bootstrap-b", 200);
  const read = await check("bootstrap-b");
  assert.notEqual(read.status, 200);
  console.log(
    `same-id-wrong-key-read=refused status=${read.status} code=${read.body?.error}`,
  );
  await expectCheckOk("bootstrap-a");
  console.log(
    "skew: same key ID with other bytes shows only in the check values",
  );
} else if (phase === "keyring-same-id-converged") {
  const state = await readState();
  const a = await ready("bootstrap-a");
  const b = await ready("bootstrap-b");
  assert.equal(
    a.fingerprint.keyring.keyChecks[state.newKey],
    state.newKeyCheck,
  );
  assert.equal(
    b.fingerprint.keyring.keyChecks[state.newKey],
    state.newKeyCheck,
  );
  assert.equal(a.fingerprint.digest, state.convergedDigest);
  assert.equal(b.fingerprint.digest, state.convergedDigest);
  await expectCheckOk("bootstrap-b");
  await awaitHealthy("bootstrap-a");
  console.log("skew: restoring the final keyring restores reads");
} else throw new Error("InvalidTestPhase");

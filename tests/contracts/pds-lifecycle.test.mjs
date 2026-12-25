import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import {
  testDatabaseConfiguration,
  failureTrigger,
  removeFailureTrigger,
  hasFailure,
} from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";
async function fixture(t, policyFor = () => "policy") {
  const directory = mkdtempSync(join(tmpdir(), "entryway-lifecycle-"));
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
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "public",
    plcRotationKeyDid: "did:key:fixture",
  };
  const keys = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const node = (connection) => {
    const registry = createPdsRegistry(connection, keys, () => trust);
    const checks = createPdsOutboundCheckStore(
      connection,
      () => trust,
      policyFor,
    );
    const health = createPdsHealthStore(connection);
    return {
      registry,
      checks,
      health,
      policyFor,
      enrollment: createPdsEnrollment(connection, registry, checks),
      lifecycle: createPdsLifecycle(
        connection,
        registry,
        health,
        () => trust,
        policyFor,
      ),
    };
  };
  return {
    db,
    peer,
    configuration,
    trust,
    first: node(db),
    second: node(peer),
  };
}
/** Account writers here are not under test: admit a row only for a host the
 * registry actually holds, as the placement claim verifier would for an
 * operation that reserved it. */
const registryHostAdmission = (node) => async (row) =>
  Boolean(await node.registry.readHost(row.pdsId));
async function onboard(
  node,
  id,
  order = 1,
  internalUrl = `https://${id}.example`,
) {
  const { registry, checks, enrollment } = node;
  const credentials = {
    outboundPassword: randomBytes(32).toString("base64url"),
    inboundToken: randomBytes(32).toString("base64url"),
  };
  await registry.stageHostWithCredentials(
    {
      host: {
        hostId: id,
        serviceDid: `did:web:${id}.example`,
        publicUrl: `https://${id}.example`,
        internalUrl,
        order,
      },
      credentials,
    },
    0,
    `stage-${id}`,
  );
  const attempt = await checks.begin(id, 1);
  const receipt = await checks.complete(id, 1, attempt.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  const attestation = await enrollment.attest(id, {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: `attest-${id}`,
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  await enrollment.associate(id, {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: `associate-${id}`,
  });
  return credentials;
}
async function sample(node, id, publicOk, internalOk = publicOk) {
  return node.health.complete(
    await node.health.claim(
      id,
      1,
      30_000,
      0,
      node.policyFor(await node.registry.readHostRevision(id, 1)),
    ),
    { publicOk, internalOk },
  );
}
test("reauthorization restores the pinned revision only for the current verified policy", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  let fingerprint = "original-policy";
  const policyFor = () => fingerprint;
  const { db, first, second, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const associated = await placement.resolveAuthenticated("host", 1, policyFor);
  assert.ok(associated);
  const originalReceipt = (await first.checks.status("host")).last;
  const originalEvents = await db.read("pds_host_enrollment_events");
  const originalHost = await first.registry.readHost("host");
  const request = {
    revision: 1,
    policyGeneration: 2,
    receiptId: originalReceipt.receiptId,
    idempotencyKey: "reauthorize-policy-two",
  };

  fingerprint = "replacement-policy";
  await second.checks.transitionPolicy("host", 1, 1, fingerprint);
  assert.equal(
    await placement.resolveAuthenticated("host", 1, policyFor),
    undefined,
  );
  assert.deepEqual(await placement.choices(), []);
  await assert.rejects(
    first.enrollment.reauthorize("host", request),
    /PdsEnrollmentConflict/,
  );
  const check = async () => {
    const { attemptId } = await first.checks.begin("host", 1);
    return first.checks.complete("host", 1, attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
  };
  const expiredReceipt = await check();
  await db.update(
    "pds_host_checks",
    { receipt_expires_at: 0 },
    eq(db.tables.pds_host_checks.host_id, "host"),
  );
  await assert.rejects(
    first.enrollment.reauthorize("host", {
      ...request,
      receiptId: expiredReceipt.receiptId,
    }),
    /PdsEnrollmentConflict/,
  );
  const freshReceipt = await check();
  request.receiptId = freshReceipt.receiptId;
  await assert.rejects(
    first.enrollment.reauthorize("host", { ...request, policyGeneration: 1 }),
    /PdsEnrollmentConflict/,
  );
  const results = await Promise.allSettled([
    first.enrollment.reauthorize("host", request),
    second.enrollment.reauthorize("host", {
      ...request,
      idempotencyKey: "competing-command",
    }),
  ]);
  assert.equal(
    results.filter(({ status }) => status === "fulfilled").length,
    1,
  );
  const winningRequest =
    results[0].status === "fulfilled"
      ? request
      : { ...request, idempotencyKey: "competing-command" };
  const replayed = await first.enrollment.reauthorize("host", winningRequest);
  assert.deepEqual(replayed, {
    hostId: "host",
    revision: 1,
    policyGeneration: 2,
    receiptId: request.receiptId,
  });
  assert.deepEqual(
    await placement.resolveAuthenticated("host", 1, policyFor),
    associated,
  );
  assert.equal(
    await placement.resolveAuthenticated("host", 1, () => "original-policy"),
    undefined,
  );
  assert.deepEqual(await placement.choices(), []);
  await sample(first, "host", true);
  await sample(first, "host", true);
  assert.deepEqual(await placement.choices(), [
    { id: associated.id, url: associated.url },
  ]);
  assert.deepEqual(await first.registry.readHost("host"), originalHost);
  const appended = await db.read("pds_host_enrollment_events");
  assert.deepEqual(
    appended.filter((event) => event.kind !== "reauthorize"),
    originalEvents,
  );
  assert.equal(
    appended.filter((event) => event.kind === "reauthorize").length,
    1,
  );

  const competingReceipt = await check();
  fingerprint = "next-policy";
  await second.checks.transitionPolicy("host", 1, 2, fingerprint);
  await assert.rejects(
    first.enrollment.reauthorize("host", {
      ...request,
      receiptId: competingReceipt.receiptId,
      idempotencyKey: "uncommitted-earlier-generation",
    }),
    /PdsEnrollmentConflict/,
  );
  assert.deepEqual(
    await first.enrollment.reauthorize("host", winningRequest),
    replayed,
  );
  assert.equal(
    await placement.resolveAuthenticated("host", 1, policyFor),
    undefined,
  );
});

const okObservation = {
  publicDidOk: true,
  internalDidOk: true,
  publicMetadataOk: true,
  internalMetadataOk: true,
  adminAttempted: true,
  adminOk: true,
  reason: "ok",
};
test("a host with a pending candidate keeps serving its active revision", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const row = eq(db.tables.pds_hosts.id, "host");
  await db.update("pds_hosts", { revision: 2, staged_revision: 2 }, row);
  // Candidate pending: revision 2, staged 2, active 1.
  assert.equal((await first.lifecycle.candidates("host"))[0].hostId, "host");
  await sample(first, "host", true);
  assert.equal((await first.registry.readHost("host")).revision, 2);
  const drained = await first.lifecycle.transition(
    "host",
    "drain",
    1,
    1,
    "candidate-drain",
  );
  assert.equal(drained.lifecycle, "draining");
  const enabled = await first.lifecycle.transition(
    "host",
    "enable",
    1,
    2,
    "candidate-enable",
  );
  assert.equal(enabled.lifecycle, "enabled");
  assert.equal(enabled.lifecycleVersion, 3);
  for (const version of [1, 2])
    await assert.rejects(
      first.checks.transitionPolicy("host", version, 1, "policy"),
      /PdsHostRevisionConflict/,
    );
});
test("a withdrawn candidate leaves the host enrollable and serving", async (t) => {
  let fingerprint = "policy";
  const { db, first } = await fixture(t, () => fingerprint);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  // Withdrawn shape: revision 2, staged 1, active 1.
  await db.update(
    "pds_hosts",
    { revision: 2 },
    eq(db.tables.pds_hosts.id, "host"),
  );
  const { attemptId } = await first.checks.begin("host", 1);
  const receipt = await first.checks.complete(
    "host",
    1,
    attemptId,
    okObservation,
  );
  assert.equal((await first.checks.status("host")).last.receiptId, attemptId);
  assert.equal(receipt.revision, 1);
  fingerprint = "replacement-policy";
  const policy = await first.checks.transitionPolicy("host", 1, 1, fingerprint);
  assert.deepEqual(policy, { revision: 1, generation: 2, fingerprint });
  const drained = await first.lifecycle.transition(
    "host",
    "drain",
    1,
    1,
    "withdrawn-drain",
  );
  assert.equal(drained.lifecycle, "draining");
});
/** Rewrite saved results the way an older release stored them: without the
 * onboarding fields it did not know. */
async function saveAsLegacyResults(db, table, fields) {
  for (const row of await db.read(table)) {
    const result = JSON.parse(row.result);
    for (const field of fields) delete result[field];
    await db.update(
      table,
      { result: JSON.stringify(result) },
      eq(db.tables[table].id, row.id),
    );
  }
}
test("results saved before onboarding modes replay as an empty-stock host", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  const [attestEvent] = await db.read("pds_host_enrollment_events", {
    where: eq(db.tables.pds_host_enrollment_events.kind, "attest"),
  });
  const attestInput = {
    revision: 1,
    receiptId: attestEvent.receipt_id,
    idempotencyKey: "attest-host",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };
  const associateInput = {
    revision: 1,
    attestationId: attestEvent.id,
    idempotencyKey: "associate-host",
  };
  const enabled = await first.lifecycle.transition(
    "host",
    "enable",
    1,
    0,
    "enable",
  );
  await db.update(
    "pds_hosts",
    { revision: 2, staged_revision: 2 },
    eq(db.tables.pds_hosts.id, "host"),
  );
  const withdrawn = await first.enrollment.withdraw("host", {
    revision: 2,
    commandKey: "withdraw",
  });
  await saveAsLegacyResults(db, "pds_host_enrollment_events", [
    "onboardingMode",
    "importState",
  ]);
  await saveAsLegacyResults(db, "pds_host_lifecycle_events", [
    "onboardingMode",
    "importState",
  ]);

  const attested = await first.enrollment.attest("host", attestInput);
  assert.equal(attested.onboardingMode, "empty-stock");
  assert.equal(attested.attestationId, attestEvent.id);
  const associated = await first.enrollment.associate("host", associateInput);
  assert.equal(associated.onboardingMode, "empty-stock");
  assert.equal(associated.importState, "none");
  const replayedEnable = await first.lifecycle.transition(
    "host",
    "enable",
    1,
    0,
    "enable",
  );
  assert.deepEqual(replayedEnable, enabled);
  assert.equal(replayedEnable.onboardingMode, "empty-stock");
  assert.equal(replayedEnable.importState, "none");
  const replayedWithdraw = await first.enrollment.withdraw("host", {
    revision: 2,
    commandKey: "withdraw",
  });
  assert.deepEqual(replayedWithdraw, withdrawn);
  assert.equal(replayedWithdraw.onboardingMode, "empty-stock");
  assert.equal(replayedWithdraw.importState, "none");
});
test("lifecycle commands refuse malformed requests and commands the state does not allow", async (t) => {
  const { first } = await fixture(t);
  await onboard(first, "host");
  const transition = (...args) => first.lifecycle.transition(...args);
  const key = "k".repeat(129);
  for (const args of [
    ["host", "restart", 1, 0, "bad-command"],
    ["", "enable", 1, 0, "no-host"],
    ["host", "enable", 1, 0, ""],
    ["host", "enable", 1, 0, key],
    ["host", "enable", 0, 0, "bad-revision"],
    ["host", "enable", 1.5, 0, "bad-revision"],
    ["host", "enable", 1, -1, "bad-version"],
    ["host", "enable", 1, Number.MAX_SAFE_INTEGER, "bad-version"],
  ])
    await assert.rejects(transition(...args), /InvalidPdsLifecycleRequest/);
  await assert.rejects(transition("host", "drain", 1, 0, "early-drain"), {
    message: "PdsLifecycleConflict",
  });
  await assert.rejects(transition("host", "enable", 2, 0, "stale"), {
    message: "PdsLifecycleConflict",
  });
  await assert.rejects(transition("missing", "enable", 1, 0, "unknown"), {
    message: "PdsLifecycleConflict",
  });
  await sample(first, "host", true);
  await sample(first, "host", true);
  await transition("host", "enable", 1, 0, "enable");
  await assert.rejects(transition("host", "enable", 1, 1, "again"), {
    message: "PdsLifecycleIneligible",
  });
  await assert.rejects(transition("host", "retire", 1, 1, "early-retire"), {
    message: "PdsLifecycleConflict",
  });
  await transition("host", "drain", 1, 1, "drain");
  // A replayed command key returns the saved result; another request conflicts.
  assert.equal(
    (await transition("host", "drain", 1, 1, "drain")).lifecycle,
    "draining",
  );
  await assert.rejects(transition("host", "retire", 1, 1, "drain"), {
    message: "PdsLifecycleConflict",
  });
});
test("enable, grace, drain and guarded retirement retain audited CAS semantics", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  assert.deepEqual(await first.lifecycle.candidates(), []);
  await assert.rejects(
    first.lifecycle.transition("host", "enable", 1, 0, "early"),
    /PdsLifecycleIneligible/,
  );
  await sample(first, "host", true);
  await sample(first, "host", true);
  await sample(first, "host", true, false);
  await assert.rejects(
    first.lifecycle.transition("host", "enable", 1, 0, "split"),
    /PdsLifecycleIneligible/,
  );
  await sample(first, "host", true);
  await sample(first, "host", true);
  const enabled = await first.lifecycle.transition(
    "host",
    "enable",
    1,
    0,
    "enable",
  );
  assert.equal(enabled.lifecycle, "enabled");
  assert.equal(enabled.lifecycleVersion, 1);
  assert.deepEqual(
    await first.lifecycle.transition("host", "enable", 1, 0, "enable"),
    enabled,
  );
  await assert.rejects(
    first.lifecycle.transition("host", "drain", 1, 1, "enable"),
    /PdsLifecycleConflict/,
  );
  await sample(first, "host", true, false);
  assert.equal((await first.lifecycle.candidates("host"))[0].hostId, "host");
  await sample(first, "host", false);
  assert.equal((await first.lifecycle.candidates()).length, 1);
  await sample(first, "host", false);
  assert.deepEqual(await first.lifecycle.candidates(), []);
  await assert.rejects(
    first.lifecycle.candidates("host"),
    /PdsLifecycleIneligible/,
  );
  await assert.rejects(
    first.lifecycle.candidates(""),
    /PdsLifecycleIneligible/,
  );
  await sample(first, "host", true);
  await sample(first, "host", true);
  await db.update(
    "pds_host_health",
    { observed_at: (await db.databaseTime()) - 45_000 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  assert.deepEqual(await first.lifecycle.candidates(), []);
  const drained = await first.lifecycle.transition(
    "host",
    "drain",
    1,
    1,
    "drain",
  );
  assert.equal(drained.lifecycle, "draining");
  assert.equal(drained.lifecycleVersion, 2);
  await db.set("registration:intents", "reserved", { pdsId: "host" });
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 2, "retire"),
    /PdsEnrollmentReferencesExist/,
  );
  await db.delete("registration:intents", "reserved");
  const retired = await first.lifecycle.transition(
    "host",
    "retire",
    1,
    2,
    "retire",
  );
  assert.equal(retired.lifecycle, "retired");
  assert.equal(retired.lifecycleVersion, 3);
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 3);
});
test("deterministic selection respects target, trust and independent lifecycle CAS races", async (t) => {
  const { db, first, second } = await fixture(t);
  for (const [id, order] of [
    ["beta", 1],
    ["alpha", 1],
    ["later", 2],
  ]) {
    await onboard(first, id, order);
    await sample(first, id, true);
    await sample(first, id, true);
  }
  const outcomes = await Promise.allSettled([
    first.lifecycle.transition("alpha", "enable", 1, 0, "one"),
    second.lifecycle.transition("alpha", "enable", 1, 0, "two"),
  ]);
  assert.equal(
    outcomes.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.match(
    outcomes.find((result) => result.status === "rejected").reason.message,
    /PdsLifecycleConflict/,
  );
  for (const id of ["beta", "later"])
    await first.lifecycle.transition(id, "enable", 1, 0, `enable-${id}`);
  assert.deepEqual(
    (await first.lifecycle.candidates()).map((host) => host.hostId),
    ["alpha", "beta", "later"],
  );
  assert.deepEqual(
    (await first.lifecycle.candidates("later")).map((host) => host.hostId),
    ["later"],
  );
  await assert.rejects(
    first.lifecycle.candidates("absent"),
    /PdsLifecycleIneligible/,
  );
  await db.update(
    "pds_host_verifier_policies",
    { generation: 2, fingerprint: "changed" },
    eq(db.tables.pds_host_verifier_policies.host_id, "alpha"),
  );
  assert.deepEqual(
    (await first.lifecycle.candidates()).map((host) => host.hostId),
    ["beta", "later"],
  );
  await assert.rejects(
    first.lifecycle.candidates("alpha"),
    /PdsLifecycleIneligible/,
  );
  const drained = await first.lifecycle.transition(
    "alpha",
    "drain",
    1,
    1,
    "drain-alpha",
  );
  assert.equal(drained.lifecycle, "draining");
});
test("audit insertion failure rolls back transition", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await failureTrigger(
    db,
    "lifecycle_failure",
    "pds_host_lifecycle_events",
    "Injected lifecycle failure",
  );
  await assert.rejects(
    first.lifecycle.transition("host", "enable", 1, 0, "enable"),
    hasFailure("Injected lifecycle failure"),
  );
  assert.equal((await first.registry.readHost("host")).lifecycle, "disabled");
  await removeFailureTrigger(
    db,
    "lifecycle_failure",
    "pds_host_lifecycle_events",
  );
  assert.equal(
    (await first.lifecycle.transition("host", "enable", 1, 0, "enable"))
      .lifecycle,
    "enabled",
  );
});

test("retirement fences discovery-to-claim and in-flight completion without late incidents", async (t) => {
  const { db, first } = await fixture(t);
  const { createPdsHealthIncidents } =
    await import("../../dist/src/database/drizzle/pds-health-incidents.js");
  const { createMailOutbox } =
    await import("../../dist/src/database/drizzle/mail-outbox.js");
  const incidents = createPdsHealthIncidents(db, createMailOutbox(db), {
    fleet: "fleet@example.test",
    hosts: { first: "first@example.test", second: "second@example.test" },
  });
  const health = createPdsHealthStore(db, incidents);
  await onboard(first, "first");
  const discovered = (await first.registry.listHosts()).find(
    (host) => host.hostId === "first",
  );
  assert.equal(discovered.lifecycle, "disabled");
  await first.lifecycle.transition("first", "retire", 1, 0, "retire-first");
  await assert.rejects(
    health.claim("first", 1, 30_000, 0, "policy"),
    /PdsHealthRevisionConflict/,
  );
  assert.equal((await db.read("pds_host_health")).length, 0);
  await onboard(first, "second");
  const claim = await health.claim("second", 1, 30_000, 0, "policy");
  await first.lifecycle.transition("second", "retire", 1, 0, "retire-second");
  const before = (await db.read("pds_host_health"))[0];
  await assert.rejects(
    health.complete(claim, { publicOk: false, internalOk: false }),
    /PdsHealthRevisionConflict/,
  );
  assert.deepEqual((await db.read("pds_host_health"))[0], before);
  assert.equal((await db.read("pds_health_incidents")).length, 0);
  assert.equal((await db.read("mail_outbox")).length, 0);
  assert.equal((await health.status("second")).observedAt, null);
});

test("placement reserves once and commits refusal before dispatch when host drains", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, peer, trust, first } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const ownership = createOperationOwnershipStore(db);
  const claim = await ownership.acquire({
    resource: "placement-test",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const otherPlacement = createPdsPlacement(
    peer,
    () => trust,
    () => "policy",
  );
  const [reservation, replay] = await Promise.all([
    placement.reserve(claim, "registration", "d".repeat(64), [
      "reserve-key",
      "key",
      "create",
    ]),
    otherPlacement.reserve(claim, "registration", "d".repeat(64), [
      "reserve-key",
      "key",
      "create",
    ]),
  ]);
  assert.equal(reservation.id, replay.id);
  await assert.rejects(
    placement.reserve(claim, "registration", "e".repeat(64), [
      "reserve-key",
      "key",
      "create",
    ]),
    /PdsPlacementConflict/,
  );
  const source = await ownership.beginExternal(claim, {
    step: "source",
    target: reservation.target,
    method: "source",
    intentDigest: "c".repeat(64),
  });
  await ownership.acknowledgeExternal(claim, source, {});
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 2, "retire"),
  );
  const input = {
    step: "reserve-key",
    target: reservation.target,
    method: "reserve",
    intentDigest: "b".repeat(64),
  };
  assert.deepEqual(
    await placement.beginFirstDispatch(claim, reservation.id, input),
    { kind: "refused" },
  );
  assert.deepEqual(
    await placement.beginFirstDispatch(claim, reservation.id, input),
    { kind: "refused" },
  );
  assert.equal((await db.read("external_operation_attempts")).length, 1);
  assert.equal(
    (await db.read("authority_operations"))[0].phase,
    "placement-refused",
  );
});

test("every node refuses a host whose health row is stale", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, peer, trust, first } = await fixture(t);
  for (const [order, id] of [
    [1, "alpha"],
    [2, "beta"],
  ]) {
    await onboard(first, id, order);
    await sample(first, id, true);
    await sample(first, id, true);
    await first.lifecycle.transition(id, "enable", 1, 0, `enable-${id}`);
  }
  const nodes = [db, peer].map((connection) =>
    createPdsPlacement(
      connection,
      () => trust,
      () => "policy",
    ),
  );
  const [placement, otherPlacement] = nodes;
  const ownership = createOperationOwnershipStore(db);
  const claim = await ownership.acquire({
    resource: "stale-health",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const fresh = await ownership.acquire({
    resource: "stale-health-fresh",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const reservation = await placement.reserve(
    claim,
    "registration",
    "d".repeat(64),
    ["reserve-key"],
    "alpha",
  );
  assert.equal(reservation.host_id, "alpha");
  assert.equal(await placement.select(), "alpha");
  await db.update(
    "pds_host_health",
    { observed_at: (await db.databaseTime()) - 45_000 },
    eq(db.tables.pds_host_health.host_id, "alpha"),
  );
  for (const node of nodes) {
    assert.equal(await node.select(), "beta");
    assert.deepEqual(
      (await node.choices()).map((choice) => choice.id),
      ["beta"],
    );
    await assert.rejects(
      node.reserve(
        fresh,
        "registration",
        "e".repeat(64),
        ["other-key"],
        "alpha",
      ),
      /PdsLifecycleIneligible/,
    );
    await assert.rejects(node.offer("alpha"), /PdsLifecycleIneligible/);
    assert.equal((await node.offer("beta")).id, "beta");
  }
  assert.deepEqual(
    await otherPlacement.beginFirstDispatch(claim, reservation.id, {
      step: "reserve-key",
      target: reservation.target,
      method: "reserve",
      intentDigest: "b".repeat(64),
    }),
    { kind: "refused" },
  );
});

test("first placement dispatch commits its reservation and external marker atomically", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, peer, trust, first } = await fixture(t);
  await onboard(first, "host", 1, "https://internal.host.example");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const ownership = createOperationOwnershipStore(db);
  const claim = await ownership.acquire({
    resource: "placement-test",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const reservation = await placement.reserve(
    claim,
    "registration",
    "d".repeat(64),
    ["reserve-key", "key", "create"],
  );
  const input = {
    step: "reserve-key",
    target: reservation.public_target,
    method: "reserve",
    intentDigest: "b".repeat(64),
  };
  await failureTrigger(
    db,
    "placement_failure",
    "external_operation_attempts",
    "Injected placement failure",
  );
  await assert.rejects(
    placement.beginFirstDispatch(claim, reservation.id, input),
    hasFailure("Injected placement failure"),
  );
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "reserved",
  );
  assert.equal((await db.read("external_operation_attempts")).length, 0);
  await removeFailureTrigger(
    db,
    "placement_failure",
    "external_operation_attempts",
  );
  const other = createPdsPlacement(
    peer,
    () => trust,
    () => "policy",
  );
  const results = await Promise.all([
    placement.beginFirstDispatch(claim, reservation.id, input),
    other.beginFirstDispatch(claim, reservation.id, input),
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), [
    "dispatched",
    "existing",
  ]);
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
  assert.equal((await db.read("external_operation_attempts")).length, 1);
  const replay = await placement.beginFirstDispatch(claim, reservation.id, {
    step: "reserve-key",
    target: reservation.public_target,
    method: "reserve",
    intentDigest: "b".repeat(64),
  });
  assert.equal(replay.kind, "existing");
  await assert.rejects(
    placement.beginFirstDispatch(claim, reservation.id, {
      step: "reserve-key",
      target: reservation.public_target,
      method: "reserve",
      intentDigest: "c".repeat(64),
    }),
    /PdsPlacementConflict/,
  );
  const original = results.find(
    (result) => result.kind === "dispatched",
  ).attempt;
  await ownership.release(claim);
  await ownership.approveRecovery({
    operationId: claim.operationId,
    externalAttemptId: original.id,
    executionAttemptId: original.executionAttemptId,
    target: original.target,
    dispatcherIsolationReference: "fixture:dispatcher-isolated",
    upstreamDrainReference: "fixture:upstream-drained",
    action: "retry-if-safe",
  });
  const resumed = await ownership.acquire({
    resource: claim.resource,
    kind: claim.kind,
    requestDigest: claim.requestDigest,
    workerId: "resumed-worker",
    leaseMs: 60000,
  });
  const replacement = await ownership.beginExternal(
    resumed,
    input,
    "unapplied",
  );
  assert.notEqual(replacement.id, original.id);
  const originalReplay = await placement.beginFirstDispatch(
    resumed,
    reservation.id,
    input,
  );
  assert.equal(originalReplay.kind, "existing");
  assert.equal(originalReplay.attempt.id, original.id);
});

test("an independent reservation blocks retirement even without an operation row", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  await db.insert("pds_placement_reservations", {
    id: "reservation",
    operation_id: "independent",
    purpose: "registration",
    intent: "d".repeat(64),
    requested_host_id: null,
    host_id: "host",
    revision: 1,
    target: "https://host.example",
    public_target: "https://host.example",
    target_steps: "[]",
    state: "reserved",
    created_at: await db.databaseTime(),
  });
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 0, "retire"),
  );
  assert.equal((await first.registry.readHost("host")).lifecycle, "disabled");
});

test("prior target dispatch prevents refusal while unrelated source evidence does not", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host", 1, "https://internal.host.example");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const ownership = createOperationOwnershipStore(db);
  const claim = await ownership.acquire({
    resource: "prior-target",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const reservation = await placement.reserve(
    claim,
    "registration",
    "d".repeat(64),
    ["reserve-key", "key", "create"],
  );
  const source = await ownership.beginExternal(claim, {
    step: "source",
    target: reservation.target,
    method: "source",
    intentDigest: "b".repeat(64),
  });
  await ownership.acknowledgeExternal(claim, source, {});
  const prior = await ownership.beginExternal(claim, {
    step: "key",
    target: reservation.public_target,
    method: "reserve",
    intentDigest: "c".repeat(64),
  });
  await ownership.acknowledgeExternal(claim, prior, {});
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  const result = await placement.beginFirstDispatch(claim, reservation.id, {
    step: "create",
    target: reservation.target,
    method: "create",
    intentDigest: "e".repeat(64),
  });
  assert.equal(result.kind, "prior-dispatch");
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "reserved",
  );
  assert.notEqual(
    (await db.read("authority_operations"))[0].phase,
    "placement-refused",
  );
});

test("registration uses the real placement transaction before any target request", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
    pds: [
      {
        id: "host",
        url: "https://host.example/",
        internalUrl: "https://host.example/",
        did: "did:web:host.example",
        adminPassword: "fixture",
      },
    ],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const originalFetch = globalThis.fetch;
  let targetCalls = 0;
  globalThis.fetch = async () => {
    targetCalls++;
    throw new Error("Unexpected target request");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  const { createInvites } =
    await import("../../dist/src/features/account-registration/invites.mjs");
  const invites = await createInvites({
    db,
    config: { inviteCodeRequired: true },
    accounts,
  });
  const { code } = await invites.createInviteCode({ useCount: 1 });
  accounts.setProvisionPolicy({
    reserve: invites.reserveInvite,
    complete: invites.completeInvite,
  });
  const originalReserve = placement.reserve;
  placement.reserve = async (...args) => {
    const reservation = await originalReserve(...args);
    await first.lifecycle.transition("host", "drain", 1, 1, "drain-before-key");
    return reservation;
  };
  await assert.rejects(
    accounts.create({
      email: "alice@example.test",
      handle: "alice.example",
      pdsId: "host",
      pdsSelection: "implicit",
      inviteCode: code,
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(targetCalls, 0);
  assert.equal((await db.get("entryway:invites", code)).remaining, 1);
  assert.equal(
    await db.get("entryway:invite-reservations", "alice@example.test"),
    null,
  );
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "released",
  );
  assert.equal((await db.read("external_operation_attempts")).length, 0);
  assert.equal(
    await db.get("registration:intents", "alice@example.test"),
    null,
  );
  const [refused] = await db.read("authority_operations");
  assert.equal(refused.state, "complete");
  assert.equal(refused.pending, false);
  assert.equal((await db.read("operation_admissions")).length, 0);
});

test("registration uses real registry reservation and pinned host for both target effects", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([
      ["https://host.example", ["127.0.0.1"]],
      ["https://second.example", ["127.0.0.1"]],
    ]),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, second, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const signingKey = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const calls = [];
  const bodies = [];
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = (chunk) => {
      bodies.push(String(chunk));
      return true;
    };
    request.end = () =>
      queueMicrotask(() => {
        const parsed = new URL(url);
        calls.push(parsed);
        let result = {};
        if (parsed.pathname.endsWith("reserveSigningKey"))
          result = { signingKey: signingKey.did() };
        else if (parsed.pathname.endsWith("reserveKemKey"))
          result = { kemKey: signingKey.did() };
        const response = Readable.from([JSON.stringify(result)]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      });
    return request;
  });
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  accounts.plcClient.getAuditableLog = async () => {
    throw Object.assign(new Error("offline"), { status: 503 });
  };
  const selected = await accounts.selectRegistrationPds();
  const row = await accounts.create({
    email: "alice@example.test",
    handle: "alice.example",
    pdsId: selected,
    pdsSelection: "implicit",
  });
  assert.equal(row.status, "active");
  assert.equal(row.pdsId, "host");
  assert.deepEqual(
    calls.map((url) => url.pathname),
    [
      "/xrpc/com.atproto.server.reserveSigningKey",
      "/xrpc/com.atproto.server.reserveKemKey",
      "/xrpc/com.atproto.server.createAccount",
    ],
  );
  assert.ok(calls.every((url) => url.origin === "https://host.example"));
  assert.equal(
    JSON.parse(bodies[2]).plcOp.services.atproto_pds.endpoint,
    "https://host.example",
  );
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "serve-after-signup",
  );
  await onboard(second, "second");
  await db.transact(() => assertNoPdsHostReferences(db, "second"));
  const [accountRow] = await db.read("accounts");
  const accountData = JSON.parse(accountRow.data);
  for (const changed of [
    { ...accountData, op: { conflicting: true } },
    { ...accountData, pdsRevision: 2 },
    { ...accountData, pdsUrl: "https://other.example/" },
  ]) {
    await assert.rejects(
      db.transact(async () => {
        await db.update(
          "accounts",
          { data: JSON.stringify(changed) },
          eq(db.tables.accounts.did, row.did),
        );
        await assert.rejects(
          assertNoPdsHostReferences(db, "second"),
          /PdsEnrollmentReferencesUnmapped/,
        );
        throw new Error("rollback-account-corruption");
      }),
      /rollback-account-corruption/,
    );
  }
  await assert.rejects(
    db.transact(async () => {
      await db.delete("registration:host-references", row.did);
      await assert.rejects(
        assertNoPdsHostReferences(db, "second"),
        /PdsEnrollmentReferencesUnmapped/,
      );
      throw new Error("rollback-missing-reference");
    }),
    /rollback-missing-reference/,
  );
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "host")),
    /PdsEnrollmentReferencesExist/,
  );
  await assert.rejects(
    db.transact(async () => {
      await db.set("unclassified-workflow", "unknown", {});
      await assert.rejects(
        assertNoPdsHostReferences(db, "second"),
        /PdsEnrollmentReferencesUnmapped/,
      );
      throw new Error("rollback-unknown");
    }),
    /rollback-unknown/,
  );
  await assert.rejects(
    db.transact(async () => {
      await db.execute(
        sql`UPDATE custody_operations SET operation = '{}'`,
        "run",
      );
      await assert.rejects(
        assertNoPdsHostReferences(db, "second"),
        /PdsEnrollmentReferencesUnmapped/,
      );
      throw new Error("rollback-corruption");
    }),
    /rollback-corruption/,
  );
  assert.equal(
    (
      await second.lifecycle.transition(
        "second",
        "retire",
        1,
        0,
        "retire-second",
      )
    ).lifecycle,
    "retired",
  );
});

test("managed move target classification is anchored and excludes source steps", async (t) => {
  const { createPdsPlacement, managedMigrationTargetSteps } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  for (const host of ["one", "two", "three"]) {
    await onboard(first, host);
    await sample(first, host, true);
    await sample(first, host, true);
    await first.lifecycle.transition(host, "enable", 1, 0, `enable-${host}`);
  }
  const ownership = createOperationOwnershipStore(db);
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  for (const [host, priorStep, expected] of [
    ["one", "source-reserve-target-key:cid", "refused"],
    ["two", "reserve-target-key:cid", "prior-dispatch"],
    ["three", "reserve-target-kem-key:cid", "prior-dispatch"],
  ]) {
    const claim = await ownership.acquire({
      resource: `did:${host}`,
      kind: "managed-migration",
      requestDigest: "a".repeat(64),
      workerId: `worker-${host}`,
      leaseMs: 60000,
    });
    const reservation = await placement.reserve(
      claim,
      "managed-migration",
      claim.requestDigest,
      managedMigrationTargetSteps,
      host,
    );
    const prior = await ownership.beginExternal(claim, {
      step: priorStep,
      target: reservation.public_target,
      method: "fixture",
      intentDigest: "b".repeat(64),
    });
    await ownership.acknowledgeExternal(claim, prior, {});
    await first.lifecycle.transition(host, "drain", 1, 1, `drain-${host}`);
    const result = await placement.beginFirstDispatch(claim, reservation.id, {
      step: "reserve-target-key:head",
      target: reservation.public_target,
      method: "reserve",
      intentDigest: "c".repeat(64),
    });
    assert.equal(result.kind, expected);
  }
});

test("incoming offer pins revision and capability and refuses stale replacement atomically", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createArrivalStorage } =
    await import("../../dist/src/database/drizzle/migration-arrival.js");
  const { verifiedUser } = await import("../support/database-fixture.mjs");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const { cidForCbor } = await import("@atproto/common");
  const plc = await import("@did-plc/lib");
  const { db, first, second, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const arrivals = createArrivalStorage(
    db,
    { readAccount: async () => null, readBinding: async () => null },
    (host, revision) => placement.offer(host, revision),
  );
  await verifiedUser(db, "owner", "owner@example.test");
  const key = await Secp256k1Keypair.create();
  const entrywayKey = await Secp256k1Keypair.create();
  const predecessor = await plc.signOperation(
    plc.formatAtprotoOp({
      signingKey: key.did(),
      handle: "owner.example",
      pds: "https://source.example",
      rotationKeys: [key.did()],
      prev: null,
    }),
    key,
  );
  const source = {
    verificationMethods: predecessor.verificationMethods,
    services: predecessor.services,
    alsoKnownAs: predecessor.alsoKnownAs,
  };
  assert.deepEqual(await placement.choices(), [
    { id: "host", url: "https://host.example/" },
  ]);
  const offer = await placement.offer();
  const input = {
    operationId: "offer-one",
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    userId: "owner",
    email: "owner@example.test",
    handle: "owner.example",
    pdsId: offer.id,
    pdsRevision: offer.revision,
    stagedIncomingMigration: offer.stagedIncomingMigration,
    endpoint: offer.url,
    sourcePredecessor: predecessor,
    source,
    sourcePlcHead: String(await cidForCbor(predecessor)),
    approvedRotationKeys: [key.did(), entrywayKey.did()],
    codeHash: "a".repeat(64),
    codeLifetimeMs: 60000,
  };
  const saved = await arrivals.createArrival(input);
  assert.equal(saved.pdsRevision, 1);
  assert.equal(saved.stagedIncomingMigration, false);
  assert.equal(saved.plcEndpoint, "https://host.example");
  await second.lifecycle.transition("host", "drain", 1, 1, "drain");
  assert.deepEqual(await placement.choices(), []);
  assert.deepEqual(await arrivals.createArrival(input), saved);
  await db.execute(
    sql`UPDATE arrivals SET plc_endpoint = NULL WHERE operation_id = 'offer-one'`,
    "run",
  );
  const legacyOffer = await arrivals.createArrival(input);
  assert.equal(legacyOffer.plcEndpoint, undefined);
  assert.equal(legacyOffer.endpoint, saved.endpoint);
  await assert.rejects(
    arrivals.createArrival({
      ...input,
      operationId: "offer-two",
      codeHash: "b".repeat(64),
    }),
    /PdsLifecycleIneligible/,
  );
  assert.equal((await db.read("arrivals")).length, 1);
  assert.equal((await db.read("arrivals"))[0].operation_id, "offer-one");
});

test("release of a proven unused reservation preserves target and separate obligations", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const owner = createOperationOwnershipStore(db);
  const claim = await owner.acquire({
    resource: "release-test",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const reservation = await placement.reserve(
    claim,
    "registration",
    claim.requestDigest,
    ["reserve-signing-key"],
    "host",
  );
  await db.set("migration:operations", "separate-obligation", {
    target: reservation.public_target,
  });
  assert.equal(
    await placement.releaseUnused(claim, reservation.id),
    "released",
  );
  assert.equal(
    await placement.releaseUnused(claim, reservation.id),
    "already-released",
  );
  const retained = await placement.reserve(
    claim,
    "registration",
    claim.requestDigest,
    ["reserve-signing-key"],
    "host",
  );
  assert.equal(retained.id, reservation.id);
  assert.equal(retained.state, "released");
  assert.equal(await placement.preflight(claim, reservation.id), "released");
  await assert.rejects(
    placement.beginFirstDispatch(claim, reservation.id, {
      step: "reserve-signing-key",
      target: reservation.public_target,
      method: "reserve",
      intentDigest: "b".repeat(64),
    }),
    { code: "OperationNoLongerPending" },
  );
  assert.equal(retained.public_target, reservation.public_target);
  assert.deepEqual(
    await db.get("migration:operations", "separate-obligation"),
    { target: reservation.public_target },
  );
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 2, "retire-blocked"),
  );
  await db.delete("migration:operations", "separate-obligation");
  await db.remove(
    "operation_admissions",
    eq(db.tables.operation_admissions.operation_id, claim.operationId),
  );
  await db.remove(
    "authority_operations",
    eq(db.tables.authority_operations.id, claim.operationId),
  );
  await first.lifecycle.transition("host", "retire", 1, 2, "retire-clear");
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "released",
  );
});

test("release refuses an existing target attempt and preserves its reservation", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const owner = createOperationOwnershipStore(db);
  const claim = await owner.acquire({
    resource: "release-test",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const saved = await placement.reserve(
    claim,
    "registration",
    claim.requestDigest,
    ["reserve-signing-key"],
    "host",
  );
  await owner.beginExternal(claim, {
    step: "reserve-signing-key",
    target: "https://historical.example/",
    method: "reserve",
    intentDigest: "b".repeat(64),
  });
  await assert.rejects(
    placement.releaseUnused(claim, saved.id),
    /PdsPlacementConflict/,
  );
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "reserved",
  );
});

test("release retains an acknowledged source handoff while preserving its separate obligation", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const owner = createOperationOwnershipStore(db);
  const claim = await owner.acquire({
    resource: "arrival:fixture",
    kind: "public-arrival",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const saved = await placement.reserve(
    claim,
    "incoming-arrival",
    claim.requestDigest,
    ["incoming-reservation"],
    "host",
  );
  const handoff = await owner.beginExternal(claim, {
    step: "incoming-handoff",
    target: "https://plc.example",
    method: "com.atproto.identity.submitPlcOperation",
    intentDigest: "b".repeat(64),
  });
  await owner.acknowledgeExternal(claim, handoff, null);
  assert.equal(await placement.releaseUnused(claim, saved.id), "released");
  assert.equal(
    (await db.read("external_operation_attempts"))[0].id,
    handoff.id,
  );
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 2, "retire"),
  );
});

test("release rejects source-labelled attempts to either destination alias", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host", 1, "https://internal.host.example");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const owner = createOperationOwnershipStore(db);
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  for (const alias of [
    "https://host.example/",
    "https://internal.host.example/",
  ]) {
    const claim = await owner.acquire({
      resource: `move:${alias}`,
      kind: "managed-migration",
      requestDigest: "a".repeat(64),
      workerId: "worker",
      leaseMs: 60000,
    });
    const saved = await placement.reserve(
      claim,
      "managed-migration",
      claim.requestDigest,
      ["managed-migration:v1"],
      "host",
    );
    const attempt = await owner.beginExternal(claim, {
      step: "source-freeze",
      target: alias,
      method: "com.atproto.admin.updateSubjectStatus",
      intentDigest: "b".repeat(64),
    });
    await owner.acknowledgeExternal(claim, attempt, null);
    await assert.rejects(
      placement.releaseUnused(claim, saved.id),
      /PdsPlacementConflict/,
    );
    assert.equal((await placement.read(claim)).state, "reserved");
  }
});

test("release of an unstarted move takes a reserved or a refused reservation that holds nothing but settled probes, refuses every other reservation without changing anything, and releaseUnused answers as before", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createOperationOwnershipStore } =
    await import("../../dist/src/database/drizzle/operation-ownership.js");
  const { db, first, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const owner = createOperationOwnershipStore(db);
  const placement = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  let moves = 0;
  /** A managed move's reservation under an operation of its own, with what
   * `leave` recorded on it. */
  const reserved = async (leave) => {
    const claim = await owner.acquire({
      resource: `unstarted:${moves++}`,
      kind: "managed-migration",
      requestDigest: "a".repeat(64),
      workerId: "worker",
      leaseMs: 60000,
    });
    const saved = await placement.reserve(
      claim,
      "managed-migration",
      claim.requestDigest,
      ["managed-migration:v1"],
      "host",
    );
    await leave(claim, saved);
    return { claim, saved };
  };
  const probe = (target) => ({
    step: "probe-target",
    target,
    method: "com.atproto.admin.getAccountInfo",
    intentDigest: "b".repeat(64),
  });
  const reserveKey = (saved) => ({
    step: "reserve-target-key:head",
    target: saved.public_target,
    method: "com.atproto.server.reserveSigningKey",
    intentDigest: "c".repeat(64),
  });
  /** An attempt recorded for the operation, settled unless asked otherwise. */
  const attempt = async (claim, input, settled = true) => {
    const begun = await owner.beginExternal(claim, input);
    if (settled) await owner.acknowledgeExternal(claim, begun, null);
    return begun;
  };
  /** What is left on a move's reservation; whether the destination then
   * refuses it; and what `releaseUnstarted` and `releaseUnused` answer:
   * `conflict`, or the word the release resolves with. */
  const left = [
    [
      "an acknowledged probe",
      (claim, saved) => attempt(claim, probe(saved.public_target)),
      false,
      "released",
      "conflict",
    ],
    [
      "a rejected probe",
      async (claim, saved) => {
        const begun = await owner.beginExternal(
          claim,
          probe(saved.public_target),
        );
        await db.update(
          "external_operation_attempts",
          {
            state: "rejected",
            result: JSON.stringify({
              status: 400,
              error: "InvalidRequest",
              reason: "invalid-signature",
            }),
          },
          eq(db.tables.external_operation_attempts.id, begun.id),
        );
      },
      false,
      "released",
      "conflict",
    ],
    ["no attempt", () => {}, false, "released", "released"],
    [
      "no attempt, and the destination refuses",
      () => {},
      true,
      "released",
      "released",
    ],
    [
      "an acknowledged probe, and the destination refuses",
      (claim, saved) => attempt(claim, probe(saved.public_target)),
      true,
      "released",
      "conflict",
    ],
    [
      "a probe still dispatched",
      (claim, saved) => attempt(claim, probe(saved.public_target), false),
      false,
      "conflict",
      "conflict",
    ],
    [
      "a probe of another target",
      (claim) => attempt(claim, probe("https://elsewhere.example/")),
      false,
      "conflict",
      "conflict",
    ],
    [
      "a reserve-target-key attempt",
      (claim, saved) => attempt(claim, reserveKey(saved)),
      false,
      "conflict",
      "conflict",
    ],
    [
      "a source-freeze attempt",
      (claim) =>
        attempt(claim, {
          step: "source-freeze",
          target: "https://source.example/",
          method: "com.atproto.admin.updateSubjectStatus",
          intentDigest: "d".repeat(64),
        }),
      false,
      "conflict",
      "released",
    ],
    [
      "a reservation marked dispatched, with only a settled probe",
      async (claim, saved) => {
        await attempt(claim, probe(saved.public_target));
        await db.update(
          "pds_placement_reservations",
          { state: "dispatched" },
          eq(db.tables.pds_placement_reservations.id, saved.id),
        );
      },
      false,
      "conflict",
      "conflict",
    ],
    [
      "a dispatched reservation",
      (claim, saved) =>
        placement.beginFirstDispatch(claim, saved.id, reserveKey(saved)),
      false,
      "conflict",
      "conflict",
    ],
  ];
  // Every reservation is made while the host can take accounts: two per
  // kind of move, one for each release.
  const made = [];
  for (const [name, leave, refused, unstarted, unused] of left)
    made.push({
      name,
      refused,
      unstarted,
      unused,
      unstartedMove: await reserved(leave),
      unusedMove: await reserved(leave),
    });
  // Another purpose, with the same settled probe.
  const registration = await owner.acquire({
    resource: "unstarted:registration",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60000,
  });
  const otherPurpose = await placement.reserve(
    registration,
    "registration",
    registration.requestDigest,
    ["reserve-signing-key"],
    "host",
  );
  await attempt(registration, probe(otherPurpose.public_target));
  // The destination refuses the reservations marked for it.
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  for (const { refused, unstartedMove, unusedMove } of made)
    if (refused)
      for (const { claim, saved } of [unstartedMove, unusedMove])
        assert.equal(await placement.preflight(claim, saved.id), "refused");

  const rows = async () =>
    JSON.stringify([
      await db.read("pds_placement_reservations"),
      await db.read("external_operation_attempts"),
    ]);
  /** A release's answer: `conflict`, or the word it resolves with. */
  const answer = async (release, expected) => {
    if (expected === "conflict")
      await assert.rejects(release, /PdsPlacementConflict/);
    else assert.equal(await release, expected);
  };
  for (const { name, unstarted, unused, unstartedMove, unusedMove } of made) {
    const before = await rows();
    await answer(
      placement.releaseUnstarted(unstartedMove.claim, unstartedMove.saved.id),
      unstarted,
    );
    if (unstarted === "conflict")
      assert.equal(await rows(), before, `${name}: nothing changed`);
    await answer(
      placement.releaseUnused(unusedMove.claim, unusedMove.saved.id),
      unused,
    );
  }
  const released = made[0].unstartedMove;
  assert.equal(
    await placement.releaseUnstarted(released.claim, released.saved.id),
    "already-released",
  );
  // Neither release lets go of another purpose, or of a reservation that is
  // not the operation's own.
  const before = await rows();
  await assert.rejects(
    placement.releaseUnstarted(registration, otherPurpose.id),
    /PdsPlacementConflict/,
  );
  const [one, two] = made.map(({ unstartedMove }) => unstartedMove);
  await assert.rejects(
    placement.releaseUnstarted(one.claim, two.saved.id),
    /PdsPlacementConflict/,
  );
  await assert.rejects(
    placement.releaseUnused(one.claim, two.saved.id),
    /PdsPlacementConflict/,
  );
  assert.equal(await rows(), before);
});

test("standalone signing key refuses a drained registry target before dispatch", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createPlcOperations } =
    await import("../../dist/src/plc/operations.js");
  const { mountPlcXrpc } = await import("../../dist/src/plc/xrpc-routes.mjs");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  const originalReserve = placement.reserve;
  placement.reserve = async (...args) => {
    const saved = await originalReserve(...args);
    await first.lifecycle.transition(
      "host",
      "drain",
      1,
      1,
      "drain-unbound-key",
    );
    return saved;
  };
  const operations = createPlcOperations({
    db,
    accounts,
    custody: accounts.custody,
  });
  let handler;
  mountPlcXrpc({
    protocolOperations: { ...operations, rateLimit: async () => {} },
    route: (_method, name, callback) => {
      if (name === "server.reserveSigningKey") handler = callback;
    },
    authenticatedRoute: () => {},
  });
  await assert.rejects(handler({ ip: "127.0.0.1", body: {} }), {
    code: "AccountUnavailable",
  });
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "released",
  );
  assert.equal((await db.read("external_operation_attempts")).length, 0);
  await assert.rejects(handler({ ip: "127.0.0.1", body: {} }), {
    code: "AccountUnavailable",
  });
  const operationsAfterRefusal = await db.read("authority_operations");
  assert.equal(operationsAfterRefusal.length, 2);
  assert.ok(
    operationsAfterRefusal.every(
      (operation) =>
        operation.state === "complete" &&
        operation.phase === "unbound-key-unused" &&
        !operation.pending,
    ),
  );
  assert.equal((await db.read("operation_admissions")).length, 0);
  assert.equal(
    (
      await first.lifecycle.transition(
        "host",
        "retire",
        1,
        2,
        "retire-after-unused",
      )
    ).lifecycle,
    "retired",
  );
});

test("registration blocks a superseded verifier before the first target request", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("first CA"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  const reserve = placement.reserve;
  placement.reserve = async (...args) => {
    const saved = await reserve(...args);
    verifier.targets.set("https://host.example", ["127.0.0.2"]);
    const revision = await first.registry.readHostRevision("host", 1);
    await first.checks.transitionPolicy("host", 1, 1, policyFor(revision));
    return saved;
  };
  let requests = 0;
  t.mock.method(https, "request", () => {
    requests++;
    throw new Error("Unexpected network request");
  });
  await assert.rejects(
    accounts.create({
      email: "alice@example.test",
      handle: "alice.example",
      pdsId: "host",
      pdsSelection: "implicit",
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  assert.equal(requests, 0);
  assert.equal((await db.read("external_operation_attempts")).length, 0);
});

test("registration retains its allocated key without a creation marker when verifier policy changes", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("first CA"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const signingKey = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  let calls = 0;
  t.mock.method(https, "request", (_url, _options, respond) => {
    calls++;
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () => {
      void (async () => {
        verifier.targets.set("https://host.example", ["127.0.0.2"]);
        const revision = await first.registry.readHostRevision("host", 1);
        await first.checks.transitionPolicy("host", 1, 1, policyFor(revision));
        const response = Readable.from([
          JSON.stringify({ signingKey: signingKey.did() }),
        ]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      })().catch((error) => request.emit("error", error));
    };
    return request;
  });
  await assert.rejects(
    accounts.create({
      email: "alice@example.test",
      handle: "alice.example",
      pdsId: "host",
      pdsSelection: "implicit",
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  assert.equal(calls, 1);
  const attempts = await db.read("external_operation_attempts");
  assert.deepEqual(
    attempts.map((attempt) => [attempt.step, attempt.state]),
    [["reserve-signing-key", "acknowledged"]],
  );
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
});

async function standalonePolicyFixture(t) {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createPlcOperations } =
    await import("../../dist/src/plc/operations.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("first CA"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  const operations = createPlcOperations({
    db,
    accounts,
    custody: accounts.custody,
  });
  const transition = async () => {
    verifier.targets.set("https://host.example", ["127.0.0.2"]);
    const revision = await first.registry.readHostRevision("host", 1);
    await first.checks.transitionPolicy("host", 1, 1, policyFor(revision));
  };
  return { db, first, accounts, operations, transition };
}

test("unbound key policy refusal at the marker releases unused authority for retirement", async (t) => {
  const { db, first, accounts, operations, transition } =
    await standalonePolicyFixture(t);
  const dispatch = accounts.ownership.dispatch;
  accounts.ownership.dispatch = async (...args) => {
    await transition();
    return dispatch(...args);
  };
  let calls = 0;
  t.mock.method(https, "request", () => {
    calls++;
    throw new Error("unexpected network");
  });
  await assert.rejects(operations.reserveSigningKey({}), {
    code: "AccountUnavailable",
  });
  assert.equal(calls, 0);
  assert.equal((await db.read("external_operation_attempts")).length, 0);
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "released",
  );
  assert.equal(
    (await db.read("authority_operations"))[0].phase,
    "unbound-key-unused",
  );
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  assert.equal(
    (await first.lifecycle.transition("host", "retire", 1, 2, "retire"))
      .lifecycle,
    "retired",
  );
});

test("unbound key policy refusal after marker retains uncertainty and blocks retirement", async (t) => {
  const { db, first, accounts, operations, transition } =
    await standalonePolicyFixture(t);
  const dispatch = accounts.ownership.dispatch;
  accounts.ownership.dispatch = (input, callbacks) =>
    dispatch(input, {
      ...callbacks,
      send: async () => {
        await transition();
        return callbacks.send();
      },
    });
  let calls = 0;
  t.mock.method(https, "request", () => {
    calls++;
    throw new Error("unexpected network");
  });
  await assert.rejects(operations.reserveSigningKey({}), {
    code: "AccountUnavailable",
  });
  assert.equal(calls, 0);
  const attempts = await db.read("external_operation_attempts");
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].state, "dispatched");
  assert.equal(
    (await db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
  assert.equal((await db.read("authority_operations"))[0].pending, true);
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 2, "retire"),
    /PdsEnrollmentReferencesExist/,
  );
});

test("associated resource readers exclude staged hosts and preserve drained historical revisions across nodes", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { db, peer, first, trust } = await fixture(t);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  await first.registry.stageHostWithCredentials(
    {
      host: {
        hostId: "staged",
        serviceDid: "did:web:staged.example",
        publicUrl: "https://staged.example",
        internalUrl: "https://staged.example",
        order: 2,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "staged",
  );
  const nodeA = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const nodeB = createPdsPlacement(
    peer,
    () => trust,
    () => "policy",
  );
  const { mountAssociatedResourceMetadata } =
    await import("../../dist/src/features/oauth-authorization/provider.mjs");
  const handlers = [];
  for (const node of [nodeA, nodeB])
    mountAssociatedResourceMetadata(
      { get: (_path, handler) => handlers.push(handler) },
      { metadata: { issuer: "https://entryway.example" } },
      { associatedPds: () => node.associatedResources() },
    );
  const metadata = async (handler) => {
    const headers = {};
    let body;
    await handler(
      {},
      {
        set: (key, value) => {
          headers[key] = value;
        },
        json: (value) => {
          body = value;
        },
      },
      (error) => {
        throw error;
      },
    );
    assert.equal(headers["Cache-Control"], "no-store");
    return body;
  };
  assert.deepEqual((await metadata(handlers[0])).protected_resources, [
    "https://host.example",
  ]);
  assert.deepEqual(
    (await nodeA.associatedResources()).map((host) => host.id),
    ["host"],
  );
  assert.equal(await nodeB.resolveAssociated("staged", 1), undefined);
  assert.equal(await nodeB.resolveAssociated("host", 2), undefined);
  await first.lifecycle.transition("host", "drain", 1, 1, "drain");
  assert.equal(
    (await nodeB.resolveAssociated("host", 1)).did,
    "did:web:host.example",
  );
  assert.deepEqual(
    (await nodeB.associatedResources()).map((host) => host.id),
    ["host"],
  );
  assert.deepEqual((await metadata(handlers[1])).protected_resources, [
    "https://host.example",
  ]);
  const check = await first.checks.begin("staged", 1);
  const receipt = await first.checks.complete("staged", 1, check.attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  const attestation = await first.enrollment.attest("staged", {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: "attest-staged",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  await first.enrollment.associate("staged", {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: "associate-staged",
  });
  for (const handler of handlers)
    assert.deepEqual((await metadata(handler)).protected_resources, [
      "https://host.example",
      "https://staged.example",
    ]);
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const accounts = await createAccounts({
    db,
    placement: nodeA,
    config: {
      plcRecoveryKeyDid: offline.did(),
      plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
  });
  const purportedAccount = {
    pdsId: "host",
    pdsRevision: 1,
    pdsUrl: "https://host.example/",
  };
  assert.equal(
    (await accounts.resourceFor(purportedAccount)).did,
    "did:web:host.example",
  );
  await first.lifecycle.transition("host", "retire", 1, 2, "retire");
  for (const handler of handlers)
    assert.deepEqual((await metadata(handler)).protected_resources, [
      "https://staged.example",
    ]);
  assert.equal(
    (await nodeB.resolveAssociated("host", 1)).did,
    "did:web:host.example",
  );
  assert.equal(await nodeB.resolveLiveAssociated("host", 1), undefined);
  assert.equal(await nodeA.resolveLiveAssociated("host", 1), undefined);
  assert.equal(await accounts.resourceFor(purportedAccount), undefined);
});

test("callback verifier binds active host revision and irreversible revocation", async (t) => {
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { db, peer, first, second, trust } = await fixture(t);
  const hostA = await onboard(first, "host-a");
  const hostB = await onboard(first, "host-b");
  const nodeA = createPdsPlacement(
    db,
    () => trust,
    () => "policy",
  );
  const nodeB = createPdsPlacement(
    peer,
    () => trust,
    () => "policy",
  );
  assert.equal(
    await nodeA.verifyCallback(
      "host-a",
      1,
      "https://host-a.example/",
      hostA.inboundToken,
    ),
    true,
  );
  assert.equal(
    await nodeB.verifyCallback(
      "host-a",
      1,
      "https://host-a.example/",
      hostB.inboundToken,
    ),
    false,
  );
  assert.equal(
    await nodeB.verifyCallback(
      "host-a",
      1,
      "https://host-b.example/",
      hostA.inboundToken,
    ),
    false,
  );
  const nextToken = randomBytes(32).toString("base64url");
  await first.registry.stageHostWithCredentials(
    {
      host: {
        hostId: "candidate",
        serviceDid: "did:web:candidate.example",
        publicUrl: "https://candidate.example",
        internalUrl: "https://candidate.example",
        order: 1,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: nextToken,
      },
    },
    0,
    "stage-next",
  );
  assert.equal(
    await nodeB.verifyCallback(
      "candidate",
      1,
      "https://candidate.example/",
      nextToken,
    ),
    false,
  );
  assert.equal(
    await nodeB.verifyCallback(
      "host-a",
      1,
      "https://host-a.example/",
      hostA.inboundToken,
    ),
    true,
  );
  assert.deepEqual(await first.registry.revokeInbound("host-a", 1), {
    revoked: true,
  });
  assert.deepEqual(await second.registry.revokeInbound("host-a", 1), {
    revoked: true,
  });
  assert.equal(
    await nodeB.verifyCallback(
      "host-a",
      1,
      "https://host-a.example/",
      hostA.inboundToken,
    ),
    false,
  );
  assert.equal(
    await first.registry.readOutbound("host-a", 1),
    hostA.outboundPassword,
  );
  assert.equal(
    await nodeB.verifyCallback(
      "host-b",
      1,
      "https://host-b.example/",
      hostB.inboundToken,
    ),
    true,
  );
});

test("fresh serving phase requires intact association and records a single replayable transition", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { first, second, db, peer } = await fixture(t);
  const phase = createAuthorityPhase(db, first.lifecycle, async () => {});
  const other = createAuthorityPhase(peer, second.lifecycle, async () => {});
  assert.deepEqual(await phase.read(), { phase: "bootstrap", generation: 1 });
  await assert.rejects(
    phase.activate(1, "empty"),
    /AuthorityPhaseEnrollmentRequired/,
  );
  assert.equal((await db.read("authority_phase_events")).length, 0);
  await onboard(first, "host");
  const race = await Promise.allSettled([
    phase.activate(1, "first"),
    other.activate(1, "second"),
  ]);
  assert.equal(race.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal((await db.read("authority_phase_events")).length, 1);
  const winner = race[0].status === "fulfilled" ? "first" : "second";
  assert.deepEqual(await other.activate(1, winner), {
    phase: "registry-serving",
    generation: 2,
  });
  await assert.rejects(
    phase.activate(1, "new-command"),
    /AuthorityPhaseConflict/,
  );
  assert.deepEqual(await phase.read(), {
    phase: "registry-serving",
    generation: 2,
  });
});

test("authority phase admits lifecycle transitions only while serving", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, peer, first, second } = await fixture(t);
  const phase = createAuthorityPhase(db, first.lifecycle, async () => {});
  const other = createAuthorityPhase(peer, second.lifecycle, async () => {});
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  const command = ["host", "enable", 1, 0, "enable"];

  await assert.rejects(
    other.transitionPdsLifecycle(...command),
    /PdsLifecycleModeConflict/,
  );
  assert.equal((await first.registry.readHost("host")).lifecycle, "disabled");
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 0);

  await phase.activate(1, "activate");
  const enabled = await other.transitionPdsLifecycle(...command);
  assert.equal(enabled.lifecycle, "enabled");
  assert.deepEqual(await phase.transitionPdsLifecycle(...command), enabled);
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 1);
});

test("serving phase refuses superseded association policy", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  let policy = "policy";
  const { first, db } = await fixture(t, () => policy);
  await onboard(first, "host");
  policy = "other";
  await assert.rejects(
    createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
      1,
      "stale",
    ),
    /AuthorityPhaseEnrollmentRequired/,
  );
  assert.equal((await db.read("authority_phase_events")).length, 0);
});

test("phase audit failure rolls back the serving transition", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  const phase = createAuthorityPhase(db, first.lifecycle, async () => {});
  await failureTrigger(
    db,
    "phase_failure",
    "authority_phase_events",
    "Injected phase failure",
  );
  await assert.rejects(phase.activate(1, "fail"));
  assert.deepEqual(await phase.read(), { phase: "bootstrap", generation: 1 });
  await removeFailureTrigger(db, "phase_failure", "authority_phase_events");
  assert.deepEqual(await phase.activate(1, "retry"), {
    phase: "registry-serving",
    generation: 2,
  });
});

test("a suppressed phase update cannot create a success event", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  if (db.backend === "sqlite") {
    await db.execute(
      sql.raw(
        "CREATE TRIGGER phase_no_update BEFORE UPDATE ON authority_phase BEGIN SELECT RAISE(IGNORE); END",
      ),
      "run",
    );
  } else {
    await db.execute(
      sql.raw(
        "CREATE FUNCTION phase_no_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$",
      ),
      "run",
    );
    await db.execute(
      sql.raw(
        "CREATE TRIGGER phase_no_update BEFORE UPDATE ON authority_phase FOR EACH ROW EXECUTE FUNCTION phase_no_update()",
      ),
      "run",
    );
  }
  const phase = createAuthorityPhase(db, first.lifecycle, async () => {});
  await assert.rejects(
    phase.activate(1, "suppressed"),
    /AuthorityPhaseConflict/,
  );
  assert.deepEqual(await phase.read(), { phase: "bootstrap", generation: 1 });
  assert.equal((await db.read("authority_phase_events")).length, 0);
});

test("completed phase and command replay survive a connection restart", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, first, configuration } = await fixture(t);
  await onboard(first, "host");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "restart",
  );
  const before = await openDatabase(configuration);
  await before.close();
  const reopened = await openDatabase(configuration);
  try {
    const phase = createAuthorityPhase(
      reopened,
      first.lifecycle,
      async () => {},
    );
    assert.deepEqual(await phase.read(), {
      phase: "registry-serving",
      generation: 2,
    });
    assert.deepEqual(await phase.activate(1, "restart"), {
      phase: "registry-serving",
      generation: 2,
    });
    assert.equal((await reopened.read("authority_phase_events")).length, 1);
  } finally {
    await reopened.close();
  }
});

test("a serving phase fences new fresh-only enrollment across connections", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, peer, first, second } = await fixture(t);
  await onboard(first, "original");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate",
  );
  await db.set("unclassified-workflow", "entry", { value: "opaque" });
  await assert.rejects(
    onboard(second, "later"),
    /PdsEnrollmentReferencesUnmapped/,
  );
  assert.equal(
    (await peer.read("pds_host_enrollment_events")).filter(
      (event) => event.host_id === "later",
    ).length,
    0,
  );
  const host = await second.registry.readHost("later");
  assert.equal(host.association, "unassociated");
});

test("unconnected host proof distinguishes a mapped other account and fails closed on opaque journals", async (t) => {
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { db, first } = await fixture(t);
  await onboard(first, "other");
  await onboard(first, "candidate");
  const storage = createAccountStorage(db, registryHostAdmission(first));
  const row = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "other@example.test",
    handle: "other.example",
    pdsId: "other",
    pdsUrl: "https://other.example/",
    pdsRevision: 1,
    status: "active",
  };
  await storage.insertAccount(row);
  await db.transact(() => assertNoPdsHostReferences(db, "candidate"));
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "other")),
    /PdsEnrollmentReferencesExist/,
  );
  await db.set("unclassified-workflow", "entry", { value: "opaque" });
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "candidate")),
    /PdsEnrollmentReferencesUnmapped/,
  );
});

test("unconnected host proof refuses an account whose host mapping is not decoded", async (t) => {
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { db, first } = await fixture(t);
  await onboard(first, "other");
  await onboard(first, "candidate");
  const storage = createAccountStorage(db, registryHostAdmission(first));
  const row = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "other@example.test",
    handle: "other.example",
    pdsId: "other",
    pdsUrl: "https://other.example/",
    pdsRevision: 1,
    status: "active",
  };
  await storage.insertAccount(row);
  const [stored] = await db.read("accounts");
  const data = JSON.parse(stored.data);
  const refuses = async (change, pattern) =>
    assert.rejects(
      db.transact(async () => {
        await change();
        await assert.rejects(
          assertNoPdsHostReferences(db, "candidate"),
          pattern,
        );
        throw new Error("rollback-decoding");
      }),
      /rollback-decoding/,
    );
  const unmapped = /PdsEnrollmentReferencesUnmapped/;
  const setData = (value) => () =>
    db.update(
      "accounts",
      { data: typeof value === "string" ? value : JSON.stringify(value) },
      eq(db.tables.accounts.did, row.did),
    );
  for (const value of [
    "{",
    "null",
    "[]",
    "7",
    { ...data, pdsId: "candidate" },
    { ...data, pdsUrl: 7 },
    { ...data, pdsRevision: "1" },
    { ...data, pdsRevision: 0 },
    { ...data, pdsRevision: 1.5 },
    { ...data, pdsRevision: 9 },
  ])
    await refuses(setData(value), unmapped);
  // The mapped account stays acceptable once the host is only unassociated.
  await refuses(
    () =>
      db.update(
        "pds_hosts",
        { association: "unassociated" },
        eq(db.tables.pds_hosts.id, "other"),
      ),
    unmapped,
  );
  // Queued mail never blocks, whatever its purpose and kind.
  const mail = (purpose, kind) => () =>
    db.insert("mail_outbox", {
      id: `mail-${purpose}-${kind}`,
      recipient: "someone@example.test",
      purpose,
      message_kind: kind,
      state: "queued",
      created_at: 1,
      expires_at: 2,
      attempt_count: 0,
      next_attempt_at: 1,
    });
  await db.transact(async () => {
    await mail("sign-in", "otp")();
    await mail("pds-health", "admin")();
    await mail("sign-in", "admin")();
    await mail("pds-health", "otp")();
    await mail("recovery", "otp")();
    await assertNoPdsHostReferences(db, "candidate");
  });
});

test("serving authority permits an unrelated mapped account and refuses its host", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { db, first, second } = await fixture(t);
  await onboard(first, "other");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate",
  );
  const storage = createAccountStorage(db, registryHostAdmission(first));
  await storage.insertAccount({
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "other@example.test",
    handle: "other.example",
    pdsId: "other",
    pdsUrl: "https://other.example/",
    pdsRevision: 1,
    status: "active",
  });
  await onboard(second, "later");
  await assert.rejects(
    first.lifecycle.transition("other", "retire", 1, 0, "retire-other"),
    /PdsRetirementBlocked/,
  );
  const retired = await second.lifecycle.transition(
    "later",
    "retire",
    1,
    0,
    "retire-later",
  );
  assert.equal(retired.lifecycle, "retired");
});

test("retirement observes a concurrently committed account writer under the authority lock", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { db, first, second } = await fixture(t);
  await onboard(first, "host");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate",
  );
  const storage = createAccountStorage(db, registryHostAdmission(first));
  let release, entered;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const writer = db.transact(async () => {
    await storage.insertAccount({
      did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      email: "host@example.test",
      handle: "host.example",
      pdsId: "host",
      pdsUrl: "https://host.example/",
      pdsRevision: 1,
      status: "active",
    });
    entered();
    await waiting;
  });
  await started;
  const retirement = second.lifecycle.transition(
    "host",
    "retire",
    1,
    0,
    "retire",
  );
  release();
  await writer;
  await assert.rejects(retirement, /PdsRetirementBlocked/);
  assert.equal((await second.registry.readHost("host")).lifecycle, "disabled");
});

test("host proof refuses staged account revision and a historical internal endpoint alias", async (t) => {
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { db, first } = await fixture(t);
  await onboard(first, "other");
  await onboard(first, "candidate");
  const revision = await first.registry.stageHost(
    {
      hostId: "staged",
      serviceDid: "did:web:staged.example",
      publicUrl: "https://staged.example",
      internalUrl: "https://staged-internal.example",
      order: 1,
    },
    0,
    "stage-only",
  );
  const storage = createAccountStorage(db, registryHostAdmission(first));
  await storage.insertAccount({
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "other@example.test",
    handle: "other.example",
    pdsId: "staged",
    pdsUrl: revision.publicUrl,
    pdsRevision: revision.revision,
    status: "active",
  });
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "candidate")),
    /PdsEnrollmentReferencesUnmapped/,
  );
  await db.execute(
    sql`UPDATE accounts SET pds_id = 'other', data = ${JSON.stringify({ did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", email: "other@example.test", handle: "other.example", pdsId: "other", pdsUrl: "https://other.example/", pdsRevision: 1, status: "active" })} WHERE pds_id = 'staged'`,
    "run",
  );
  await db.execute(
    sql`UPDATE pds_host_revisions SET internal_url = 'https://candidate.example/' WHERE host_id = 'other' AND revision = 1`,
    "run",
  );
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "candidate")),
    /PdsEnrollmentReferencesExist/,
  );
});

test("retirement rejects a conflicting extra authority phase marker", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, first } = await fixture(t);
  await onboard(first, "host");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate",
  );
  await db.insert("authority_phase", {
    id: 2,
    phase: "registry-serving",
    generation: 2,
  });
  await assert.rejects(
    first.lifecycle.transition("host", "retire", 1, 0, "retire"),
    /PdsLifecycleModeConflict/,
  );
  assert.equal((await first.registry.readHost("host")).lifecycle, "disabled");
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 0);
});

test("no mail row is a host reference", async (t) => {
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { db, first } = await fixture(t);
  await onboard(first, "candidate");
  await db.insert("mail_outbox", {
    id: "browser-otp",
    recipient: "fixture@example.test",
    purpose: "sign-in",
    message_kind: "otp",
    code: "fixture",
    state: "queued",
    created_at: 1,
    expires_at: 100,
    attempt_count: 0,
    next_attempt_at: 1,
    claim_version: 0,
    delivery_uncertain: false,
  });
  await db.transact(() => assertNoPdsHostReferences(db, "candidate"));
  await db.update("mail_outbox", { purpose: "unknown" });
  await db.transact(() => assertNoPdsHostReferences(db, "candidate"));
});

test("enable is refused while a drain run is active, and after a cancel brings placement back while a started move is still finishing", async (t) => {
  const { db } = await fixture(t);
  const seeded = await seedRegistry(db, [
    {
      id: "source",
      did: "did:web:source.example",
      url: "https://source.example",
    },
    {
      id: "target",
      did: "did:web:target.example",
      url: "https://target.example",
    },
  ]);
  const { lifecycle, registry } = seeded;
  const drains = createPdsDrainStore(db, lifecycle);
  const run = await drains.start("source", {
    revision: 1,
    expectedLifecycleVersion: 1,
    targetHostId: "target",
    commandKey: "drain-source",
  });
  // The run's one move has started, and outlasts the run.
  const now = await db.databaseTime();
  await db.insert("pds_host_drain_items", {
    drain_id: run.id,
    did: "did:web:alice.example",
    state: "admitted",
    transfer_id: "transfer-1",
    last_error_code: null,
    created_at: now,
    updated_at: now,
  });
  // A move exists under its id once the move journal holds a row for it.
  await db.insert("key_value_state", {
    namespace: "migration:history",
    key: "transfer-1",
    value: "opaque",
  });
  // The start moved the host from enabled to draining.
  assert.equal((await registry.readHost("source")).lifecycleVersion, 2);
  const enable = (commandKey) =>
    lifecycle.transition("source", "enable", 1, 2, commandKey);
  const candidates = async () =>
    (await lifecycle.candidates()).map((host) => host.hostId);
  await assert.rejects(enable("enable-during-run"), {
    message: "PdsDrainConflict",
  });
  assert.equal((await registry.readHost("source")).lifecycle, "draining");
  assert.deepEqual(await candidates(), ["target"]);
  assert.equal(
    (await drains.cancel("source", run.id, run.version)).finishing,
    1,
  );
  // The move is still finishing: that alone does not hold placement back.
  const enabled = await enable("enable-after-cancel");
  assert.equal(enabled.lifecycle, "enabled");
  assert.equal(enabled.lifecycleVersion, 3);
  assert.deepEqual(await candidates(), ["source", "target"]);
  assert.deepEqual((await drains.read("source")).counts, {
    pending: 0,
    admitted: 1,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  // The refused command left no event behind.
  assert.ok(
    !(await db.read("pds_host_lifecycle_events")).some(
      (event) => event.command_key === "enable-during-run",
    ),
  );
});

test("a draining host a signup tried to use and was refused retires once its account is gone and released, and another host is still associated", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { createPdsPlacement } =
    await import("../../dist/src/database/drizzle/pds-placement.js");
  const { createPdsRetention } =
    await import("../../dist/src/database/drizzle/pds-retention.js");
  const { readRetirementBlockers } =
    await import("../../dist/src/database/drizzle/pds-retirement-blockers.js");
  const { assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const verifier = {
    targets: new Map([["https://host.example", ["127.0.0.1"]]]),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const { db, first, second, trust } = await fixture(t, policyFor);
  await onboard(first, "host");
  await sample(first, "host", true);
  await sample(first, "host", true);
  await first.lifecycle.transition("host", "enable", 1, 0, "enable");
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "serve",
  );
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const signingKey = await Secp256k1Keypair.create();
  const config = {
    plcRecoveryKeyDid: offline.did(),
    plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
    plcUrl: "https://plc.example",
    handleDomains: [".example"],
  };
  const placement = createPdsPlacement(db, () => trust, policyFor);
  const calls = [];
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () =>
      queueMicrotask(() => {
        const { pathname } = new URL(url);
        calls.push(pathname);
        let result = {};
        if (pathname.endsWith("reserveSigningKey"))
          result = { signingKey: signingKey.did() };
        else if (pathname.endsWith("reserveKemKey"))
          result = { kemKey: signingKey.did() };
        const response = Readable.from([JSON.stringify(result)]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      });
    return request;
  });
  const accounts = await createAccounts({
    db,
    config,
    placement,
    registryVerifier: verifier,
  });
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  // The account the host held is gone; its deleted row is what it keeps.
  await createAccountStorage(db, registryHostAdmission(first)).insertAccount({
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "gone@example.test",
    handle: "gone.example",
    pdsId: "host",
    pdsUrl: "https://host.example/",
    pdsRevision: 1,
    status: "deleted",
  });
  const keyCalls = () =>
    calls.filter((path) => path.endsWith("reserveSigningKey")).length;
  assert.equal(keyCalls(), 0);

  // The host drains between the next signup's reservation and its dispatch.
  const reserve = placement.reserve;
  placement.reserve = async (...args) => {
    const reservation = await reserve(...args);
    await first.lifecycle.transition("host", "drain", 1, 1, "drain-host");
    return reservation;
  };
  const bob = { email: "bob@example.test", handle: "bob.example" };
  await assert.rejects(
    accounts.create({ ...bob, pdsId: "host", pdsSelection: "implicit" }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.deepEqual(
    (await db.read("pds_placement_reservations")).map((row) => row.state),
    ["released"],
  );
  assert.equal(await db.get("registration:intents", bob.email), null);
  assert.equal(await accounts.pendingRegistration(bob.email), null);

  // A later signup is refused at its reservation: nothing is reserved.
  const carol = { email: "carol@example.test", handle: "carol.example" };
  await assert.rejects(
    accounts.create({ ...carol, pdsId: "host", pdsSelection: "implicit" }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.equal((await db.read("pds_placement_reservations")).length, 1);
  assert.equal(await db.get("registration:intents", carol.email), null);
  assert.equal((await db.read("operation_admissions")).length, 0);
  assert.equal(keyCalls(), 0);

  // The deleted row keeps the host until the operator releases it.
  const retired = () =>
    first.lifecycle.transition("host", "retire", 1, 2, "retire-host");
  await assert.rejects(
    retired(),
    /PdsRetirementBlocked|PdsEnrollmentReferencesExist/,
  );
  const report = await readRetirementBlockers(db, "host");
  await createPdsRetention(db).release("host", {
    expectedLifecycleVersion: (await first.registry.readHost("host"))
      .lifecycleVersion,
    expectedObligations: {
      retainedSources: report.retention.retainedSources,
      reservedKeys: report.retention.reservedKeys,
      deletedAccounts: report.deletedAccounts,
    },
    acknowledgements: {
      returnNoLongerPossible: true,
      operatorOwnsPdsDataAndBackups: true,
      spacesDataNotCarried: true,
    },
    commandKey: "release-host",
  });
  assert.equal((await retired()).lifecycle, "retired");
  assert.equal(keyCalls(), 0);

  await onboard(second, "later");
  await db.transact(() => assertNoPdsHostReferences(db, "later"));
});

async function onboardExistingStock(
  node,
  id,
  { order = 1, exportDigest = "a".repeat(64), expectedAccountCount = 4 } = {},
) {
  const { registry, checks, enrollment } = node;
  const credentials = {
    outboundPassword: randomBytes(32).toString("base64url"),
    inboundToken: randomBytes(32).toString("base64url"),
  };
  await registry.stageHostWithCredentials(
    {
      host: {
        hostId: id,
        serviceDid: `did:web:${id}.example`,
        publicUrl: `https://${id}.example`,
        internalUrl: `https://${id}.example`,
        order,
      },
      credentials,
    },
    0,
    `stage-${id}`,
  );
  const attempt = await checks.begin(id, 1);
  const receipt = await checks.complete(id, 1, attempt.attemptId, {
    ...okObservation,
  });
  const attestation = await enrollment.attest(id, {
    revision: 1,
    receiptId: receipt.receiptId,
    idempotencyKey: `attest-${id}`,
    onboardingMode: "existing-stock",
    exportDigest,
    expectedAccountCount,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  await enrollment.associate(id, {
    revision: 1,
    attestationId: attestation.attestationId,
    idempotencyKey: `associate-${id}`,
  });
  return credentials;
}

test("enable refuses an existing-stock host with PdsImportIncomplete while import_state is pending and succeeds once complete", async (t) => {
  const { db, first } = await fixture(t);
  await onboardExistingStock(first, "existing");
  await sample(first, "existing", true);
  await sample(first, "existing", true);

  await assert.rejects(
    first.lifecycle.transition("existing", "enable", 1, 0, "enable-pending"),
    { message: "PdsImportIncomplete" },
  );
  assert.equal(
    (await first.registry.readHost("existing")).lifecycle,
    "disabled",
  );
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 0);

  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "existing"),
  );
  const enabled = await first.lifecycle.transition(
    "existing",
    "enable",
    1,
    0,
    "enable-complete",
  );
  assert.equal(enabled.lifecycle, "enabled");
  assert.equal(enabled.importState, "complete");
});

test("mode change to stagedIncomingMigration refuses while import_state is pending or an open import exists and succeeds once complete", async (t) => {
  const { db, first } = await fixture(t);
  await onboardExistingStock(first, "existing");
  const now = await db.databaseTime();

  const stageModeChange = (expectedRevision, key) =>
    first.registry.stageHostWithCredentials(
      {
        host: {
          hostId: "existing",
          serviceDid: "did:web:existing.example",
          publicUrl: "https://existing.example",
          internalUrl: "https://existing.example",
          order: 1,
          stagedIncomingMigration: true,
        },
        credentials: {},
      },
      expectedRevision,
      key,
    );

  // Blocked at stage while import_state === "pending".
  await assert.rejects(stageModeChange(1, "mode-pending"), {
    message: "PdsModeChangeBlocked",
  });
  assert.equal((await first.registry.readHost("existing")).revision, 1);

  // Still blocked at stage if import_state is "complete" but an open import row exists.
  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "existing"),
  );
  await db.insert("pds_host_imports", {
    id: "open-import",
    host_id: "existing",
    revision: 1,
    export_digest: "a".repeat(64),
    expected_count: 4,
    imported_count: 1,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "open-import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  await assert.rejects(stageModeChange(1, "mode-open-import"), {
    message: "PdsModeChangeBlocked",
  });

  // Closing the import unblocks staging the mode change.
  await db.update(
    "pds_host_imports",
    { state: "completed", completed_at: now },
    eq(db.tables.pds_host_imports.id, "open-import"),
  );
  const staged = await stageModeChange(1, "mode-after-complete");
  assert.equal(staged.revision, 2);
  assert.equal(staged.stagedIncomingMigration, true);

  // Also blocked at promote if a new open import or pending state appears after staging.
  const attempt = await first.checks.begin("existing", 2);
  const receipt = await first.checks.complete(
    "existing",
    2,
    attempt.attemptId,
    okObservation,
  );
  await db.insert("pds_host_imports", {
    id: "open-before-promote",
    host_id: "existing",
    revision: 1,
    export_digest: "b".repeat(64),
    expected_count: 2,
    imported_count: 0,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "open-before-promote",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  await assert.rejects(
    first.enrollment.promote("existing", {
      revision: 2,
      receiptId: receipt.receiptId,
      idempotencyKey: "promote-blocked",
      configurationApplied: true,
      restartedBeforeCheck: true,
      modeDeclared: true,
    }),
    { message: "PdsModeChangeBlocked" },
  );

  await db.update(
    "pds_host_imports",
    { state: "cancelled", completed_at: now },
    eq(db.tables.pds_host_imports.id, "open-before-promote"),
  );
  const promoted = await first.enrollment.promote("existing", {
    revision: 2,
    receiptId: receipt.receiptId,
    idempotencyKey: "promote-ok",
    configurationApplied: true,
    restartedBeforeCheck: true,
    modeDeclared: true,
  });
  assert.deepEqual(promoted.changes, ["mode"]);
  assert.equal((await first.registry.readHost("existing")).activeRevision, 2);
});

test("bootstrap and serving reference-proof guards gate pending/open imports, allow completed/cancelled retirement, and fail closed on unmapped import rows", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { assertNoPdsAuthorityReferences, assertNoPdsHostReferences } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { db, first } = await fixture(t);

  // Bootstrap guard: pending import_state blocks assertNoPdsAuthorityReferences.
  await onboardExistingStock(first, "existing");
  await assert.rejects(
    db.transact(() => assertNoPdsAuthorityReferences(db)),
    { message: "PdsEnrollmentReferencesExist" },
  );

  // Mark existing host complete so authority phase can activate into serving.
  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "existing"),
  );
  await db.transact(() => assertNoPdsAuthorityReferences(db));

  // Bootstrap guard refuses unmapped pds_hosts.import_state values.
  const proxyDb = (overrides) =>
    new Proxy(db, {
      get(target, prop) {
        if (prop === "read") {
          return async (table, options) => {
            if (Object.hasOwn(overrides, table)) {
              const rows = await target.read(table, options);
              return overrides[table](rows);
            }
            return target.read(table, options);
          };
        }
        return target[prop];
      },
    });
  await assert.rejects(
    assertNoPdsAuthorityReferences(
      proxyDb({
        pds_hosts: (rows) =>
          rows.map((row) => ({ ...row, import_state: "corrupted" })),
      }),
    ),
    { message: "PdsEnrollmentReferencesUnmapped" },
  );

  const now = await db.databaseTime();
  // Bootstrap guard blocks if pds_host_imports or pds_host_import_items has any row.
  await db.insert("pds_host_imports", {
    id: "boot-import",
    host_id: "existing",
    revision: 1,
    export_digest: "c".repeat(64),
    expected_count: 1,
    imported_count: 1,
    trust_unconfirmed_emails: false,
    state: "completed",
    command_key: "boot-import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: now,
  });
  await assert.rejects(
    db.transact(() => assertNoPdsAuthorityReferences(db)),
    { message: "PdsEnrollmentReferencesExist" },
  );

  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate-serving",
  );

  // Add an import item under the completed import; host has 0 accounts.
  await db.insert("pds_host_import_items", {
    import_id: "boot-import",
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "alice.example.test",
    email: "alice@example.test",
    email_confirmed: true,
    browser_bound: false,
    account_status: "active",
    outcome: "imported",
    error_code: null,
    payload_digest: "d".repeat(64),
    created_at: now,
  });

  // Unmapped / orphan / invalid import rows fail closed with PdsEnrollmentReferencesUnmapped.
  await assert.rejects(
    assertNoPdsHostReferences(
      proxyDb({
        pds_hosts: (rows) =>
          rows.map((row) => ({ ...row, import_state: "corrupted" })),
      }),
      "existing",
    ),
    { message: "PdsEnrollmentReferencesUnmapped" },
  );
  await assert.rejects(
    assertNoPdsHostReferences(
      proxyDb({
        pds_host_imports: (rows) =>
          rows.map((row) => ({ ...row, state: "bogus" })),
      }),
      "existing",
    ),
    { message: "PdsEnrollmentReferencesUnmapped" },
  );
  // Full reference check sees completed import as history (refuses fresh reuse of same host ID).
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "existing")),
    { message: "PdsEnrollmentReferencesExist" },
  );

  // Open import or pending import_state blocks retirement as placement reference.
  await db.insert("pds_host_imports", {
    id: "open-serving-import",
    host_id: "existing",
    revision: 1,
    export_digest: "e".repeat(64),
    expected_count: 2,
    imported_count: 0,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "open-serving-import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  await assert.rejects(
    first.lifecycle.transition("existing", "retire", 1, 0, "retire-open"),
    { message: "PdsRetirementBlocked" },
  );

  // Cancelling the open import (leaving completed + cancelled history and 0 accounts) allows retirement.
  await db.update(
    "pds_host_imports",
    { state: "cancelled", completed_at: now },
    eq(db.tables.pds_host_imports.id, "open-serving-import"),
  );
  const retired = await first.lifecycle.transition(
    "existing",
    "retire",
    1,
    0,
    "retire-after-cancel",
  );
  assert.equal(retired.lifecycle, "retired");
});

test("successor reports an unfinished import and the mode-change guard refuses from the same result", async (t) => {
  const { assertNoUnfinishedModeWork, unfinishedModeWork } =
    await import("../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { db, first } = await fixture(t);
  await onboardExistingStock(first, "existing");
  const now = await db.databaseTime();
  const guarded = () =>
    db.transact(() => assertNoUnfinishedModeWork(db, "existing"));
  const reported = async () => {
    const { unfinished } = await first.enrollment.successor("existing");
    assert.deepEqual(unfinished, await unfinishedModeWork(db, "existing"));
    return unfinished.import;
  };

  assert.equal(await reported(), "pending");
  await assert.rejects(guarded(), { message: "PdsModeChangeBlocked" });

  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "existing"),
  );
  assert.equal(await reported(), "none");
  await guarded();

  await db.insert("pds_host_imports", {
    id: "open-import",
    host_id: "existing",
    revision: 1,
    export_digest: "a".repeat(64),
    expected_count: 4,
    imported_count: 1,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "open-import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  assert.equal(await reported(), "open");
  await assert.rejects(guarded(), { message: "PdsModeChangeBlocked" });

  await db.update(
    "pds_host_imports",
    { state: "completed", completed_at: now },
    eq(db.tables.pds_host_imports.id, "open-import"),
  );
  assert.equal(await reported(), "none");
  await guarded();
});

test("a serving host with a completed import and items does not stop another host from attesting and associating", async (t) => {
  const { createAuthorityPhase } =
    await import("../../dist/src/database/drizzle/authority-phase.js");
  const { db, first } = await fixture(t);
  await onboardExistingStock(first, "imported");
  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "imported"),
  );
  const now = await db.databaseTime();
  await db.insert("pds_host_imports", {
    id: "done-import",
    host_id: "imported",
    revision: 1,
    export_digest: "c".repeat(64),
    expected_count: 1,
    imported_count: 1,
    trust_unconfirmed_emails: false,
    state: "completed",
    command_key: "done-import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: now,
  });
  await db.insert("pds_host_import_items", {
    import_id: "done-import",
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "alice.example.test",
    email: "alice@example.test",
    email_confirmed: true,
    browser_bound: false,
    account_status: "active",
    outcome: "imported",
    error_code: null,
    payload_digest: "d".repeat(64),
    created_at: now,
  });
  await createAuthorityPhase(db, first.lifecycle, async () => {}).activate(
    1,
    "activate-serving",
  );

  await onboard(first, "empty", 2);
  await onboardExistingStock(first, "existing", { order: 3 });
  assert.equal(
    (await first.registry.readHost("empty")).association,
    "associated",
  );
  const existing = await first.registry.readHost("existing");
  assert.equal(existing.association, "associated");
  assert.equal(existing.importState, "pending");
});

test("the database refuses an import state on a host that is not existing-stock, and import items outside their bounds", async (t) => {
  const { db, first } = await fixture(t);
  await onboard(first, "empty");
  await assert.rejects(
    db.update(
      "pds_hosts",
      { import_state: "pending" },
      eq(db.tables.pds_hosts.id, "empty"),
    ),
  );
  await assert.rejects(
    db.update(
      "pds_hosts",
      { import_state: "complete" },
      eq(db.tables.pds_hosts.id, "empty"),
    ),
  );
  const host = await first.registry.readHost("empty");
  assert.equal(host.importState, "none");
  const now = await db.databaseTime();
  const item = {
    import_id: "no-such-import",
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "alice.example.test",
    email: "alice@example.test",
    email_confirmed: true,
    browser_bound: false,
    account_status: "active",
    outcome: "imported",
    error_code: null,
    payload_digest: "d".repeat(64),
    created_at: now,
  };
  await assert.rejects(db.insert("pds_host_import_items", item));
  await db.insert("pds_host_imports", {
    id: "import",
    host_id: "empty",
    revision: 1,
    export_digest: "c".repeat(64),
    expected_count: 1,
    imported_count: 0,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "import",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  for (const bad of [{ outcome: "unknown" }, { account_status: "unknown" }])
    await assert.rejects(
      db.insert("pds_host_import_items", {
        ...item,
        import_id: "import",
        ...bad,
      }),
    );
  await db.insert("pds_host_import_items", { ...item, import_id: "import" });
});

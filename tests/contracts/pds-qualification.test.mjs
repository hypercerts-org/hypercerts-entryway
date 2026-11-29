import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAuthorityPhase } from "../../dist/src/database/drizzle/authority-phase.js";
import { createControllerChallenges } from "../../dist/src/database/drizzle/controller-challenges.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsQualificationStore } from "../../dist/src/database/drizzle/pds-qualification.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createPdsQualification } from "../../dist/src/features/pds-registry/qualification.js";
import { mountPdsRegistryRoutes } from "../../dist/src/features/pds-registry/routes.mjs";
import {
  ControllerBindingVerifier,
  controllerBindingBytes,
} from "../../dist/src/pds/deployment-controller-contract.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const request = {
  revision: 1,
  requestKey: "request-one",
  method: "com.atproto.server.createAccount",
  intentDigest: digest,
};
const keys = generateKeyPairSync("ed25519");
const denied = { message: "PdsQualificationDenied" };
const conflict = { message: "PdsQualificationConflict" };

function stageRequest(hostId, expectedRevision = 0, staged = true) {
  return {
    host: {
      hostId,
      serviceDid: `did:web:${hostId}.example`,
      publicUrl: `https://${hostId}.example/`,
      internalUrl: `https://${hostId}.internal/`,
      stagedIncomingMigration: staged,
      order: 1,
    },
    credentials: {
      inboundToken: randomBytes(32).toString("base64url"),
      outboundPassword: randomBytes(32).toString("base64url"),
    },
    expectedRevision,
    idempotencyKey: `stage-${expectedRevision}`,
  };
}

function stageWithCredentials(registry, body) {
  const { host, credentials, expectedRevision, idempotencyKey } = body;
  return registry.stageHostWithCredentials(
    { host, credentials },
    expectedRevision,
    idempotencyKey,
  );
}

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pds-qualification-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(configuration, "registry-bootstrap");
  const second = await openDatabase(configuration, "registry-bootstrap");
  t.after(async () => {
    await second.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "test-key",
    plcRotationKeyDid: "did:key:test-key",
  };
  const registryAt = (connection) =>
    createPdsRegistry(connection, keyring, () => trust);
  const registry = registryAt(db);
  const peer = configuration.backend === "sqlite" ? db : second;
  const peerRegistry = registryAt(peer);
  const stage = (hostId, expectedRevision = 0, staged = true) =>
    stageWithCredentials(
      registry,
      stageRequest(hostId, expectedRevision, staged),
    );
  const firstStage = stageRequest("host");
  await stageWithCredentials(registry, firstStage);
  const bindingChange = {};
  let describes = 0;
  const operation = (connection, beforeBindingReturns) => {
    const challenges = createControllerChallenges(connection);
    const verifier = new ControllerBindingVerifier(
      new Map([["controller", new Map([["test-key", keys.publicKey]])]]),
      challenges.consume,
    );
    return createPdsQualification(
      createPdsQualificationStore(
        connection,
        registryAt(connection),
        () => trust,
      ),
      async (context) => {
        describes++;
        const { expected, expiresAt } = await challenges.issue(
          {
            ...context,
            issuer: "controller",
            audience: "fleet",
            deploymentId: `deployment-${context.hostId}`,
            controllerEpoch: "epoch",
          },
          29_000,
        );
        const statement = {
          version: 1,
          ...expected,
          keyId: "test-key",
          purpose: "describe-binding",
          routeId: "route",
          generation: 1,
          imageDigest: digest,
          configDigest: digest,
          launcherDigest: digest,
          incarnation: "pds-process",
          // The in-process signer and verifier share the Node clock.
          observedAt: Date.now(),
          expiresAt,
          ...bindingChange,
        };
        const signature = sign(
          null,
          controllerBindingBytes(statement),
          keys.privateKey,
        ).toString("base64url");
        const binding = await verifier.verify(
          JSON.stringify({ ...statement, signature }),
          expected,
          Date.now,
        );
        await beforeBindingReturns?.();
        return binding;
      },
    );
  };
  return {
    db,
    configuration,
    registry,
    peerRegistry,
    firstStage,
    stage,
    keyring,
    trust,
    bindingChange,
    describes: () => describes,
    operation,
    left: operation(db),
    right: operation(second),
    concurrent: operation(peer),
  };
}

test("qualification authorization and consumption survive contention and restart", async (t) => {
  const { db, configuration, left, concurrent, operation, registry } =
    await fixture(t);
  const contenders = await Promise.all([
    left.request("host", request),
    concurrent.request("host", request),
  ]);
  const [issued] = contenders.filter((attempt) => attempt.grant);
  assert.equal(contenders.filter((attempt) => attempt.grant).length, 1);
  assert.match(issued.grant, /^ewq_/);
  for (const attempt of contenders)
    assert.deepEqual(attempt.scope, issued.scope);
  assert.equal(
    issued.scope.manifestDigest,
    `sha256:${(await registry.readManifest("host", 1)).fingerprint}`,
  );
  const [stored] = await db.read("pds_qualification_attempts");
  assert.ok(!JSON.stringify(stored).includes(issued.grant));

  const spends = await Promise.allSettled([
    left.consume(issued.scope, issued.grant),
    concurrent.consume(issued.scope, issued.grant),
  ]);
  assert.equal(spends.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(
    spends.find(({ status }) => status === "fulfilled").value.state,
    "possibly-dispatched",
  );
  const reopened = await openDatabase(configuration, "registry-bootstrap");
  try {
    const resumed = operation(reopened);
    await assert.rejects(resumed.consume(issued.scope, issued.grant), denied);
    const retry = await resumed.request("host", request);
    assert.equal(retry.state, "possibly-dispatched");
    assert.deepEqual(retry.scope, issued.scope);
    assert.ok(!Object.hasOwn(retry, "grant"));
    await assert.rejects(
      resumed.request("host", { ...request, requestKey: "new-command" }),
      conflict,
    );
  } finally {
    await reopened.close();
  }
  assert.deepEqual(await registry.readHost("host"), {
    hostId: "host",
    revision: 1,
    association: "unassociated",
    order: 1,
    lifecycle: "disabled",
    lifecycleVersion: 0,
    activeRevision: null,
    stagedRevision: 1,
  });
});

test("qualification grant only spends the exact method, intent, host, revision and deployment", async (t) => {
  const { left, right, bindingChange, describes } = await fixture(t);
  const { scope, grant } = await left.request("host", request);
  const before = describes();
  for (const changed of [
    { revision: 2 },
    { method: "com.atproto.server.activateAccount" },
    { intentDigest: `sha256:${"b".repeat(64)}` },
    { deployment: { ...scope.deployment, hostId: "another-host" } },
    {
      deployment: {
        ...scope.deployment,
        publicEndpoint: "https://elsewhere.example/",
      },
    },
  ])
    await assert.rejects(
      right.consume({ ...scope, ...changed }, grant),
      denied,
    );
  await assert.rejects(right.consume(scope, "global-admin-fixture"), denied);
  await assert.rejects(
    right.consume(scope, randomBytes(32).toString("base64url")),
    denied,
  );
  assert.equal(describes(), before);
  await assert.rejects(
    left.request("host", {
      ...request,
      method: "com.atproto.server.activateAccount",
    }),
    conflict,
  );
  for (const change of [
    { incarnation: "restarted" },
    { generation: 2 },
    { routeId: "route-changed" },
    { imageDigest: `sha256:${"c".repeat(64)}` },
    { configDigest: `sha256:${"c".repeat(64)}` },
    { launcherDigest: `sha256:${"c".repeat(64)}` },
  ]) {
    Object.assign(bindingChange, change);
    await assert.rejects(right.consume(scope, grant), conflict);
    for (const key of Object.keys(change)) delete bindingChange[key];
  }
  assert.equal(
    (await right.consume(scope, grant)).state,
    "possibly-dispatched",
  );
});

test("qualification refuses stale revisions, expired grants and absent staged manifests", async (t) => {
  const { db, left, stage, trust } = await fixture(t);
  await stage("stock", 0, false);
  await assert.rejects(left.request("stock", request), conflict);
  const { scope, grant } = await left.request("host", request);
  await db.update(
    "pds_qualification_attempts",
    { expires_at: await db.databaseTime() },
    eq(db.tables.pds_qualification_attempts.id, scope.attemptId),
  );
  await assert.rejects(left.consume(scope, grant), denied);
  assert.equal((await left.request("host", request)).state, "expired");
  const replacement = await left.request("host", {
    ...request,
    requestKey: "explicit-reapproval",
  });
  trust.issuer = "https://changed.example";
  await assert.rejects(
    left.consume(replacement.scope, replacement.grant),
    conflict,
  );
  trust.issuer = "https://entryway.example";
  await stage("host", 1);
  await assert.rejects(
    left.consume(replacement.scope, replacement.grant),
    conflict,
  );
  await assert.rejects(
    left.request("host", { ...request, requestKey: "cannot-authorize-stale" }),
    conflict,
  );
});

test("consumption and restaging serialize; a committed spend keeps its candidate and exact replays", async (t) => {
  const { db, registry, peerRegistry, firstStage, keyring, left, operation } =
    await fixture(t);
  const originalHost = await registry.readHost("host");
  const originalRevision = await registry.readHostRevision("host", 1);
  const originalManifest = await registry.readManifest("host", 1);
  const originalCredentials = await db.read("pds_host_credentials");
  const { scope, grant } = await left.request("host", request);
  const consuming = Promise.withResolvers();
  const commit = Promise.withResolvers();
  const spender = operation({
    ...db,
    async update(table, ...args) {
      const count = await db.update(table, ...args);
      if (table === "pds_qualification_attempts") {
        consuming.resolve();
        await commit.promise;
      }
      return count;
    },
  });
  const spending = spender.consume(scope, grant);
  // Fail promptly if consume rejects before reaching the database write.
  await Promise.race([consuming.promise, spending]);
  const stock = stageRequest("host", 1, false);
  const restaging = stageWithCredentials(peerRegistry, stock);
  commit.resolve();
  const [spent, staged] = await Promise.allSettled([spending, restaging]);
  assert.equal(spent.status, "fulfilled");
  assert.equal(spent.value.state, "possibly-dispatched");
  assert.equal(staged.status, "rejected");
  assert.equal(staged.reason.message, conflict.message);
  const [attempt] = await db.read("pds_qualification_attempts");
  assert.ok(attempt.consumed_at !== null);

  // Expiry is not evidence that the write did not dispatch.
  await db.update(
    "pds_qualification_attempts",
    { expires_at: attempt.issued_at },
    eq(db.tables.pds_qualification_attempts.id, scope.attemptId),
  );
  await assert.rejects(
    peerRegistry.stageHost(
      { ...stock.host, stagedIncomingMigration: true },
      1,
      "bare-stage",
    ),
    conflict,
  );
  const handlers = new Map();
  mountPdsRegistryRoutes({
    app: { get() {}, post: (path, handler) => handlers.set(path, handler) },
    config: { pds: [] },
    registry: peerRegistry,
    keyring,
    admin: async () => {},
  });
  await assert.rejects(
    handlers.get("/admin/pds-registry/hosts")({ body: stock }, {}, (error) => {
      throw error;
    }),
    { status: 409, error: "OperationConflict", message: /still unresolved/ },
  );
  await assert.rejects(
    stageWithCredentials(peerRegistry, {
      ...firstStage,
      credentials: stock.credentials,
    }),
    { message: "PdsHostIdempotencyConflict" },
  );
  assert.deepEqual(
    await stageWithCredentials(peerRegistry, firstStage),
    originalRevision,
  );
  assert.deepEqual(await peerRegistry.readHost("host"), originalHost);
  assert.deepEqual(
    await peerRegistry.readManifest("host", 1),
    originalManifest,
  );
  assert.deepEqual(await db.read("pds_host_credentials"), originalCredentials);
  assert.equal(await peerRegistry.readHostRevision("host", 2), undefined);
  assert.equal((await db.read("pds_host_stage_requests")).length, 1);
  assert.deepEqual(await db.read("pds_qualification_attempts"), [
    { ...attempt, expires_at: attempt.issued_at },
  ]);
  const replay = await left.request("host", request);
  assert.equal(replay.state, "possibly-dispatched");
  assert.deepEqual(replay.scope, scope);
  assert.ok(!Object.hasOwn(replay, "grant"));
});

test("restaging an unconsumed offer prevents consumption after controller preflight", async (t) => {
  const { db, registry, peerRegistry, operation, left } = await fixture(t);
  const { scope, grant } = await left.request("host", request);
  const pending = await db.read("pds_qualification_attempts");
  const describing = Promise.withResolvers();
  const described = Promise.withResolvers();
  const spending = operation(db, async () => {
    describing.resolve();
    await described.promise;
  }).consume(scope, grant);
  await Promise.race([describing.promise, spending]);
  const refused = assert.rejects(spending, conflict);
  try {
    const next = await stageWithCredentials(
      peerRegistry,
      stageRequest("host", 1),
    );
    assert.equal(next.revision, 2);
  } finally {
    described.resolve();
  }
  await refused;
  assert.deepEqual(await db.read("pds_qualification_attempts"), pending);
  const replay = await left.request("host", request);
  assert.deepEqual(replay.scope, scope);
  assert.ok(!Object.hasOwn(replay, "grant"));
  assert.equal((await registry.readHost("host")).stagedRevision, 2);
  assert.ok(await registry.readManifest("host", 1));
  await assert.rejects(
    left.request("host", { ...request, revision: 2 }),
    conflict,
  );
  const approval = { ...request, revision: 2, requestKey: "fresh-approval" };
  await assert.rejects(left.request("host", approval), conflict);
  const fresh = await left.request("host", {
    ...approval,
    intentDigest: `sha256:${"b".repeat(64)}`,
  });
  assert.equal(fresh.scope.revision, 2);
  assert.ok(fresh.grant);
});

test("historical consumed qualification blocks stock association, enable, retirement and reauthorization, not unrelated hosts", async (t) => {
  const { db, registry, stage, trust, left } = await fixture(t);
  const policies = new Map();
  const policyFor = ({ hostId }) => policies.get(hostId) ?? "policy";
  const checks = createPdsOutboundCheckStore(db, () => trust, policyFor);
  const enrollment = createPdsEnrollment(db, registry, checks);
  const health = createPdsHealthStore(db);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => trust,
    policyFor,
  );
  const phase = createAuthorityPhase(db, lifecycle, async () => {});
  async function passCheck(hostId, revision) {
    const { attemptId } = await checks.begin(hostId, revision);
    return checks.complete(hostId, revision, attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
  }
  async function prepareStock(hostId, previousRevision) {
    const { revision } = await stage(hostId, previousRevision, false);
    const receipt = await passCheck(hostId, revision);
    const { attestationId } = await enrollment.attest(hostId, {
      revision,
      receiptId: receipt.receiptId,
      idempotencyKey: "attest-stock",
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    return { revision, attestationId, idempotencyKey: "associate-stock" };
  }
  async function healthy(hostId, revision) {
    const verifier = policyFor(
      await registry.readHostRevision(hostId, revision),
    );
    for (let i = 0; i < 2; i++) {
      const claim = await health.claim(hostId, revision, 30_000, 0, verifier);
      await health.complete(claim, { publicOk: true, internalOk: true });
    }
  }
  const pending = await left.request("host", request);
  const pendingAssociation = await prepareStock("host", 1);
  await stage("historical");
  const historical = await left.request("historical", request);
  const historicalAssociation = await prepareStock("historical", 1);
  const associated = await enrollment.associate(
    "historical",
    historicalAssociation,
  );

  // Model state that the pre-guard registry could leave after a lost consume response.
  // The previous implementation allowed installing a stock revision over that attempt.
  for (const { scope } of [pending, historical])
    await db.update(
      "pds_qualification_attempts",
      { consumed_at: await db.databaseTime() },
      eq(db.tables.pds_qualification_attempts.id, scope.attemptId),
    );
  await assert.rejects(
    enrollment.associate("host", pendingAssociation),
    conflict,
  );
  assert.equal((await registry.readHost("host")).activeRevision, null);
  assert.deepEqual(
    await enrollment.associate("historical", historicalAssociation),
    associated,
  );

  await assert.rejects(phase.activate(1, "activate"), {
    message: "AuthorityPhaseEnrollmentRequired",
  });
  const control = await prepareStock("unrelated", 0);
  await enrollment.associate("unrelated", control);
  const activated = await phase.activate(1, "activate");
  assert.deepEqual(activated, { phase: "registry-serving", generation: 2 });
  await healthy("historical", 2);
  await healthy("unrelated", 1);
  await assert.rejects(
    phase.transitionPdsLifecycle("historical", "enable", 2, 0, "enable"),
    conflict,
  );
  await assert.rejects(
    phase.transitionPdsLifecycle("historical", "retire", 2, 0, "retire"),
    conflict,
  );
  const enabled = await phase.transitionPdsLifecycle(
    "unrelated",
    "enable",
    1,
    0,
    "enable",
  );
  assert.equal(enabled.lifecycle, "enabled");
  assert.deepEqual(
    await phase.transitionPdsLifecycle("unrelated", "enable", 1, 0, "enable"),
    enabled,
  );
  assert.deepEqual(
    (await lifecycle.candidates()).map((host) => host.hostId),
    ["unrelated"],
  );
  assert.equal((await registry.readHost("historical")).lifecycle, "disabled");

  policies.set("historical", "replacement-policy");
  await checks.transitionPolicy("historical", 2, 1, "replacement-policy");
  const receipt = await passCheck("historical", 2);
  await assert.rejects(
    enrollment.reauthorize("historical", {
      revision: 2,
      policyGeneration: 2,
      receiptId: receipt.receiptId,
      idempotencyKey: "reauthorize-stock",
    }),
    conflict,
  );
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 1);
  assert.deepEqual(await phase.activate(1, "activate"), activated);

  // An enable that committed before the safeguard must still be drainable.
  await db.update(
    "pds_hosts",
    { lifecycle: "enabled", lifecycle_version: 1 },
    eq(db.tables.pds_hosts.id, "historical"),
  );
  const drained = await phase.transitionPdsLifecycle(
    "historical",
    "drain",
    2,
    1,
    "drain",
  );
  assert.equal(drained.lifecycle, "draining");
  assert.deepEqual(
    await phase.transitionPdsLifecycle("historical", "drain", 2, 1, "drain"),
    drained,
  );
});

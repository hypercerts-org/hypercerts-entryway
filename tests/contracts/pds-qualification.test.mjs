import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createControllerChallenges } from "../../dist/src/database/drizzle/controller-challenges.js";
import { createPdsQualificationStore } from "../../dist/src/database/drizzle/pds-qualification.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createPdsQualification } from "../../dist/src/features/pds-registry/qualification.js";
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
  const registry = createPdsRegistry(db, keyring, () => trust);
  const stage = (
    hostId,
    expectedRevision = 0,
    stagedIncomingMigration = true,
  ) =>
    registry.stageHostWithCredentials(
      {
        host: {
          hostId,
          serviceDid: `did:web:${hostId}.example`,
          publicUrl: `https://${hostId}.example/`,
          internalUrl: `https://${hostId}.internal/`,
          stagedIncomingMigration,
          order: 1,
        },
        credentials: {
          inboundToken: randomBytes(32).toString("base64url"),
          outboundPassword: randomBytes(32).toString("base64url"),
        },
      },
      expectedRevision,
      `stage-${expectedRevision}`,
    );
  await stage("host");
  const bindingChange = {};
  let describes = 0;
  const operation = (connection) => {
    const challenges = createControllerChallenges(connection);
    const verifier = new ControllerBindingVerifier(
      new Map([["controller", new Map([["test-key", keys.publicKey]])]]),
      challenges.consume,
    );
    return createPdsQualification(
      createPdsQualificationStore(
        connection,
        createPdsRegistry(connection, keyring, () => trust),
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
        return verifier.verify(
          JSON.stringify({ ...statement, signature }),
          expected,
          Date.now,
        );
      },
    );
  };
  return {
    db,
    configuration,
    registry,
    stage,
    trust,
    bindingChange,
    describes: () => describes,
    operation,
    left: operation(db),
    right: operation(second),
    concurrent: operation(configuration.backend === "sqlite" ? db : second),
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

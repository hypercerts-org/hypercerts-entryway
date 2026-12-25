import assert from "node:assert/strict";
import test from "node:test";
import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto";
import http from "node:http";
import { Secp256k1Keypair } from "@atproto/crypto";
import express from "express";
import { eq } from "drizzle-orm";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { readRetirementBlockers } from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { testLifecycleConfiguration } from "../support/lifecycle-fixture.mjs";
import { createProtocolRouting } from "../../dist/src/http/protocol-authentication.mjs";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { createApp } from "../../dist/src/app.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { mountPdsRegistryRoutes } from "../../dist/src/features/pds-registry/routes.mjs";
import { mapAdminHttpError } from "../../dist/src/features/admin/operations.js";
import {
  insertPlacedAccount,
  passingRegistryObservation,
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";

test("global admin alone can stage and staged credentials grant no normal authority", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const publicKey = createECDH("secp256k1");
  publicKey.generateKeys();
  const plcKey = await Secp256k1Keypair.create();
  const config = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicHex: publicKey.getPublicKey("hex", "compressed"),
    plcRotationKeyDid: plcKey.did(),
    adminPassword: "global-fixture",
  };
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "key",
    keys: { key: randomBytes(32).toString("base64") },
  });
  const registry = createPdsRegistry(db, keyring, () => pdsPublicTrust(config));
  const { admin } = await createProtocolRouting({
    config,
    db,
    accounts: { get: async () => null },
  });
  const app = express();
  app.use(express.json());
  mountPdsRegistryRoutes({
    app,
    config,
    registry,
    keyring,
    enrollment: {
      reauthorize: async (hostId, body) => ({ hostId, ...body }),
      status: async () => null,
    },
    keyStatus: () => pdsRegistryKeyStatus(db, keyring),
    admin,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four error-handler arguments.
  app.use((error, _req, res, _next) =>
    res.status(error.status ?? 500).json({ error: error.error ?? "Internal" }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const token = randomBytes(32).toString("base64url");
  const request = {
    host: {
      hostId: "candidate",
      serviceDid: "did:web:candidate.example",
      publicUrl: "https://candidate.example",
      internalUrl: "https://candidate.internal",
      order: 1,
    },
    credentials: { outboundPassword: "outbound-fixture", inboundToken: token },
    expectedRevision: 0,
    idempotencyKey: "one",
  };
  const auth = (password) =>
    `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const call = (path, password, body) =>
    fetch(origin + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: auth(password),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal(
    (await call("/admin/pds-registry/status", "host-fixture")).status,
    401,
  );
  const reauthorizePath = "/admin/pds-registry/hosts/candidate/reauthorize";
  const reauthorization = {
    revision: 1,
    policyGeneration: 2,
    receiptId: "e90eb775-2c4e-4e87-b954-e7bafbe48a61",
    idempotencyKey: "reauthorize-one",
  };
  assert.equal(
    (await call(reauthorizePath, "host-fixture", reauthorization)).status,
    401,
  );
  assert.equal(
    (await call(reauthorizePath, token, reauthorization)).status,
    401,
  );
  assert.equal(
    (
      await call(reauthorizePath, "global-fixture", {
        ...reauthorization,
        policyGeneration: 0,
      })
    ).status,
    400,
  );
  const reauthorized = await call(
    reauthorizePath,
    "global-fixture",
    reauthorization,
  );
  assert.equal(reauthorized.status, 200);
  assert.deepEqual(await reauthorized.json(), {
    hostId: "candidate",
    ...reauthorization,
  });
  const trust = await call("/admin/pds-registry/trust", "global-fixture");
  assert.deepEqual(await trust.json(), {
    issuer: config.issuer,
    serviceDid: config.serviceDid,
    jwtPublicKeyHex: config.jwtPublicHex,
    plcRotationKeyDid: config.plcRotationKeyDid,
  });
  const validPublicKey = config.jwtPublicHex;
  config.jwtPublicHex = "fixture-private-value";
  const badTrust = await call("/admin/pds-registry/trust", "global-fixture");
  assert.equal(badTrust.status, 500);
  assert.equal(
    (await badTrust.text()).includes("fixture-private-value"),
    false,
  );
  config.jwtPublicHex = validPublicKey;
  assert.equal(
    (await call("/admin/pds-registry/hosts", "host-fixture", request)).status,
    401,
  );
  for (const password of ["global-fixture", token]) {
    const body = {
      ...request,
      credentials: { ...request.credentials, outboundPassword: password },
    };
    assert.equal(
      (await call("/admin/pds-registry/hosts", "global-fixture", body)).status,
      409,
    );
  }
  const invalidDid = {
    ...request,
    host: { ...request.host, serviceDid: "not-a-did" },
  };
  assert.equal(
    (await call("/admin/pds-registry/hosts", "global-fixture", invalidDid))
      .status,
    400,
  );
  const invalidHost = {
    ...request,
    host: { ...request.host, hostId: "../other" },
  };
  assert.equal(
    (await call("/admin/pds-registry/hosts", "global-fixture", invalidHost))
      .status,
    400,
  );
  const result = await call(
    "/admin/pds-registry/hosts",
    "global-fixture",
    request,
  );
  assert.equal(result.status, 200);
  const revokePath = "/admin/pds-registry/hosts/candidate/callback/revoke";
  assert.equal((await call(revokePath, token, { revision: 1 })).status, 401);
  assert.equal(await registry.verifyInbound("candidate", 1, token), true);
  for (let attempt = 0; attempt < 2; attempt++) {
    const revoked = await call(revokePath, "global-fixture", { revision: 1 });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { revoked: true });
  }
  assert.equal(await registry.verifyInbound("candidate", 1, token), false);
  assert.equal(
    await registry.readOutbound("candidate", 1),
    request.credentials.outboundPassword,
  );
  const response = await result.text();
  assert.equal(response.includes(token), false);
  assert.equal(response.includes(request.credentials.outboundPassword), false);
  assert.equal(
    (await call("/admin/pds-registry/hosts", "global-fixture", request)).status,
    200,
  );
  assert.equal((await call("/admin/pds-registry/hosts", token)).status, 401);
  await assert.rejects(
    admin({ headers: { authorization: auth(token) } }, undefined, false),
    (error) => error.status === 401,
  );
  await assert.rejects(
    admin(
      {
        headers: { authorization: auth(request.credentials.outboundPassword) },
      },
      undefined,
      false,
    ),
    (error) => error.status === 401,
  );
  const detail = await (
    await call("/admin/pds-registry/hosts/candidate", "global-fixture")
  ).text();
  assert.equal(detail.includes(token), false);
  assert.equal(detail.includes(request.credentials.outboundPassword), false);
  assert.equal(
    (
      await call("/admin/pds-registry/hosts", "global-fixture", {
        ...request,
        extra: true,
      })
    ).status,
    400,
  );
});

test("check response returns the committed attempt despite a later status", async (t) => {
  const app = express();
  app.use(express.json());
  const observation = {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  };
  let statusReads = 0;
  mountPdsRegistryRoutes({
    app,
    config: {},
    keyring: {},
    admin: async () => {},
    registry: {
      readOutbound: async () => "fixture",
      readHost: async () => ({ association: "unassociated" }),
    },
    checks: {
      begin: async () => ({
        attemptId: "first",
        revision: { hostId: "host", revision: 1 },
      }),
      complete: async () => ({ ...observation, revision: 1, observedAt: 10 }),
      status: async () => {
        statusReads++;
        return {
          pending: false,
          last: { ...observation, revision: 2, observedAt: 20 },
        };
      },
    },
    outboundCheck: async () => observation,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/admin/pds-registry/hosts/host/check`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: 1 }),
    },
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).outbound.last.revision, 1);
  assert.equal(statusReads, 0);
});

test("keyring rewrap is admin-only, exact-keyed, refuses a mismatched node and reports counts only", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const publicKey = createECDH("secp256k1");
  publicKey.generateKeys();
  const plcKey = await Secp256k1Keypair.create();
  const config = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicHex: publicKey.getPublicKey("hex", "compressed"),
    plcRotationKeyDid: plcKey.did(),
    adminPassword: "global-fixture",
  };
  const oldKey = randomBytes(32).toString("base64");
  const newKey = randomBytes(32).toString("base64");
  const staging = createPdsRegistry(
    db,
    parsePdsRegistryKeyring({ activeKeyId: "old", keys: { old: oldKey } }),
    () => pdsPublicTrust(config),
  );
  const outbound = "outbound-rewrap-fixture";
  await staging.stageHostWithCredentials(
    {
      host: {
        hostId: "candidate",
        serviceDid: "did:web:candidate.example",
        publicUrl: "https://candidate.example",
        internalUrl: "https://candidate.internal",
        order: 1,
      },
      credentials: {
        outboundPassword: outbound,
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    0,
    "one",
  );
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "new",
    keys: { old: oldKey, new: newKey },
  });
  const registry = createPdsRegistry(db, keyring, () => pdsPublicTrust(config));
  const { admin } = await createProtocolRouting({
    config,
    db,
    accounts: { get: async () => null },
  });
  const app = express();
  app.use(express.json());
  mountPdsRegistryRoutes({
    app,
    config,
    registry,
    keyring,
    keyStatus: () => pdsRegistryKeyStatus(db, keyring),
    admin,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four error-handler arguments.
  app.use((error, _req, res, _next) =>
    res.status(error.status ?? 500).json({ error: error.error ?? "Internal" }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (password, path, body) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const rewrap = (password, body) =>
    call(password, "/admin/pds-registry/keyring/rewrap", body);
  assert.equal(
    (await rewrap("host-fixture", { activeKeyId: "new" })).status,
    401,
  );
  for (const body of [
    {},
    { activeKeyId: "" },
    { activeKeyId: 1 },
    { activeKeyId: "new", extra: true },
  ])
    assert.equal((await rewrap("global-fixture", body)).status, 400);
  const mismatch = await rewrap("global-fixture", { activeKeyId: "old" });
  assert.equal(mismatch.status, 409);
  assert.deepEqual(await mismatch.json(), {
    error: "PdsRegistryKeyringMismatch",
  });
  const before = await call("global-fixture", "/admin/pds-registry/status");
  assert.deepEqual((await before.json()).referencedKeyIds, ["old"]);
  const done = await rewrap("global-fixture", { activeKeyId: "new" });
  assert.equal(done.status, 200);
  const text = await done.text();
  assert.deepEqual(JSON.parse(text), {
    rewrapped: 1,
    alreadyCurrent: 0,
    conflicts: 0,
    retiredReplays: 1,
  });
  assert.equal(text.includes(outbound), false);
  const after = await (
    await call("global-fixture", "/admin/pds-registry/status")
  ).json();
  assert.deepEqual(after.referencedKeyIds, ["new"]);
  assert.equal(after.activeKeyId, "new");
});

const seededHosts = [
  {
    id: "host",
    did: "did:web:host.example",
    url: "https://host.example",
    internalUrl: "https://internal.host.example",
  },
  {
    id: "other",
    did: "did:web:other.example",
    url: "https://other.example",
    internalUrl: "https://internal.other.example",
  },
];

/** Routes over real stores on a registry-seeded database. `enrollment` may be
 * replaced to inject a store failure. Every response body is kept in
 * `transcript` so a test can prove no secret was returned. */
async function successorRoutes(t, { enrollment } = {}) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, seededHosts);
  const publicKey = createECDH("secp256k1");
  publicKey.generateKeys();
  const config = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicHex: publicKey.getPublicKey("hex", "compressed"),
    plcRotationKeyDid: (await Secp256k1Keypair.create()).did(),
    adminPassword: "global-fixture",
  };
  const { admin } = await createProtocolRouting({
    config,
    db,
    accounts: { get: async () => null },
  });
  const app = express();
  app.use(express.json());
  mountPdsRegistryRoutes({
    app,
    config,
    registry: seeded.registry,
    keyring: seeded.keyring,
    checks: seeded.checks,
    outboundCheck: async () => passingRegistryObservation,
    enrollment: enrollment ?? seeded.enrollment,
    keyStatus: () => pdsRegistryKeyStatus(db, seeded.keyring),
    admin,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four error-handler arguments.
  app.use((error, _req, res, _next) =>
    res
      .status(error.status ?? 500)
      .json({ error: error.error ?? "Internal", message: error.message }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const transcript = [];
  const call = async (path, body, password = "global-fixture") => {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const text = await response.text();
    transcript.push(text);
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const identity = {
    hostId: "host",
    serviceDid: "did:web:host.example",
    publicUrl: "https://host.example",
    internalUrl: "https://internal.host.example",
    order: 0,
  };
  const stage = (
    credentials,
    overrides = {},
    expectedRevision = 1,
    key = "k",
  ) =>
    call("/admin/pds-registry/hosts", {
      host: { ...identity, ...overrides },
      credentials,
      expectedRevision,
      idempotencyKey: key,
    });
  const check = async (revision) => {
    const checked = await call("/admin/pds-registry/hosts/host/check", {
      expectedRevision: revision,
    });
    assert.equal(checked.status, 200);
    return checked.body.outbound.last.receiptId;
  };
  const promotion = (receiptId, overrides = {}) => ({
    revision: 2,
    receiptId,
    idempotencyKey: "promote-one",
    configurationApplied: true,
    restartedBeforeCheck: true,
    ...overrides,
  });
  return { db, seeded, call, stage, check, promotion, transcript };
}

const unusedReceipt = "e90eb775-2c4e-4e87-b954-e7bafbe48a61";

test("stage, check, promote and show a credential-only successor", async (t) => {
  const { seeded, call, stage, check, promotion, transcript } =
    await successorRoutes(t);
  const newPassword = randomBytes(24).toString("base64url");
  const staged = await stage({ outboundPassword: newPassword });
  assert.equal(staged.status, 200);
  assert.equal(staged.body.staged.revision, 2);
  const pending = (await call("/admin/pds-registry/hosts/host")).body;
  assert.equal(pending.host.revision, 2);
  assert.equal(pending.host.activeRevision, 1);
  assert.equal(pending.active.revision, 1);
  assert.equal(pending.staged.revision, 2);
  assert.deepEqual(pending.candidate, { revision: 2, changes: ["outbound"] });
  assert.equal(pending.unfinished.claimedArrivals, 0);
  const receiptId = await check(2);
  const promoted = await call(
    "/admin/pds-registry/hosts/host/promote",
    promotion(receiptId),
  );
  assert.equal(promoted.status, 200);
  assert.deepEqual(promoted.body, {
    hostId: "host",
    revision: 2,
    previousRevision: 1,
    changes: ["outbound"],
    lifecycle: "enabled",
  });
  // The same request replays the same result.
  assert.deepEqual(
    (await call("/admin/pds-registry/hosts/host/promote", promotion(receiptId)))
      .body,
    promoted.body,
  );
  const settled = (await call("/admin/pds-registry/hosts/host")).body;
  assert.equal(settled.host.activeRevision, 2);
  assert.equal(settled.active.revision, 2);
  assert.equal(settled.candidate, null);
  for (const secret of [
    newPassword,
    seeded.credentials.host.adminPassword,
    seeded.credentials.host.inboundToken,
  ])
    assert.equal(
      transcript.some((text) => text.includes(secret)),
      false,
    );
});

test("withdraw abandons a pending successor and replays by command key", async (t) => {
  const { call, stage } = await successorRoutes(t);
  await stage({ inboundToken: randomBytes(32).toString("base64url") });
  const path = "/admin/pds-registry/hosts/host/withdraw";
  const withdrawn = await call(path, { revision: 2, commandKey: "withdraw-1" });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.activeRevision, 1);
  assert.equal(withdrawn.body.stagedRevision, 1);
  assert.equal(withdrawn.body.revision, 2);
  assert.deepEqual(
    (await call(path, { revision: 2, commandKey: "withdraw-1" })).body,
    withdrawn.body,
  );
  assert.equal(
    (await call("/admin/pds-registry/hosts/host")).body.candidate,
    null,
  );
  // Nothing is pending now.
  const again = await call(path, { revision: 2, commandKey: "withdraw-2" });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "OperationConflict");
});

test("successor routes refuse non-admin callers and inexact bodies", async (t) => {
  const { call, stage, promotion } = await successorRoutes(t);
  const promote = "/admin/pds-registry/hosts/host/promote";
  const withdraw = "/admin/pds-registry/hosts/host/withdraw";
  const good = promotion(unusedReceipt);
  const goodWithdraw = { revision: 2, commandKey: "w" };
  for (const password of ["host-fixture", "wrong"]) {
    assert.equal((await call(promote, good, password)).status, 401);
    assert.equal((await call(withdraw, goodWithdraw, password)).status, 401);
    assert.equal(
      (await call("/admin/pds-registry/hosts/host", undefined, password))
        .status,
      401,
    );
    assert.equal(
      (
        await call(
          "/admin/pds-registry/hosts",
          {
            host: { hostId: "host" },
            credentials: { inboundToken: "t".repeat(32) },
            expectedRevision: 1,
            idempotencyKey: "k",
          },
          password,
        )
      ).status,
      401,
    );
  }
  const { revision: _revision, ...withoutRevision } = good;
  for (const body of [
    withoutRevision,
    { ...good, extra: true },
    { ...good, modeDeclared: false },
    { ...good, modeDeclared: "true" },
    { ...good, revision: 1 },
    { ...good, revision: "2" },
    { ...good, receiptId: "not-a-uuid" },
    { ...good, idempotencyKey: "" },
    { ...good, idempotencyKey: "k".repeat(129) },
    { ...good, configurationApplied: false },
    { ...good, restartedBeforeCheck: 1 },
    [],
    null,
  ])
    assert.equal((await call(promote, body)).status, 400, JSON.stringify(body));
  for (const body of [
    {},
    { revision: 2 },
    { ...goodWithdraw, extra: 1 },
    { ...goodWithdraw, revision: 1 },
    { ...goodWithdraw, revision: 2.5 },
    { ...goodWithdraw, commandKey: "" },
    { ...goodWithdraw, commandKey: "k".repeat(129) },
    { ...goodWithdraw, commandKey: 7 },
  ])
    assert.equal(
      (await call(withdraw, body)).status,
      400,
      JSON.stringify(body),
    );
  // Staged credentials are any subset of the two (none for a mode-only
  // successor), nothing else.
  for (const credentials of [
    null,
    [],
    { other: "x" },
    { inboundToken: "" },
    { inboundToken: 3 },
    { outboundPassword: "a", inboundToken: "b", extra: "c" },
  ])
    assert.equal((await stage(credentials)).status, 400);
  assert.equal(
    (await stage({ outboundPassword: "global-fixture" })).status,
    409,
  );
});

test("each stable successor failure maps to its documented status and code", async (t) => {
  const { db, seeded, call, stage, check, promotion } =
    await successorRoutes(t);
  const unchanged = await stage({
    outboundPassword: seeded.credentials.host.adminPassword,
  });
  assert.deepEqual(
    [unchanged.status, unchanged.body.error],
    [400, "InvalidRequest"],
  );
  const identity = await stage(
    { inboundToken: randomBytes(32).toString("base64url") },
    { publicUrl: "https://moved.example" },
  );
  assert.deepEqual(
    [identity.status, identity.body.error],
    [409, "PdsSuccessorIdentityChanged"],
  );
  const reused = await stage({
    inboundToken: seeded.credentials.other.inboundToken,
  });
  assert.deepEqual(
    [reused.status, reused.body.error],
    [409, "OperationConflict"],
  );
  const stale = await stage(
    { inboundToken: randomBytes(32).toString("base64url") },
    {},
    5,
  );
  assert.deepEqual(
    [stale.status, stale.body.error],
    [409, "OperationConflict"],
  );
  // A mode change needs its declaration, and is refused while work is claimed.
  assert.equal(
    (await stage({}, { stagedIncomingMigration: true }, 1, "mode")).status,
    200,
  );
  const receiptId = await check(2);
  const undeclared = await call(
    "/admin/pds-registry/hosts/host/promote",
    promotion(receiptId),
  );
  assert.deepEqual(
    [undeclared.status, undeclared.body.error],
    [400, "InvalidRequest"],
  );
  const now = await db.databaseTime();
  const did = `did:plc:${"a".repeat(24)}`;
  await db.insert("arrivals", {
    operation_id: "claimed",
    did,
    did_root: did,
    claim_operation_id: "claim",
    active: 1,
    user_id: "user",
    email: "a@example.test",
    handle: "a.example.test",
    pds_id: "host",
    pds_revision: 1,
    staged_incoming_migration: false,
    endpoint: "https://host.example",
    plc_endpoint: null,
    source_plc_head: "head",
    source_endpoint: null,
    source_predecessor: "{}",
    source_facts: "{}",
    approved_rotation_keys: "[]",
    version: 1,
    generation: 1,
    created_at: now,
    updated_at: now,
  });
  const shown = (await call("/admin/pds-registry/hosts/host")).body;
  assert.equal(shown.unfinished.claimedArrivals, 1);
  assert.deepEqual(shown.candidate.changes, ["mode"]);
  const blocked = await call(
    "/admin/pds-registry/hosts/host/promote",
    promotion(receiptId, { modeDeclared: true, idempotencyKey: "declared" }),
  );
  assert.deepEqual(
    [blocked.status, blocked.body.error],
    [409, "PdsModeChangeBlocked"],
  );
  const early = await stage({}, { stagedIncomingMigration: true }, 2, "again");
  assert.deepEqual(
    [early.status, early.body.error],
    [409, "PdsModeChangeBlocked"],
  );
});

test("store failures without a route of their own map through the shared table", async (t) => {
  const failing = (code) => ({
    promote: async () => {
      throw new Error(code);
    },
    withdraw: async () => {
      throw new Error(code);
    },
  });
  const expected = {
    InvalidPdsEnrollmentRequest: [400, "InvalidRequest"],
    PdsHostRevisionUnchanged: [400, "InvalidRequest"],
    PdsModeDeclarationMismatch: [400, "InvalidRequest"],
    PdsSuccessorIdentityChanged: [409, "PdsSuccessorIdentityChanged"],
    PdsModeChangeBlocked: [409, "PdsModeChangeBlocked"],
    PdsRegistryKeyringMismatch: [409, "PdsRegistryKeyringMismatch"],
    PdsRegistryKeyUnavailable: [503, "PdsRegistryKeyUnavailable"],
    PdsInboundCredentialConflict: [409, "OperationConflict"],
    PdsEnrollmentConflict: [409, "OperationConflict"],
    PdsLifecycleConflict: [409, "OperationConflict"],
    PdsHostIdempotencyConflict: [409, "OperationConflict"],
    PdsAssociatedHostRestageUnsupported: [409, "OperationConflict"],
  };
  for (const [code, [status, error]] of Object.entries(expected)) {
    const { call, promotion } = await successorRoutes(t, {
      enrollment: failing(code),
    });
    const promoted = await call(
      "/admin/pds-registry/hosts/host/promote",
      promotion(unusedReceipt),
    );
    const withdrawn = await call("/admin/pds-registry/hosts/host/withdraw", {
      revision: 2,
      commandKey: "w",
    });
    for (const response of [promoted, withdrawn]) {
      assert.deepEqual([response.status, response.body.error], [status, error]);
      assert.equal(
        JSON.stringify(response.body).includes(code),
        error === code,
      );
    }
  }
});

test("both administrator route families give a missing keyring key the same status and code", () => {
  const mapped = mapAdminHttpError(new Error("PdsRegistryKeyUnavailable"));
  assert.equal(mapped.status, 503);
  assert.equal(mapped.error, "PdsRegistryKeyUnavailable");
});

/** One request as an operator sends it, answered with its status and text.
 * The serving app answers only its own hostname, which `fetch` will not
 * name, so the Host header is set here. A body makes the request a POST. */
const send = (server, method, path, authorization, body) =>
  new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(
      {
        host: "127.0.0.1",
        port: server.address().port,
        path,
        method,
        headers: {
          host: "entryway.example.test",
          ...(authorization ? { authorization } : {}),
          ...(payload === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (text += chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode, text }),
        );
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
const get = (server, path, authorization) =>
  send(server, "GET", path, authorization);
const post = (server, path, authorization, body) =>
  send(server, "POST", path, authorization, body);
const json = (response) => JSON.parse(response.text);
const didFor = (name) => `did:plc:${name.padEnd(24, "a").slice(0, 24)}`;
const showPath = (hostId = "host") => `/admin/pds-registry/hosts/${hostId}`;
const drainPath = (hostId = "host") => `${showPath(hostId)}/drain`;
const cancelPath = (hostId = "host") => `${drainPath(hostId)}/cancel`;
/** The move journal's row for a transfer id: what makes a move exist under
 * that id, so that a cancel leaves its item to finish. */
const startedMove = (f, transferId) =>
  f.db.insert("key_value_state", {
    namespace: "migration:history",
    key: transferId,
    value: "opaque: the drain store does not read the journal",
  });
/** Item counts of a run that has only waiting items. */
const waiting = (pending) => ({
  pending,
  admitted: 0,
  complete: 0,
  cancelled: 0,
  abandoned: 0,
});
/** The body `drain-start` sends to drain `hostId` to `other`: its serving
 * revision and lifecycle version, a retry key and the destination. */
const drainRequest = async (f, hostId = "host", overrides = {}) => {
  const host = await f.runtime.registry.readHost(hostId);
  return {
    revision: host.activeRevision,
    expectedLifecycleVersion: host.lifecycleVersion,
    targetHostId: "other",
    commandKey: "drain-one",
    ...overrides,
  };
};

/** A seeded registry with two associated, enabled, healthy hosts, `host` and
 * `other`; the bootstrap app listening on it; and, unless `activated` is
 * false, the authority activated and the serving app of `createApp` listening
 * too. `activate()` serves the serving app, once, for a test that reads the
 * bootstrap app first. `place` puts an account on a host through the real
 * placement authority, so the host must be enabled, and answers its DID. */
async function servingApp(t, { activated = true } = {}) {
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      { format: "jwk" },
    ),
    alg: "ES256K",
  };
  const config = {
    issuer: "https://entryway.example.test",
    serviceDid: "did:web:entryway.example.test",
    clientUrl: "https://client.example.test",
    handleDomains: [".example.test"],
    plcUrl: "https://plc.example.test",
    jwtJwk,
    jwtPublicHex: `04${Buffer.from(jwtJwk.x, "base64url").toString("hex")}${Buffer.from(jwtJwk.y, "base64url").toString("hex")}`,
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: (await Secp256k1Keypair.create()).did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(32).toString("base64url"),
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
  };
  const db = await openTestDatabase();
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "test",
    keys: { test: randomBytes(32).toString("base64") },
  });
  const hosts = [
    { id: "host", did: "did:web:host.example", url: "https://host.example" },
    { id: "other", did: "did:web:other.example", url: "https://other.example" },
  ];
  const verifier = {
    targets: new Map(hosts.map((host) => [host.url, ["127.0.0.1"]])),
    ca: Buffer.from("fixture"),
  };
  // Associated, enabled hosts on an authority that is not activated yet.
  const seeded = await seedRegistry(db, hosts, {
    keyring,
    verifier,
    trust: pdsPublicTrust(config),
    activate: false,
  });
  const lifecycle = createLifecycle({
    probe: db.probe,
    configuration: testLifecycleConfiguration,
  });
  lifecycle.initialize();
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: keyring,
    registryTargets: verifier,
    healthContacts: {},
    workerId: "test",
  });
  const servers = [];
  const serve = async (app) => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    servers.push(server);
    return server;
  };
  t.after(async () => {
    for (const server of servers)
      await new Promise((resolve) => server.close(resolve));
    await db.close();
  });
  let serving = null;
  const activate = async () => {
    if (!serving) {
      await runtime.phase.activate(1, "activate");
      const { app } = await createApp({
        config,
        db,
        mail: createMailFeature({
          outbox: createMailOutbox(db),
          transport: { send: async () => {} },
        }),
        lifecycle,
        registryKeyring: keyring,
        registryTargets: verifier,
        registryRuntime: runtime,
      });
      serving = await serve(app);
    }
    return serving;
  };
  if (activated) await activate();
  const placement = runtime.placement;
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "routes-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const basic = (password) =>
    `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  return {
    db,
    config,
    seeded,
    runtime,
    basic,
    bootstrap: await serve(runtime.app),
    /** The serving app's server; null until `activate()` has run. */
    get serving() {
      return serving;
    },
    activate,
    place: (hostId, name, status = "active") =>
      insertPlacedAccount(
        { db, placement, ownership, storage },
        {
          did: didFor(name),
          email: `${name}@example.test`,
          handle: `${name}.example.test`,
          pdsId: hostId,
          pdsUrl: `https://${hostId}.example`,
          status,
          createdAt: new Date().toISOString(),
        },
      ).then(() => didFor(name)),
  };
}

test("`show` gives an administrator the retirement report in the serving app, null before activation, and nothing without credentials", async (t) => {
  const { db, config, seeded, basic, bootstrap, activate, place } =
    await servingApp(t, { activated: false });
  const admin = basic(config.adminPassword);
  const path = "/admin/pds-registry/hosts/host";

  const before = await get(bootstrap, path, admin);
  assert.equal(before.status, 200);
  assert.equal(JSON.parse(before.text).retirement, null);

  const serving = await activate();
  const did = await place("host", "alice");

  const shown = await get(serving, path, admin);
  assert.equal(shown.status, 200);
  const report = JSON.parse(shown.text).retirement;
  assert.deepEqual(report, await readRetirementBlockers(db, "host"));
  assert.deepEqual(report.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.deepEqual(report.samples.placements, [did]);
  const other = JSON.parse(
    (await get(serving, "/admin/pds-registry/hosts/other", admin)).text,
  );
  assert.deepEqual(other.retirement.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });

  // A host callback credential and a wrong password are not the administrator's.
  for (const authorization of [
    undefined,
    basic("wrong"),
    basic(seeded.credentials.host.inboundToken),
  ]) {
    const refused = await get(serving, path, authorization);
    assert.equal(refused.status, 401);
    assert.equal(Object.hasOwn(JSON.parse(refused.text), "retirement"), false);
    assert.equal(refused.text.includes(did), false);
  }
});

test("an administrator starts a drain: one pending item per account, the host drains and takes no more accounts", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  await f.place("host", "alice");
  await f.place("host", "bob");
  const started = await post(
    f.serving,
    drainPath(),
    admin,
    await drainRequest(f),
  );
  assert.equal(started.status, 200);
  // The run as the store returns it.
  const { errors, ...run } = await createPdsDrainStore(
    f.db,
    f.runtime.pdsLifecycle,
  ).read("host");
  assert.deepEqual(json(started), run);
  assert.equal(run.targetHostId, "other");
  assert.equal(run.state, "active");
  assert.deepEqual(run.counts, waiting(2));
  const shown = json(await get(f.serving, showPath(), admin));
  assert.equal(shown.host.lifecycle, "draining");
  await assert.rejects(
    f.runtime.pdsLifecycle.candidates("host"),
    /PdsLifecycleIneligible/,
  );
  // The destination is untouched.
  assert.deepEqual(
    (await f.runtime.pdsLifecycle.candidates("other")).map(
      (host) => host.hostId,
    ),
    ["other"],
  );
});

test("the drain routes answer the administrator only, and a refused caller leaves the drain tables untouched", async (t) => {
  const f = await servingApp(t);
  const alice = await f.place("host", "alice");
  const body = await drainRequest(f);
  // No credentials, a wrong password and a host callback token.
  for (const authorization of [
    undefined,
    f.basic("wrong"),
    f.basic(f.seeded.credentials.host.inboundToken),
  ]) {
    const written = await post(f.serving, drainPath(), authorization, body);
    assert.equal(written.status, 401);
    assert.equal(Object.hasOwn(json(written), "counts"), false);
    const unread = await get(f.serving, drainPath(), authorization);
    assert.equal(unread.status, 401);
    assert.equal(Object.hasOwn(json(unread), "drain"), false);
    assert.equal(unread.text.includes(alice), false);
  }
  assert.deepEqual(await f.db.read("pds_host_drains"), []);
  assert.deepEqual(await f.db.read("pds_host_drain_items"), []);
  assert.equal(
    (await f.runtime.registry.readHost("host")).lifecycle,
    "enabled",
  );
});

test("drain-start takes exactly two integers and two non-empty strings, and writes nothing for another body", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const good = await drainRequest(f);
  const { commandKey, ...withoutKey } = good;
  const { targetHostId, ...withoutTarget } = good;
  for (const body of [
    withoutKey,
    // The route requires the destination, although the store takes its absence.
    withoutTarget,
    { ...good, extra: true },
    { ...good, revision: "1" },
    { ...good, expectedLifecycleVersion: 1.5 },
    { ...good, targetHostId: 7 },
    { ...good, commandKey: null },
    { ...good, targetHostId: "" },
    { ...good, commandKey: "" },
    [],
    null,
  ]) {
    const refused = await post(f.serving, drainPath(), admin, body);
    assert.deepEqual(
      [refused.status, json(refused).error],
      [400, "InvalidRequest"],
      JSON.stringify(body),
    );
  }
  assert.deepEqual(await f.db.read("pds_host_drains"), []);
  assert.deepEqual(await f.db.read("pds_host_drain_items"), []);
  assert.equal(
    (await f.runtime.registry.readHost("host")).lifecycle,
    "enabled",
  );
});

test("a start the store refuses is the same client error", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  // The route checks the types; the store also bounds the values.
  for (const body of [
    await drainRequest(f, "host", { revision: 0 }),
    await drainRequest(f, "host", { commandKey: "k".repeat(129) }),
  ]) {
    const refused = await post(f.serving, drainPath(), admin, body);
    assert.deepEqual(
      [refused.status, json(refused).error],
      [400, "InvalidRequest"],
    );
  }
  assert.deepEqual(await f.db.read("pds_host_drains"), []);
});

test("an exact retry answers the same run, and every conflicting start is 409 with its code and writes nothing", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  await f.place("host", "alice");
  const body = await drainRequest(f);
  const first = await post(f.serving, drainPath(), admin, body);
  assert.equal(first.status, 200);
  const again = await post(f.serving, drainPath(), admin, body);
  assert.equal(again.status, 200);
  assert.deepEqual(json(again), json(first));
  const runs = await f.db.read("pds_host_drains");
  const items = await f.db.read("pds_host_drain_items");
  assert.equal(runs.length, 1);
  assert.equal(items.length, 1);
  for (const [hostId, refusedBody, error] of [
    // The same retry key with another destination.
    ["host", { ...body, targetHostId: "elsewhere" }, "PdsDrainConflict"],
    // A second run while one is active: the host's current revision and
    // lifecycle version, which the first start moved on, and a new key.
    [
      "host",
      await drainRequest(f, "host", { commandKey: "drain-two" }),
      "PdsDrainConflict",
    ],
    // The destination is the host itself.
    [
      "other",
      await drainRequest(f, "other", { targetHostId: "other" }),
      "PdsDrainConflict",
    ],
    // The destination takes no accounts: it is draining, or unknown.
    [
      "other",
      await drainRequest(f, "other", { targetHostId: "host" }),
      "OperationConflict",
    ],
    [
      "other",
      await drainRequest(f, "other", { targetHostId: "missing" }),
      "OperationConflict",
    ],
    // A stale revision or lifecycle version, and a host that does not exist.
    [
      "host",
      { ...body, commandKey: "drain-stale-revision", revision: 2 },
      "OperationConflict",
    ],
    [
      "host",
      {
        ...body,
        commandKey: "drain-stale-version",
        expectedLifecycleVersion: 3,
      },
      "OperationConflict",
    ],
    ["missing", body, "OperationConflict"],
  ]) {
    const refused = await post(
      f.serving,
      drainPath(hostId),
      admin,
      refusedBody,
    );
    assert.deepEqual(
      [refused.status, json(refused).error],
      [409, error],
      JSON.stringify(refusedBody),
    );
  }
  assert.deepEqual(await f.db.read("pds_host_drains"), runs);
  assert.deepEqual(await f.db.read("pds_host_drain_items"), items);
});

test("drain status reads the same from the drain route and from show; a host with no run has neither run nor gate", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  for (const hostId of ["host", "other"]) {
    const empty = json(await get(f.serving, drainPath(hostId), admin));
    assert.deepEqual(empty, { drain: null, gate: null });
    assert.deepEqual(
      json(await get(f.serving, showPath(hostId), admin)).drain,
      empty,
    );
  }
  // An unknown host is not found.
  const unknown = await get(f.serving, drainPath("missing"), admin);
  assert.deepEqual(
    [unknown.status, json(unknown)],
    [404, { error: "NotFound", message: "Host not found" }],
  );
  await f.place("host", "alice");
  assert.equal(
    (await post(f.serving, drainPath(), admin, await drainRequest(f))).status,
    200,
  );
  const status = json(await get(f.serving, drainPath(), admin));
  assert.equal(status.drain.state, "active");
  assert.deepEqual(status.drain.counts, waiting(1));
  assert.deepEqual(status.drain.errors, []);
  assert.deepEqual(json(await get(f.serving, showPath(), admin)).drain, status);
});

test("status reports whether moves can start right now, asked when it is read and stored nowhere", async (t) => {
  const f = await servingApp(t);
  const { db } = f;
  const { health, lifecycle, registry } = f.seeded;
  const admin = f.basic(f.config.adminPassword);
  await f.place("host", "alice");
  assert.equal(
    (await post(f.serving, drainPath(), admin, await drainRequest(f))).status,
    200,
  );
  const gate = async () => json(await get(f.serving, drainPath(), admin)).gate;
  const rows = async () => ({
    runs: await db.read("pds_host_drains"),
    items: await db.read("pds_host_drain_items"),
  });
  const sample = async (hostId, passed) =>
    health.complete(
      await health.claim(
        hostId,
        1,
        30_000,
        0,
        f.seeded.policyFor(await registry.readHostRevision(hostId, 1)),
      ),
      { publicOk: passed, internalOk: passed },
    );
  const healthy = async (hostId) => {
    await sample(hostId, true);
    await sample(hostId, true);
  };
  const before = await rows();
  assert.deepEqual(await gate(), {
    sourceReadable: true,
    destinationEligible: true,
  });
  // Stale: the source's last observation is older than the freshness window.
  await db.update(
    "pds_host_health",
    { observed_at: (await db.databaseTime()) - 45_000 },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  assert.deepEqual(await gate(), {
    sourceReadable: false,
    destinationEligible: true,
  });
  await healthy("host");
  assert.deepEqual(await gate(), {
    sourceReadable: true,
    destinationEligible: true,
  });
  // Unhealthy: three failing samples.
  for (let failure = 0; failure < 3; failure++) await sample("host", false);
  assert.equal((await health.status("host")).state, "unhealthy");
  assert.deepEqual(await gate(), {
    sourceReadable: false,
    destinationEligible: true,
  });
  await healthy("host");
  // The destination stops taking accounts.
  await lifecycle.transition("other", "drain", 1, 1, "status-destination");
  assert.deepEqual(await gate(), {
    sourceReadable: true,
    destinationEligible: false,
  });
  assert.deepEqual(await rows(), before);
});

test("status lists an item that carries an error code, with its DID and code", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const alice = await f.place("host", "alice");
  await f.place("host", "bob");
  const run = json(
    await post(f.serving, drainPath(), admin, await drainRequest(f)),
  );
  const drains = createPdsDrainStore(f.db, f.runtime.pdsLifecycle);
  await drains.recordAdmitted(run.id, alice, "transfer-alice");
  await drains.recordOutcome(run.id, alice, "transfer-alice", {
    state: "pending",
    errorCode: "DrainAccountIneligible",
  });
  const status = json(await get(f.serving, drainPath(), admin));
  assert.deepEqual(status.drain.errors, [
    { did: alice, errorCode: "DrainAccountIneligible" },
  ]);
  // A blocked item still waits.
  assert.deepEqual(status.drain.counts, waiting(2));
  assert.deepEqual(json(await get(f.serving, showPath(), admin)).drain, status);
});

test("a run that is complete is still answered as that run, with no gate", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  // A host with no accounts: nothing is left to move, so the run can end.
  const run = json(
    await post(f.serving, drainPath(), admin, await drainRequest(f)),
  );
  assert.deepEqual(run.counts, waiting(0));
  const drains = createPdsDrainStore(f.db, f.runtime.pdsLifecycle);
  await drains.complete(run.id, run.version);
  const status = json(await get(f.serving, drainPath(), admin));
  assert.deepEqual(status.drain, await drains.read("host"));
  assert.equal(status.drain.state, "complete");
  assert.equal(status.drain.version, run.version + 1);
  assert.ok(status.drain.endedAt !== null);
  assert.deepEqual(status.drain.counts, waiting(0));
  assert.equal(status.gate, null);
  const shown = json(await get(f.serving, showPath(), admin));
  assert.deepEqual(shown.drain, status);
  // The run's end leaves the lifecycle to the operator.
  assert.equal(shown.host.lifecycle, "draining");
});

test("the bootstrap app has no drain routes, and its show carries no drain", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const shown = await get(f.bootstrap, showPath(), admin);
  assert.equal(shown.status, 200);
  assert.equal(json(shown).drain, null);
  assert.equal((await get(f.bootstrap, drainPath(), admin)).status, 404);
  assert.equal(
    (await post(f.bootstrap, drainPath(), admin, await drainRequest(f))).status,
    404,
  );
  assert.deepEqual(await f.db.read("pds_host_drains"), []);
  assert.deepEqual(await f.db.read("pds_host_drain_items"), []);
});

test("an oversized registry request is PayloadTooLarge in the bootstrap and the serving app", async (t) => {
  const f = await servingApp(t);
  const serving = await f.activate();
  const admin = f.basic(f.config.adminPassword);
  for (const server of [f.bootstrap, serving]) {
    const refused = await post(server, drainPath(), admin, {
      pad: "x".repeat(70_000),
    });
    assert.equal(refused.status, 413);
    assert.equal(json(refused).error, "PayloadTooLarge");
  }
});

test("lifecycle drain stops new placements and starts no run", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  await f.place("host", "alice");
  const drained = await post(f.serving, `${showPath()}/lifecycle`, admin, {
    command: "drain",
    revision: 1,
    expectedLifecycleVersion: 1,
    commandKey: "lifecycle-drain",
  });
  assert.equal(drained.status, 200);
  assert.equal(json(drained).lifecycle, "draining");
  assert.deepEqual(json(await get(f.serving, drainPath(), admin)), {
    drain: null,
    gate: null,
  });
  assert.deepEqual(json(await get(f.serving, showPath(), admin)).drain, {
    drain: null,
    gate: null,
  });
  assert.deepEqual(await f.db.read("pds_host_drains"), []);
  assert.deepEqual(await f.db.read("pds_host_drain_items"), []);
});

test("retire on a host that holds an account answers 409 PdsRetirementBlocked, and show names the class", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  await f.place("host", "alice");
  const lifecycle = (command, version, commandKey) =>
    post(f.serving, `${showPath()}/lifecycle`, admin, {
      command,
      revision: 1,
      expectedLifecycleVersion: version,
      commandKey,
    });
  assert.equal((await lifecycle("drain", 1, "lifecycle-drain")).status, 200);
  const refused = await lifecycle("retire", 2, "lifecycle-retire");
  assert.equal(refused.status, 409);
  assert.equal(json(refused).error, "PdsRetirementBlocked");
  assert.equal(refused.text.includes(didFor("alice")), false);
  const shown = json(await get(f.serving, showPath(), admin));
  assert.equal(shown.retirement.placements.active, 1);
  assert.equal(shown.host.lifecycle, "draining");
});

test("an administrator cancels a drain: the run is answered, its status shows it cancelled with the counts and the move still finishing, and the host stays draining", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const alice = await f.place("host", "alice");
  await f.place("host", "bob");
  const run = json(
    await post(f.serving, drainPath(), admin, await drainRequest(f)),
  );
  assert.equal(run.finishing, 0);
  const drains = createPdsDrainStore(f.db, f.runtime.pdsLifecycle);
  // alice's move has started; bob's has not.
  await drains.recordAdmitted(run.id, alice, "transfer-alice");
  await startedMove(f, "transfer-alice");
  const request = { drainId: run.id, expectedVersion: run.version };
  const cancelled = await post(f.serving, cancelPath(), admin, request);
  assert.equal(cancelled.status, 200);
  // The run as the store returns it.
  const { errors, ...stored } = await drains.read("host");
  assert.deepEqual(json(cancelled), stored);
  assert.equal(stored.state, "cancelled");
  assert.equal(stored.version, run.version + 1);
  assert.ok(stored.endedAt !== null);
  assert.deepEqual(stored.counts, {
    pending: 0,
    admitted: 1,
    complete: 0,
    cancelled: 1,
    abandoned: 0,
  });
  assert.equal(stored.finishing, 1);
  const status = json(await get(f.serving, drainPath(), admin));
  assert.deepEqual(status, { drain: { ...stored, errors: [] }, gate: null });
  const shown = json(await get(f.serving, showPath(), admin));
  assert.deepEqual(shown.drain, status);
  // The run's end leaves the lifecycle to the operator.
  assert.equal(shown.host.lifecycle, "draining");
  // The same request sent again answers the same run.
  const again = await post(f.serving, cancelPath(), admin, request);
  assert.deepEqual(json(again), stored);
  // It still does after a new run of the host was started, which it leaves
  // active: a request names one run.
  const next = await post(
    f.serving,
    drainPath(),
    admin,
    await drainRequest(f, "host", { commandKey: "drain-two" }),
  );
  assert.equal(next.status, 200);
  assert.notEqual(json(next).id, run.id);
  const late = await post(f.serving, cancelPath(), admin, request);
  assert.deepEqual(json(late), stored);
  const later = json(await get(f.serving, drainPath(), admin));
  assert.equal(later.drain.id, json(next).id);
  assert.equal(later.drain.state, "active");
  assert.deepEqual(later.gate, {
    sourceReadable: true,
    destinationEligible: true,
  });
});

test("drain-cancel answers the administrator only, takes exactly a run of the path's host and its version, and conflicts on another run or version, changing nothing; the bootstrap app has no such route", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const alice = await f.place("host", "alice");
  const run = json(
    await post(f.serving, drainPath(), admin, await drainRequest(f)),
  );
  const request = { drainId: run.id, expectedVersion: run.version };
  const rows = async () => ({
    runs: await f.db.read("pds_host_drains"),
    items: await f.db.read("pds_host_drain_items"),
  });
  const before = await rows();
  // No credentials, a wrong password and a host callback token.
  for (const authorization of [
    undefined,
    f.basic("wrong"),
    f.basic(f.seeded.credentials.host.inboundToken),
  ]) {
    const refused = await post(f.serving, cancelPath(), authorization, request);
    assert.equal(refused.status, 401);
    assert.equal(Object.hasOwn(json(refused), "counts"), false);
    assert.equal(refused.text.includes(alice), false);
  }
  for (const body of [
    // Without the run, without the version, and with another field.
    { expectedVersion: run.version },
    { drainId: run.id },
    { ...request, extra: true },
    // A run id that is not a non-empty string.
    { ...request, drainId: "" },
    { ...request, drainId: 7 },
    { ...request, drainId: null },
    // A version that is not a safe integer of at least 1.
    { ...request, expectedVersion: "1" },
    { ...request, expectedVersion: 1.5 },
    { ...request, expectedVersion: 0 },
    { ...request, expectedVersion: -1 },
    [],
    null,
  ]) {
    const refused = await post(f.serving, cancelPath(), admin, body);
    assert.deepEqual(
      [refused.status, json(refused).error],
      [400, "InvalidRequest"],
      JSON.stringify(body),
    );
  }
  // A version that is not the run's, a run of another host, and a run that
  // does not exist.
  for (const [hostId, body] of [
    ["host", { ...request, expectedVersion: run.version + 1 }],
    ["other", request],
    ["host", { ...request, drainId: "missing" }],
  ]) {
    const refused = await post(f.serving, cancelPath(hostId), admin, body);
    assert.deepEqual(
      [refused.status, json(refused).error],
      [409, "PdsDrainConflict"],
      hostId,
    );
  }
  assert.deepEqual(await rows(), before);
  assert.equal(
    (await post(f.bootstrap, cancelPath(), admin, request)).status,
    404,
  );
  assert.deepEqual(await rows(), before);
});

test("lifecycle enable is refused while a run is active, and after a cancel brings placement back while a move is still finishing", async (t) => {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  const alice = await f.place("host", "alice");
  const run = json(
    await post(f.serving, drainPath(), admin, await drainRequest(f)),
  );
  const drains = createPdsDrainStore(f.db, f.runtime.pdsLifecycle);
  await drains.recordAdmitted(run.id, alice, "transfer-alice");
  await startedMove(f, "transfer-alice");
  // The start moved the host from enabled to draining: version 2.
  const enable = (commandKey) =>
    post(f.serving, `${showPath()}/lifecycle`, admin, {
      command: "enable",
      revision: 1,
      expectedLifecycleVersion: 2,
      commandKey,
    });
  const hostPath = showPath();
  const refused = await enable("enable-during-run");
  assert.deepEqual(
    [refused.status, json(refused).error],
    [409, "PdsDrainConflict"],
  );
  assert.equal(
    json(await get(f.serving, hostPath, admin)).host.lifecycle,
    "draining",
  );
  assert.equal(
    (
      await post(f.serving, cancelPath(), admin, {
        drainId: run.id,
        expectedVersion: run.version,
      })
    ).status,
    200,
  );
  const enabled = await enable("enable-after-cancel");
  assert.equal(enabled.status, 200);
  assert.equal(json(enabled).lifecycle, "enabled");
  const shown = json(await get(f.serving, hostPath, admin));
  assert.equal(shown.host.lifecycle, "enabled");
  assert.equal(shown.drain.drain.finishing, 1, "the move is still finishing");
  // Placement is back: the host takes an account again.
  assert.deepEqual(
    (await f.runtime.pdsLifecycle.candidates("host")).map(
      (host) => host.hostId,
    ),
    ["host"],
  );
  await f.place("host", "late");
});

const releasePath = (hostId = "host") =>
  `${showPath(hostId)}/retention/release`;
const statusPath = (hostId = "host") => `${showPath(hostId)}/retirement`;
const acknowledged = {
  returnNoLongerPossible: true,
  operatorOwnsPdsDataAndBackups: true,
  spacesDataNotCarried: true,
};
/** A serving app whose host `host` was drained with one deleted account's row
 * left on it (lifecycle version 2); the request that releases it. */
async function drainedWithDeletedRow(t) {
  const f = await servingApp(t);
  const admin = f.basic(f.config.adminPassword);
  // The row alone, as storage leaves it: no placement record the proof would
  // have to decode beside it.
  await createAccountStorage(f.db, async () => true).insertAccount({
    did: didFor("gone"),
    email: "gone@example.test",
    handle: "gone.example.test",
    pdsId: "host",
    pdsUrl: "https://host.example/",
    pdsRevision: 1,
    status: "deleted",
  });
  const drained = await post(f.serving, `${showPath()}/lifecycle`, admin, {
    command: "drain",
    revision: 1,
    expectedLifecycleVersion: 1,
    commandKey: "drain",
  });
  assert.equal(drained.status, 200);
  return {
    ...f,
    admin,
    request: {
      expectedLifecycleVersion: 2,
      expectedObligations: {
        retainedSources: 0,
        reservedKeys: 0,
        deletedAccounts: 1,
      },
      acknowledgements: acknowledged,
      commandKey: "release-one",
    },
    releases: () => f.db.read("pds_host_retention_releases"),
  };
}
/** Every string a JSON value holds, not its keys. */
const stringsOf = (value) =>
  typeof value === "string"
    ? [value]
    : Object.values(value ?? {}).flatMap(stringsOf);
const tableRows = async (db) =>
  Object.fromEntries(
    await Promise.all(
      Object.keys(db.tables).map(async (name) => [
        name,
        (await db.read(name))
          .map((row) =>
            JSON.stringify(row, (_key, item) =>
              typeof item === "bigint" ? String(item) : item,
            ),
          )
          .sort((a, b) => Number(a > b) - Number(a < b)),
      ]),
    ),
  );

test("an administrator releases a drained host's retention and reads its status; nothing says anything was removed", async (t) => {
  const f = await drainedWithDeletedRow(t);
  const read = async () => json(await get(f.serving, statusPath(), f.admin));
  const before = await read();
  assert.equal(before.references, "blocked");
  assert.equal(before.report.deletedAccounts, 1);
  assert.equal(before.report.retention.released, null);

  const released = await post(f.serving, releasePath(), f.admin, f.request);
  assert.equal(released.status, 200);
  const record = json(released);
  assert.deepEqual(record, {
    hostId: "host",
    releasedBy: "operator",
    releasedAt: record.releasedAt,
    obligations: f.request.expectedObligations,
    note: record.note,
  });
  assert.match(record.note, /released by the operator/i);
  assert.match(record.note, /nothing was removed/i);
  assert.equal(Number.isSafeInteger(record.releasedAt), true);
  assert.deepEqual((await f.releases()).length, 1);

  const after = await read();
  assert.equal(after.references, "mapped");
  assert.deepEqual(after.report.retention.released, {
    releasedBy: "operator",
    releasedAt: record.releasedAt,
    obligations: f.request.expectedObligations,
    current: true,
  });
  for (const text of [...stringsOf(record), ...stringsOf(after)])
    assert.doesNotMatch(text, /deleted|erased|purged/i);

  const retired = await post(f.serving, `${showPath()}/lifecycle`, f.admin, {
    command: "retire",
    revision: 1,
    expectedLifecycleVersion: 2,
    commandKey: "retire",
  });
  assert.equal(retired.status, 200);
  assert.equal(json(retired).lifecycle, "retired");
});

test("release and status answer the administrator only, and a refused caller changes nothing", async (t) => {
  const f = await drainedWithDeletedRow(t);
  const before = await tableRows(f.db);
  for (const authorization of [
    undefined,
    f.basic("wrong"),
    f.basic(f.seeded.credentials.host.inboundToken),
  ]) {
    const release = await post(
      f.serving,
      releasePath(),
      authorization,
      f.request,
    );
    const status = await get(f.serving, statusPath(), authorization);
    for (const refused of [release, status]) {
      assert.equal(refused.status, 401);
      assert.equal(refused.text.includes(didFor("gone")), false);
    }
  }
  const after = await tableRows(f.db);
  const withoutAuthLimits = (rows) => ({
    ...rows,
    key_value_state: rows.key_value_state.filter(
      (item) => !item.includes('"admin-auth-ip:'),
    ),
  });
  assert.deepEqual(withoutAuthLimits(after), withoutAuthLimits(before));
  assert.ok(
    after.key_value_state.some((item) => item.includes('"admin-auth-ip:')),
  );
});

test("a release takes exactly its four fields, each acknowledgement the boolean true, and writes nothing for another body", async (t) => {
  const f = await drainedWithDeletedRow(t);
  const { request } = f;
  const without = (object, key) => {
    const { [key]: _omitted, ...rest } = object;
    return rest;
  };
  const bodies = [
    { ...request, extra: 1 },
    ...Object.keys(request).map((key) => without(request, key)),
    ...[-1, 1.5, "2", null].map((value) => ({
      ...request,
      expectedLifecycleVersion: value,
    })),
    ...["", "k".repeat(129), 5, null].map((value) => ({
      ...request,
      commandKey: value,
    })),
    ...Object.keys(request.expectedObligations).flatMap((key) => [
      ...[-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map((value) => ({
        ...request,
        expectedObligations: { ...request.expectedObligations, [key]: value },
      })),
      {
        ...request,
        expectedObligations: without(request.expectedObligations, key),
      },
    ]),
    {
      ...request,
      expectedObligations: { ...request.expectedObligations, extra: 1 },
    },
    ...Object.keys(acknowledged).flatMap((key) => [
      ...[false, "true", 1, null].map((value) => ({
        ...request,
        acknowledgements: { ...acknowledged, [key]: value },
      })),
      { ...request, acknowledgements: without(acknowledged, key) },
    ]),
    { ...request, acknowledgements: { ...acknowledged, extra: true } },
    { ...request, acknowledgements: [] },
    [],
    "release",
    null,
  ];
  for (const body of bodies) {
    const refused = await post(f.serving, releasePath(), f.admin, body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(json(refused).error, "InvalidRequest");
  }
  assert.deepEqual(await f.releases(), []);
});

test("a release the store refuses is 409 with its own code and writes nothing; a released host cannot be enabled", async (t) => {
  const f = await drainedWithDeletedRow(t);
  const before = await tableRows(f.db);
  const wrong = await post(f.serving, releasePath(), f.admin, {
    ...f.request,
    expectedObligations: {
      ...f.request.expectedObligations,
      deletedAccounts: 2,
    },
  });
  assert.deepEqual(
    [wrong.status, json(wrong).error],
    [409, "PdsRetentionConflict"],
  );
  assert.deepEqual(await tableRows(f.db), before);

  assert.equal(
    (await post(f.serving, releasePath(), f.admin, f.request)).status,
    200,
  );
  const enable = await post(f.serving, `${showPath()}/lifecycle`, f.admin, {
    command: "enable",
    revision: 1,
    expectedLifecycleVersion: 2,
    commandKey: "enable",
  });
  assert.deepEqual(
    [enable.status, json(enable).error],
    [409, "PdsRetentionConflict"],
  );
});

test("retirement status reads blocked before the release, mapped after it, unmapped with a row the proof cannot read, and changes no row", async (t) => {
  const f = await drainedWithDeletedRow(t);
  const references = async () => {
    const before = await tableRows(f.db);
    const status = json(await get(f.serving, statusPath(), f.admin));
    assert.deepEqual(await tableRows(f.db), before);
    return status.references;
  };
  assert.equal(await references(), "blocked");
  assert.equal(
    (await post(f.serving, releasePath(), f.admin, f.request)).status,
    200,
  );
  assert.equal(await references(), "mapped");
  await f.db.set("unrecognized:namespace", "record", { note: "unknown" });
  assert.equal(await references(), "unmapped");
  assert.equal(
    (await get(f.serving, statusPath("nowhere"), f.admin)).status,
    404,
  );
});

test("legacy attest accepts emptyStock, rejects mixed keys, and supports existing-stock with trustUnconfirmedEmails false and true", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const publicKey = createECDH("secp256k1");
  publicKey.generateKeys();
  const config = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicHex: publicKey.getPublicKey("hex", "compressed"),
    plcRotationKeyDid: (await Secp256k1Keypair.create()).did(),
    adminPassword: "global-fixture",
  };
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "test",
    keys: { test: randomBytes(32).toString("base64") },
  });
  const trust = () => pdsPublicTrust(config);
  const registry = createPdsRegistry(db, keyring, trust);
  const checks = createPdsOutboundCheckStore(db, trust, () => "policy");
  const enrollment = createPdsEnrollment(db, registry, checks);
  const { admin } = await createProtocolRouting({
    config,
    db,
    accounts: { get: async () => null },
  });
  const app = express();
  app.use(express.json());
  mountPdsRegistryRoutes({
    app,
    config,
    registry,
    keyring,
    checks,
    outboundCheck: async () => passingRegistryObservation,
    enrollment,
    keyStatus: () => pdsRegistryKeyStatus(db, keyring),
    admin,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four error-handler arguments.
  app.use((error, _req, res, _next) =>
    res
      .status(error.status ?? 500)
      .json({ error: error.error ?? "Internal", message: error.message }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const basic = (password) =>
    `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  const call = async (path, body, password = config.adminPassword) => {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(password ? { authorization: basic(password) } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const stageAndCheck = async (hostId, order) => {
    const staged = await call("/admin/pds-registry/hosts", {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example`,
        publicUrl: `https://${hostId}.example`,
        internalUrl: `https://${hostId}.internal.example`,
        order,
      },
      credentials: {
        outboundPassword: randomBytes(24).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
      expectedRevision: 0,
      idempotencyKey: `stage-${hostId}`,
    });
    assert.equal(staged.status, 200);
    const checked = await call(`/admin/pds-registry/hosts/${hostId}/check`, {
      expectedRevision: 1,
    });
    assert.equal(checked.status, 200);
    return checked.body.outbound.last.receiptId;
  };

  const legacyReceipt = await stageAndCheck("host-legacy", 1);
  const untrustedReceipt = await stageAndCheck("host-untrusted", 2);
  const trustedReceipt = await stageAndCheck("host-trusted", 3);

  const legacyBody = {
    revision: 1,
    receiptId: legacyReceipt,
    idempotencyKey: "attest-legacy-1",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };
  assert.equal(
    (await call("/admin/pds-registry/hosts/host-legacy/attest", legacyBody, ""))
      .status,
    401,
  );
  for (const badBody of [
    { ...legacyBody, onboardingMode: "existing-stock" },
    { ...legacyBody, exportDigest: "a".repeat(64) },
    { ...legacyBody, trustUnconfirmedEmails: false },
    { ...legacyBody, emptyStock: false },
    { ...legacyBody, hostId: "host-legacy" },
    { ...legacyBody, extra: true },
  ]) {
    const refused = await call(
      "/admin/pds-registry/hosts/host-legacy/attest",
      badBody,
    );
    assert.deepEqual(
      [refused.status, refused.body.error],
      [400, "InvalidRequest"],
      JSON.stringify(badBody),
    );
  }
  const legacyOk = await call(
    "/admin/pds-registry/hosts/host-legacy/attest",
    legacyBody,
  );
  assert.equal(legacyOk.status, 200);
  assert.equal(legacyOk.body.onboardingMode, "empty-stock");

  const existingBase = {
    revision: 1,
    receiptId: untrustedReceipt,
    idempotencyKey: "attest-existing-untrusted",
    onboardingMode: "existing-stock",
    exportDigest: "a".repeat(64),
    expectedAccountCount: 3,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };
  for (const badBody of [
    { ...existingBase, emptyStock: true },
    { ...existingBase, exportDigest: "bad-digest" },
    { ...existingBase, expectedAccountCount: 0 },
    { ...existingBase, expectedAccountCount: 1.5 },
    { ...existingBase, trustUnconfirmedEmails: "true" },
    { ...existingBase, onboardingMode: "unknown" },
    { ...existingBase, hostId: "host-untrusted" },
    { ...existingBase, extra: true },
  ]) {
    const refused = await call(
      "/admin/pds-registry/hosts/host-untrusted/attest",
      badBody,
    );
    assert.deepEqual(
      [refused.status, refused.body.error],
      [400, "InvalidRequest"],
      JSON.stringify(badBody),
    );
  }

  const untrustedOk = await call(
    "/admin/pds-registry/hosts/host-untrusted/attest",
    { ...existingBase, trustUnconfirmedEmails: false },
  );
  assert.equal(untrustedOk.status, 200);
  assert.equal(untrustedOk.body.onboardingMode, "existing-stock");
  assert.equal(untrustedOk.body.trustUnconfirmedEmails, false);
  assert.equal(untrustedOk.body.exportDigest, "a".repeat(64));
  assert.equal(untrustedOk.body.expectedAccountCount, 3);
  const untrustedShown = await call("/admin/pds-registry/hosts/host-untrusted");
  assert.equal(untrustedShown.status, 200);
  assert.equal(
    untrustedShown.body.attestation.onboardingMode,
    "existing-stock",
  );
  assert.equal(untrustedShown.body.attestation.trustUnconfirmedEmails, false);
  assert.equal(untrustedShown.body.attestation.expectedAccountCount, 3);

  const trustedOk = await call(
    "/admin/pds-registry/hosts/host-trusted/attest",
    {
      revision: 1,
      receiptId: trustedReceipt,
      idempotencyKey: "attest-existing-trusted",
      onboardingMode: "existing-stock",
      emptyStock: false,
      exportDigest: "b".repeat(64),
      expectedAccountCount: 7,
      trustUnconfirmedEmails: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    },
  );
  assert.equal(trustedOk.status, 200);
  assert.equal(trustedOk.body.onboardingMode, "existing-stock");
  assert.equal(trustedOk.body.trustUnconfirmedEmails, true);
  assert.equal(trustedOk.body.exportDigest, "b".repeat(64));
  assert.equal(trustedOk.body.expectedAccountCount, 7);
  const trustedShown = await call("/admin/pds-registry/hosts/host-trusted");
  assert.equal(trustedShown.status, 200);
  assert.equal(trustedShown.body.attestation.trustUnconfirmedEmails, true);
});

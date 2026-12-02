import assert from "node:assert/strict";
import test from "node:test";
import { createECDH, randomBytes } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import express from "express";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { createProtocolRouting } from "../../dist/src/http/protocol-authentication.mjs";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { mountPdsRegistryRoutes } from "../../dist/src/features/pds-registry/routes.mjs";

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

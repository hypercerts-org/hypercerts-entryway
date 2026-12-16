import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { SignJWT, importJWK } from "jose";
import { Secp256k1Keypair } from "@atproto/crypto";
import { testDatabaseConfiguration } from "../tests/support/database-fixture.mjs";
import { openDatabase } from "../dist/src/database/connection.js";
import { seedRegistry } from "../tests/support/registry-fixture.mjs";
import { createRegistryBootstrap } from "../dist/src/compose-registry-bootstrap.mjs";
import { pdsPublicTrust } from "../dist/src/features/pds-registry/trust.mjs";
import { createLifecycle } from "../dist/src/http/lifecycle.js";
import {
  keyringCheckValue,
  secretCheckValue,
} from "../dist/src/http/config-fingerprint.js";
import { createApp } from "../dist/src/app.mjs";
import { createMailFeature } from "../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../dist/src/database/drizzle/mail-outbox.js";
import { eq } from "drizzle-orm";
import {
  insertPlacedAccount,
  placementClaimVerifier,
} from "../tests/support/registry-fixture.mjs";
import { createOperationOwnership } from "../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../dist/src/database/drizzle/operation-ownership.js";
import { createAccountStorage } from "../dist/src/database/drizzle/account-storage.js";

/** The real application assembly (registration order, composition, error
 * handling) over an in-memory authority database. Nothing is stubbed except
 * outbound mail delivery; no request here reaches a PDS or the directory. */
async function application(
  t,
  authorityState,
  seedOptions = {},
  instanceLocator,
) {
  const issuer = "https://entryway.example.test";
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      { format: "jwk" },
    ),
    alg: "ES256K",
  };
  const pds = (id) => ({
    id,
    url: `https://${id}.example.test/`,
    internalUrl: `https://${id}.example.test/`,
    did: `did:web:${id}.example.test`,
    adminPassword: randomBytes(16).toString("hex"),
  });
  const hosts = [pds("pds1"), pds("pds2")];
  const config = {
    issuer,
    serviceDid: "did:web:entryway.example.test",
    clientUrl: "https://client.example.test",
    handleDomains: [".example.test"],
    plcUrl: "http://plc.invalid:2582",
    jwtJwk,
    jwtPublicHex: `04${Buffer.from(jwtJwk.x, "base64url").toString("hex")}${Buffer.from(jwtJwk.y, "base64url").toString("hex")}`,
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: offline.did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(16).toString("hex"),
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
    database: { backend: "sqlite", mode: "multi-node" },
  };
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const seeded = await seedRegistry(db, hosts, {
    trust: pdsPublicTrust(config),
    ...seedOptions,
  });
  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: { send: async () => {} },
  });
  const lifecycle = createLifecycle({
    probe: async (timeout) =>
      (!authorityState || authorityState.available) &&
      (await db.probe(timeout)),
    configuration: { probeTimeoutMs: 100, shutdownTimeoutMs: 1000 },
  });
  lifecycle.initialize();
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
    instanceLocator,
  });
  const { app } = await createApp({
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
    registryRuntime: runtime,
    config,
    db,
    mail,
    ...(lifecycle ? { lifecycle } : {}),
    instanceLocator,
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const bootstrapServer = runtime.app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => bootstrapServer.close(resolve)));
  await once(bootstrapServer, "listening");
  const call = (
    path,
    { method = "POST", headers = {}, json, port = server.address().port } = {},
  ) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            host: new URL(issuer).host,
            ...(json === undefined
              ? {}
              : { "content-type": "application/json" }),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let body;
            try {
              body = JSON.parse(text);
            } catch {
              body = undefined;
            }
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body,
              text,
            });
          });
        },
      );
      request.on("error", reject);
      request.end(json === undefined ? undefined : JSON.stringify(json));
    });
  const bootstrapCall = (path, options = {}) =>
    call(path, { ...options, port: bootstrapServer.address().port });
  const sign = async (typ, claims, issuedAt = Math.floor(Date.now() / 1000)) =>
    new SignJWT({
      scope: "com.atproto.access",
      sid: randomBytes(32).toString("base64url"),
      ...claims,
    })
      .setProtectedHeader({ alg: "ES256K", typ })
      .setSubject("did:plc:ordinaryaccount")
      .setIssuer(issuer)
      .setJti(randomBytes(32).toString("base64url"))
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + (typ === "at+jwt" ? 300 : 3600))
      .sign(await importJWK(jwtJwk, "ES256K"));
  return { call, bootstrapCall, config, hosts, sign, db, seeded, runtime };
}

for (const instanceLocator of [
  undefined,
  { hostname: "node-a", platform: { replicaId: "r-a", deploymentId: "d-a" } },
])
  test(`through both applications, /_ready is gated and names the answering process (${instanceLocator ? "platform" : "default"} locator)`, async (t) => {
    const app = await application(t, undefined, {}, instanceLocator);
    const basic = (password) => ({
      method: "GET",
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
      },
    });
    const bodies = [];
    for (const ready of [app.call, app.bootstrapCall]) {
      assert.equal((await ready("/_ready", { method: "GET" })).status, 401);
      assert.equal((await ready("/_ready", basic("wrong"))).status, 401);
      const response = await ready("/_ready", basic(app.config.adminPassword));
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.instance, {
        instanceId: response.headers["x-entryway-instance"],
        deploymentMode: "multi-node",
        ...(instanceLocator ?? { hostname: response.body.instance.hostname }),
      });
      bodies.push(response.body);
    }
    const [serving, bootstrap] = bodies;
    assert.equal(serving.status, "ready");
    for (const key of ["schema", "pending", "custody"])
      assert.ok(key in serving);
    assert.deepEqual(Object.keys(bootstrap), [
      "instance",
      "fingerprint",
      "authorityPhase",
    ]);
    assert.equal(serving.fingerprint.authority, "registry-serving");
    assert.equal(bootstrap.fingerprint.authority, "bootstrap");
    const parts = ({ digest: _digest, authority: _authority, ...rest }) => rest;
    assert.deepEqual(parts(serving.fingerprint), parts(bootstrap.fingerprint));
    assert.notEqual(serving.fingerprint.digest, bootstrap.fingerprint.digest);
    const { keyring } = app.seeded;
    assert.equal(serving.fingerprint.keyring.activeKeyId, keyring.activeKeyId);
    assert.deepEqual(
      serving.fingerprint.keyring.keyIds,
      [...keyring.keys.keys()].sort(),
    );
    assert.deepEqual(
      Object.keys(serving.fingerprint.keyring.keyChecks),
      serving.fingerprint.keyring.keyIds,
    );
    for (const [id, check] of Object.entries(
      serving.fingerprint.keyring.keyChecks,
    ))
      assert.equal(check, keyringCheckValue(id, keyring.keys.get(id)));
    assert.deepEqual(serving.fingerprint.signing, {
      ...pdsPublicTrust(app.config),
      plcRecoveryKeyDid: app.config.plcRecoveryKeyDid,
    });
    assert.deepEqual(serving.fingerprint.secrets, {
      dpop: secretCheckValue("dpop", app.config.dpopSecret),
      session: secretCheckValue("session", app.config.betterAuthSecret),
    });
    const expectedPhase = { phase: "registry-serving", generation: 2 };
    assert.deepEqual(serving.authorityPhase, expectedPhase);
    assert.deepEqual(bootstrap.authorityPhase, expectedPhase);
    // These fixture secrets are 64 random hex characters; a 64-character
    // collision with a digest is not a practical concern.
    const text = JSON.stringify(serving) + JSON.stringify(bootstrap);
    for (const secret of [
      app.config.adminPassword,
      app.config.dpopSecret,
      app.config.betterAuthSecret,
      app.config.plcRotationKeyHex,
      app.config.jwtJwk.d,
      app.config.clientUrl,
      ...app.hosts.map((host) => host.adminPassword),
      ...[...keyring.keys.values()].map((key) => key.toString("base64")),
    ])
      assert.ok(!text.includes(secret));
    for (const ready of [app.call, app.bootstrapCall]) {
      assert.deepEqual(
        Object.keys((await ready("/_readyz", { method: "GET" })).body),
        ["status", "instanceId"],
      );
      assert.deepEqual(
        Object.keys((await ready("/_health", { method: "GET" })).body),
        ["status", "role"],
      );
    }
  });

test("/_ready limits rejected credentials per application and counts nothing else", async (t) => {
  const basic = (password) => ({
    method: "GET",
    headers: {
      authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
    },
  });
  const limited = await application(t);
  const fresh = await application(t);
  for (const name of ["call", "bootstrapCall"]) {
    const ready = limited[name];
    for (let i = 0; i < 60; i += 1)
      assert.equal((await ready("/_ready", basic("wrong"))).status, 401);
    const refused = await ready("/_ready", basic("wrong"));
    assert.equal(refused.status, 429);
    assert.equal(refused.text, "Too Many Requests");
    const valid = await ready("/_ready", basic(limited.config.adminPassword));
    assert.equal(valid.status, 429);
    for (let i = 0; i < 61; i += 1)
      assert.equal(
        (await fresh[name]("/_ready", basic(fresh.config.adminPassword)))
          .status,
        200,
      );
  }
});

test("through the real application, requests without an incoming selector keep the ordinary routes", async (t) => {
  const { call } = await application(t);
  const create = await call("/xrpc/com.atproto.server.createAccount", {
    json: {},
  });
  assert.equal(create.status, 400);
  assert.notEqual(create.body.error, "ArrivalExpired");
  const submit = await call("/xrpc/com.atproto.identity.submitPlcOperation", {
    json: { operation: {} },
  });
  assert.equal(submit.status, 401);
  assert.equal(submit.body.error, "AuthRequired");
  const refresh = await call("/xrpc/com.atproto.server.refreshSession", {
    headers: { authorization: "Bearer not-a-token" },
  });
  assert.equal(refresh.status, 400);
  assert.equal(refresh.body.error, "InvalidToken");
  const activate = await call("/xrpc/com.atproto.server.activateAccount", {
    headers: { authorization: "Bearer not-a-token" },
  });
  assert.equal(activate.status, 401);
  assert.equal(activate.body.error, "InvalidToken");
  const anonymous = await call("/xrpc/com.atproto.server.activateAccount");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error, "AuthRequired");
});

test("through the real application, the arrival-code header reaches the incoming handlers and nothing else", async (t) => {
  const { call } = await application(t);
  const headers = { "entryway-arrival-code": "A".repeat(32) };
  const create = await call("/xrpc/com.atproto.server.createAccount", {
    headers,
    json: { handle: "someone.example.test" },
  });
  assert.equal(create.status, 409);
  assert.equal(create.body.error, "ArrivalExpired");
  assert.equal(create.headers["cache-control"], "no-store");
  const submit = await call("/xrpc/com.atproto.identity.submitPlcOperation", {
    headers,
    json: { operation: {} },
  });
  assert.equal(submit.status, 409);
  assert.equal(submit.body.error, "ArrivalExpired");
  // The header never makes an incoming request fall through to ordinary routes.
  const shape = await call("/xrpc/com.atproto.server.createAccount", {
    headers,
    json: { email: "x@example.test", handle: "x.example.test", plcOp: {} },
  });
  assert.equal(shape.status, 400);
  assert.equal(shape.body.error, "InvalidRequest");
});

test("through the real application, the browser surfaces are registered and gated", async (t) => {
  const { call } = await application(t);
  const page = await call("/incoming", { method: "GET" });
  assert.equal(page.status, 303);
  assert.equal(page.headers.location, "/login");
  const crossSite = await call("/incoming/prepare", {
    headers: { origin: "https://evil.example.test" },
    json: { did: "x", handle: "y", otp: "1", csrf: "c" },
  });
  assert.equal(crossSite.status, 400);
  assert.equal(crossSite.body.error, "InvalidRequest");
});

test("through the real application, a genuine but untracked expired or revoked credential gets the ordinary route's answer", async (t) => {
  const { call, config, hosts, sign } = await application(t);
  const stale = Math.floor(Date.now() / 1000) - 3600;
  const access = {
    aud: hosts[0].did,
  };
  const refresh = { aud: config.serviceDid, scope: "com.atproto.refresh" };
  const ordinary = {};
  for (const [name, path, jwt] of [
    ["expired access", "activateAccount", await sign("at+jwt", access, stale)],
    ["unknown-family access", "activateAccount", await sign("at+jwt", access)],
    [
      "expired refresh",
      "refreshSession",
      await sign("refresh+jwt", refresh, stale),
    ],
    [
      "unknown-family refresh",
      "refreshSession",
      await sign("refresh+jwt", refresh),
    ],
  ]) {
    const response = await call(`/xrpc/com.atproto.server.${path}`, {
      headers: { authorization: `Bearer ${jwt}` },
    });
    ordinary[name] = [response.status, response.body.error];
  }
  // Statuses are the ordinary handlers' own, observed without the incoming
  // handlers: activation answers 401 (never the incoming 400 ExpiredToken).
  assert.deepEqual(ordinary, {
    "expired access": [401, "InvalidToken"],
    "unknown-family access": [401, "InvalidToken"],
    "expired refresh": [400, "ExpiredToken"],
    "unknown-family refresh": [400, "InvalidToken"],
  });
});

test("application liveness survives an authority outage while readiness fails", async (t) => {
  const authorityState = { available: true };
  const { call, db } = await application(t, authorityState);
  assert.equal((await call("/_readyz", { method: "GET" })).status, 200);
  authorityState.available = false;
  let reads = 0;
  t.mock.method(db, "read", async () => {
    reads++;
    throw new Error("authority unavailable");
  });
  const live = await call("/_health", { method: "GET" });
  assert.equal(live.status, 200);
  assert.deepEqual(live.body, {
    status: "ok",
    role: "entryway",
  });
  assert.equal(reads, 0);
  const ready = await call("/_readyz", { method: "GET" });
  assert.equal(ready.status, 503);
  assert.equal(ready.body.status, "unavailable");
});

test("a node whose keyring lacks a referenced key withdraws itself from both applications", async (t) => {
  const app = await application(t);
  const events = [];
  t.mock.method(console, "error", (line) => events.push(line));
  const basic = {
    method: "GET",
    headers: {
      authorization: `Basic ${Buffer.from(`admin:${app.config.adminPassword}`).toString("base64")}`,
    },
  };
  await app.runtime.checkRegistryKeys();
  assert.equal((await app.call("/_readyz", { method: "GET" })).status, 200);
  assert.equal((await app.call("/_ready", basic)).status, 200);
  assert.equal((await app.bootstrapCall("/_ready", basic)).status, 200);
  assert.deepEqual(events, []);

  const [row] = await app.db.read("pds_host_credentials");
  await app.db.transact(() =>
    app.db.update(
      "pds_host_credentials",
      { key_id: "not-loaded" },
      eq(app.db.tables.pds_host_credentials.host_id, row.host_id),
    ),
  );
  await app.runtime.checkRegistryKeys();
  const withdrawn = await app.call("/_readyz", { method: "GET" });
  assert.equal(withdrawn.status, 503);
  assert.equal(withdrawn.body.status, "unavailable");
  assert.equal((await app.call("/_ready", basic)).status, 503);
  assert.equal((await app.bootstrapCall("/_ready", basic)).status, 503);
  assert.equal((await app.call("/_health", { method: "GET" })).status, 200);
  assert.equal(
    (await app.bootstrapCall("/_health", { method: "GET" })).status,
    200,
  );
  assert.equal(events.length, 1);
  const event = JSON.parse(events[0]);
  assert.equal(typeof event.hostname, "string");
  assert.deepEqual(event, {
    event: "registry.keyring.unavailable",
    code: "PdsRegistryKeyUnavailable",
    missingCount: 1,
    referencedKeyIds: [
      ...new Set(
        [
          ...(await app.db.read("pds_host_credentials")),
          ...(await app.db.read("pds_host_credential_requests")),
        ].map((stored) => stored.key_id),
      ),
    ].sort(),
    instanceId: withdrawn.headers["x-entryway-instance"],
    hostname: event.hostname,
  });
  for (const key of app.seeded.keyring.keys.values())
    assert.ok(!events[0].includes(key.toString("base64")));

  await app.runtime.checkRegistryKeys();
  assert.equal((await app.call("/_readyz", { method: "GET" })).status, 503);
});

test("a node that holds every referenced key stays ready", async (t) => {
  const app = await application(t);
  const events = [];
  t.mock.method(console, "error", (line) => events.push(line));
  for (let check = 0; check < 3; check++) {
    await app.runtime.checkRegistryKeys();
    assert.equal((await app.call("/_readyz", { method: "GET" })).status, 200);
  }
  assert.deepEqual(events, []);
});

test("through the real application, a registry refusal keeps its documented code in the body and the log event", async (t) => {
  const { call, config } = await application(t);
  const events = [];
  t.mock.method(console, "error", (line) => events.push(line));
  const authorization = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const refused = await call("/admin/pds-registry/keyring/rewrap", {
    headers: { authorization },
    json: { activeKeyId: "not-this-nodes-active-key" },
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "PdsRegistryKeyringMismatch");
  const logged = events.map((line) => JSON.parse(line));
  assert.deepEqual(
    logged.map(({ status, code }) => ({ status, code })),
    [{ status: 409, code: "PdsRegistryKeyringMismatch" }],
  );
  // Codes the routes deliberately map to InvalidRequest keep that mapping.
  const invalid = await call("/admin/pds-registry/hosts/pds1/lifecycle", {
    headers: { authorization },
    json: {
      command: "nonexistent-command",
      revision: 1,
      expectedLifecycleVersion: 1,
      commandKey: "k",
    },
  });
  assert.deepEqual(
    { status: invalid.status, error: invalid.body.error },
    { status: 400, error: "InvalidRequest" },
  );
});

test("through the real application, an ineligible host's enable is a conflict named OperationConflict", async (t) => {
  // Seeded without health samples, so the hosts are disabled and cannot be
  // enabled: the store's PdsLifecycleIneligible is answered as an operation
  // conflict, not under its own name.
  const { call, config } = await application(t, undefined, { enable: false });
  const events = [];
  t.mock.method(console, "error", (line) => events.push(line));
  const authorization = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const refused = await call("/admin/pds-registry/hosts/pds1/lifecycle", {
    headers: { authorization },
    json: {
      command: "enable",
      revision: 1,
      expectedLifecycleVersion: 0,
      commandKey: "enable-unhealthy",
    },
  });
  assert.deepEqual(
    { status: refused.status, error: refused.body.error },
    { status: 409, error: "OperationConflict" },
  );
  assert.deepEqual(
    events.map((line) => {
      const { status, code } = JSON.parse(line);
      return { status, code };
    }),
    [{ status: 409, code: "OperationConflict" }],
  );
});

test("through the real application, /.well-known/atproto-did and resolveHandle refuse departed accounts", async (t) => {
  const { call, db, seeded } = await application(t);
  const placement = seeded.placement();
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "app-departed-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const did = "did:plc:dddddddddddddddddddddddd";
  const handle = "departed.example.test";
  await insertPlacedAccount(
    { db, placement, ownership, storage },
    {
      did,
      handle,
      pdsId: "pds1",
      email: "departed@example.test",
      emailVerified: true,
      status: "active",
    },
  );
  const activeWellKnown = await call("/.well-known/atproto-did", {
    method: "GET",
    headers: { host: handle },
  });
  assert.equal(activeWellKnown.status, 200);
  assert.equal(activeWellKnown.text, did);

  await db.update(
    "accounts",
    { status: "departed" },
    eq(db.tables.accounts.did, did),
  );

  const departedWellKnown = await call("/.well-known/atproto-did", {
    method: "GET",
    headers: { host: handle },
  });
  assert.equal(departedWellKnown.status, 404);

  const departedResolve = await call(
    `/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
    { method: "GET" },
  );
  assert.equal(departedResolve.status, 400);
  assert.equal(departedResolve.body.error, "HandleNotFound");
});

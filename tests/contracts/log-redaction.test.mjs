import assert from "node:assert/strict";
import test from "node:test";
import { requestFailureEvent } from "../../dist/src/logging/request-event.js";

test("unexpected transport failure logs only a stable code and status", () => {
  const marker = "synthetic-private-token-marker";
  const operationId = "2d00ada4-5c26-4a8b-844d-47d221768e47";
  const event = requestFailureEvent(
    503,
    new Error(`Transport failed: ${marker}`),
    operationId,
  );
  assert.deepEqual(event, {
    event: "request.failed",
    status: 503,
    code: "RequestFailed",
    operationId,
  });
  assert.equal(JSON.stringify(event).includes(marker), false);
  assert.deepEqual(
    requestFailureEvent(
      409,
      { error: "IdentityConflict", message: marker },
      operationId,
    ),
    {
      event: "request.failed",
      status: 409,
      code: "IdentityConflict",
      operationId,
    },
  );
  assert.equal(
    requestFailureEvent(401, { error: "AuthRequired" }, operationId).code,
    "AuthRequired",
  );
  assert.deepEqual(
    requestFailureEvent(
      502,
      { error: "SyntheticPrivateToken123", message: marker },
      operationId,
    ),
    {
      event: "request.failed",
      status: 502,
      code: "RequestFailed",
      operationId,
    },
  );
});

test("registry and arrival refusal codes reach the log event, unknown codes do not", () => {
  const operationId = "2d00ada4-5c26-4a8b-844d-47d221768e47";
  for (const code of [
    "PdsModeChangeBlocked",
    "PdsSuccessorIdentityChanged",
    "PdsRegistryKeyringMismatch",
    "PdsRegistryKeyUnavailable",
    "PdsDrainConflict",
    "PdsLifecycleIneligible",
    "PdsRetirementBlocked",
    "PdsRetentionConflict",
    "ArrivalDestinationChanged",
    "AccountSelectionRequired",
    "RequiredSignerUnavailable",
  ])
    assert.deepEqual(
      requestFailureEvent(409, { error: code, message: "m" }, operationId),
      { event: "request.failed", status: 409, code, operationId },
      code,
    );
  assert.deepEqual(
    requestFailureEvent(
      503,
      { error: "PdsRegistryKeyUnavailable", message: "m" },
      operationId,
    ),
    {
      event: "request.failed",
      status: 503,
      code: "PdsRegistryKeyUnavailable",
      operationId,
    },
  );
  assert.equal(
    requestFailureEvent(409, { error: "PdsSomethingElse" }, operationId).code,
    "RequestFailed",
  );
});

test("PDS import, authority-phase import pending and undelegated PLC authority codes reach the log event, unknown import codes do not", () => {
  const operationId = "2d00ada4-5c26-4a8b-844d-47d221768e47";
  for (const code of [
    "PdsImportConflict",
    "PdsImportDigestMismatch",
    "PdsImportBatchConflict",
    "PdsImportVerificationFailed",
    "PdsImportIncomplete",
    "PdsImportCancelRefused",
    "PdsImportCountExceeded",
    "AuthorityPhaseImportPending",
    "AuthorityNotDelegated",
    "PdsVerifierPolicyConflict",
  ]) {
    assert.deepEqual(
      requestFailureEvent(409, { error: code, message: "m" }, operationId),
      { event: "request.failed", status: 409, code, operationId },
      code,
    );
  }
  assert.equal(
    requestFailureEvent(409, { error: "PdsImportUnknown" }, operationId).code,
    "RequestFailed",
  );
});

test("managed createAccount custody refusal uses the application sanitizer without sensitive fields", async (t) => {
  const { randomBytes, generateKeyPairSync } = await import("node:crypto");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const { openDatabase } =
    await import("../../dist/src/database/connection.js");
  const { testDatabaseConfiguration } =
    await import("../support/database-fixture.mjs");
  const { seedRegistry } = await import("../support/registry-fixture.mjs");
  const { createRegistryBootstrap } =
    await import("../../dist/src/compose-registry-bootstrap.mjs");
  const { pdsPublicTrust } =
    await import("../../dist/src/features/pds-registry/trust.mjs");
  const { createApp } = await import("../../dist/src/app.mjs");
  const { createLifecycle } = await import("../../dist/src/http/lifecycle.js");
  const { testLifecycleConfiguration } =
    await import("../support/lifecycle-fixture.mjs");
  const { createMailFeature } =
    await import("../../dist/src/mail/create-mail.js");
  const { createMailOutbox } =
    await import("../../dist/src/database/drizzle/mail-outbox.js");
  const { createProtocolRouting } =
    await import("../../dist/src/http/protocol-authentication.mjs");
  const { mountAccountRegistrationXrpc } =
    await import("../../dist/src/features/account-registration/xrpc-routes.mjs");
  const { HttpError } = await import("../../dist/src/http/http-error.mjs");
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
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
    plcRecoveryKeyDid: offline.did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(32).toString("hex"),
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
  };
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const seeded = await seedRegistry(
    db,
    [
      {
        id: "pds1",
        did: "did:web:pds1.example.test",
        url: "https://pds1.example.test/",
      },
    ],
    { trust: pdsPublicTrust(config) },
  );
  const lifecycle = createLifecycle({
    probe: db.probe,
    configuration: testLifecycleConfiguration,
  });
  lifecycle.initialize();
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
  });
  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: { send: async () => {} },
  });
  const { app: assembled } = await createApp({
    config,
    db,
    mail,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryRuntime: runtime,
  });
  const errorHandler = assembled._router.stack.findLast(
    ({ handle }) => handle.length === 4,
  )?.handle;
  assert.equal(typeof errorHandler, "function");
  const routes = new Map();
  const app = Object.fromEntries(
    ["get", "post", "all"].map((method) => [
      method,
      (path, handler) => routes.set(`${method}:${path}`, handler),
    ]),
  );
  const routing = await createProtocolRouting({
    app,
    db,
    config,
    accounts: {},
    accountAccess: {},
    oauth: {},
    legacy: {},
  });
  const marker = "synthetic-private-marker";
  const failure = new HttpError(
    409,
    "CustodyConflict",
    "A newer custody observation is retained",
  );
  failure.privateDetail = marker;
  const did = "did:plc:syntheticfixture";
  mountAccountRegistrationXrpc({
    app,
    accounts: {},
    oauth: {},
    legacy: {},
    protocolOperations: { rateLimit: async () => {} },
    migration: {
      importAccount: async () => {
        throw failure;
      },
    },
    ...routing,
    migrationPrincipal: async () => ({ did }),
  });
  const request = {
    body: { did, token: marker },
    headers: { authorization: `Bearer ${marker}` },
    ip: "127.0.0.1",
  };
  const operationId = "2d00ada4-5c26-4a8b-844d-47d221768e47";
  const logs = [];
  const previous = console.error;
  console.error = (value) => logs.push(value);
  t.after(() => {
    console.error = previous;
  });
  const response = await new Promise((resolve, reject) => {
    const res = {
      locals: { operationId },
      set() {
        return this;
      },
      status(value) {
        this.statusCode = value;
        return this;
      },
      json(body) {
        resolve({ status: this.statusCode, body });
      },
    };
    routes.get("post:/xrpc/com.atproto.server.createAccount")(
      request,
      res,
      (error) => {
        try {
          errorHandler(error, request, res, () =>
            reject(new Error("Unexpected next")),
          );
        } catch (caught) {
          reject(caught);
        }
      },
    );
  });
  assert.deepEqual(response, {
    status: 409,
    body: {
      error: "CustodyConflict",
      message: "A newer custody observation is retained",
    },
  });
  assert.deepEqual(
    logs.map((line) => JSON.parse(line)),
    [
      {
        event: "request.failed",
        status: 409,
        code: "CustodyConflict",
        operationId,
      },
    ],
  );
  assert.equal(JSON.stringify({ response, logs }).includes(marker), false);
});

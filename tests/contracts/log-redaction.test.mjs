import assert from "node:assert/strict";
import test from "node:test";
import { requestFailureEvent } from "../../dist/src/logging/request-event.js";
import { newAdminKey } from "../../dist/src/database/admin-key-digest.js";
import { createProtocolWorld } from "../support/protocol-world.mjs";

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
      (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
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

test("a call with a delegated admin key logs no part of the credential, and a change names the key", async (t) => {
  const world = await createProtocolWorld();
  t.after(() => world.close());
  const { did } = await world.signUp("logged");
  const { key, secret } = await world.succeeds(
    "org.hypercerts.entryway.admin.createAdminKey",
    {
      ...world.asAdmin(),
      body: {
        hostId: "pds1",
        label: "a label that is not logged",
        preset: "moderation",
        expiresAt: Date.now() + 60 * 60_000,
      },
    },
  );
  const lines = [];
  for (const level of ["log", "info", "warn", "error"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const secretOf = (password) => password.split(".")[2];
  /** Answers with the status and the lines of a call. */
  const logged = async (password, nsid, options) => {
    lines.length = 0;
    const credentials = Buffer.from(`admin:${password}`).toString("base64");
    const { status } = await world.call(nsid, {
      ...options,
      authorization: `Basic ${credentials}`,
    });
    const text = lines.join("\n");
    for (const part of [password, secretOf(password), credentials])
      assert.ok(!text.includes(part), nsid);
    assert.doesNotMatch(text, /a label that|did:plc:/);
    return { status, text, lines: lines.map((line) => JSON.parse(line)) };
  };
  const takedown = (named) => ({
    body: {
      subject: { $type: "com.atproto.admin.defs#repoRef", did: named },
      takedown: { applied: true },
    },
  });
  const UPDATE = "com.atproto.admin.updateSubjectStatus";

  const wrong = [
    newAdminKey().key,
    secret.replace(/[^.]+$/, newAdminKey().secret),
  ];
  for (const password of wrong) {
    const failed = await logged(password, UPDATE, takedown(did));
    assert.equal(failed.status, 401);
    assert.ok(!failed.text.includes(password.split(".")[1]));
    assert.deepEqual(
      failed.lines.map(({ event, code }) => [event, code]),
      [["request.failed", "AuthRequired"]],
    );
  }

  const actionOf = ({ lines: written }) => {
    const [{ operationId, ...action }, ...more] = written.filter(
      ({ event }) => event === "admin.action",
    );
    assert.ok(operationId);
    assert.deepEqual(more, []);
    return action;
  };
  const byKey = {
    event: "admin.action",
    actorDid: null,
    actorRole: "delegated-key",
    keyId: key.id,
  };
  assert.deepEqual(actionOf(await logged(secret, UPDATE, takedown(did))), {
    ...byKey,
    action: UPDATE,
    outcome: "ok",
  });
  const DELETE = "com.atproto.admin.deleteAccount";
  for (const [nsid, options] of [
    [UPDATE, takedown("did:plc:nobodynobodynobodynobody")],
    [DELETE, { body: { did } }],
  ])
    assert.deepEqual(actionOf(await logged(secret, nsid, options)), {
      ...byKey,
      action: nsid,
      outcome: "Forbidden",
    });
  const byReader = { ...byKey, event: "admin.read", hostId: "pds1" };
  const readOf = async (password, nsid, query) => {
    const { text, lines: written } = await logged(password, nsid, { query });
    for (const value of Object.values(query))
      assert.ok(!text.includes(value), nsid);
    return written
      .filter(({ event }) => event !== "request.failed")
      .map(({ operationId, ...line }) => {
        assert.ok(operationId);
        return line;
      });
  };
  const STATUS = "com.atproto.admin.getSubjectStatus";
  const SEARCH = "com.atproto.admin.searchAccounts";
  const nobody = "did:plc:nobodynobodynobodynobody";
  for (const [nsid, query, outcome] of [
    [STATUS, { did }, "ok"],
    [STATUS, { did: nobody }, "Forbidden"],
    // Not in the capabilities of the key.
    [SEARCH, { email: "someone@example.com" }, "Forbidden"],
  ])
    assert.deepEqual(await readOf(secret, nsid, query), [
      { ...byReader, action: nsid, outcome },
    ]);
  assert.deepEqual(
    await readOf(world.config.adminPassword, STATUS, { did }),
    [],
  );

  // The one method of the console that takes a key logs in the same way.
  const REVOKE = "revokeAccountSessions";
  const revoke = (password, named = did) =>
    logged(password, `org.hypercerts.entryway.admin.${REVOKE}`, {
      body: { did: named },
    });
  assert.deepEqual(actionOf(await revoke(secret)), {
    ...byKey,
    action: REVOKE,
    outcome: "Forbidden",
  });
  const full = await world.succeeds(
    "org.hypercerts.entryway.admin.createAdminKey",
    {
      ...world.asAdmin(),
      body: {
        hostId: "pds1",
        label: "a label that is not logged",
        preset: "full",
        expiresAt: Date.now() + 60 * 60_000,
      },
    },
  );
  const byFullKey = { ...byKey, keyId: full.key.id };
  for (const [name, query] of [
    ["getAccountInfo", { did }],
    ["getAccountInfos", { dids: did }],
    ["searchAccounts", { email: "logged@example" }],
    ["getInviteCodes", { sort: "recent" }],
  ]) {
    const action = `com.atproto.admin.${name}`;
    assert.deepEqual(await readOf(full.secret, action, query), [
      { ...byReader, keyId: full.key.id, action, outcome: "ok" },
    ]);
  }
  for (const [named, outcome] of [
    [did, "ok"],
    ["did:plc:nobodynobodynobodynobody", "Forbidden"],
  ])
    assert.deepEqual(actionOf(await revoke(full.secret, named)), {
      ...byFullKey,
      action: REVOKE,
      outcome,
    });

  const note = "a note about the person";
  for (const action of [
    "com.atproto.admin.disableAccountInvites",
    "com.atproto.admin.enableAccountInvites",
  ]) {
    const changed = await logged(full.secret, action, {
      body: { account: did, note },
    });
    assert.ok(!changed.text.includes(note));
    assert.deepEqual(actionOf(changed), {
      ...byFullKey,
      action,
      outcome: "ok",
    });
  }
});

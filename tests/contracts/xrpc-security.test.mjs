import {
  seedRegistry,
  registryAccountResources,
} from "../support/registry-fixture.mjs";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { mountXrpc } from "../../dist/src/compose-protocol.mjs";
import { refuseOAuthAccountMethod } from "../../dist/src/http/protocol-authentication.mjs";
import { ScopePermissionsTransition } from "@atproto/oauth-scopes";
import {
  testDatabaseConfiguration,
  query,
} from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { newAdminKey } from "../../dist/src/database/admin-key-digest.js";
import {
  commandOf,
  isGatewayMethod,
} from "../../dist/src/http/admin-gateway-commands.js";
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";
import { createProtocolWorld } from "../support/protocol-world.mjs";
import { newDelegate, openGrant } from "../support/ucan-client.mjs";

async function fixture(t, { oauth = {}, protocolOperations = {} } = {}) {
  const databaseConfiguration = await testDatabaseConfiguration();
  const db = await openDatabase(databaseConfiguration);
  t.after(async () => await db.close());
  const signer = await Secp256k1Keypair.create();
  const { did, op } = await plc.createOp({
    signingKey: signer.did(),
    rotationKeys: [signer.did()],
    handle: "alice.entryway.atmosbox.test",
    pds: "https://pds1.entryway.atmosbox.test",
    signer,
  });
  const hosts = [
    {
      id: "pds1",
      url: "https://pds1.entryway.atmosbox.test/",
      did: "did:web:pds1.entryway.atmosbox.test",
      adminPassword: "pds-one-admin",
    },
    {
      id: "pds2",
      url: "https://pds2.entryway.atmosbox.test/",
      did: "did:web:pds2.entryway.atmosbox.test",
      adminPassword: "pds-two-admin",
    },
  ];
  const seeded = await seedRegistry(db, hosts);
  const placement = seeded.placement(db);
  const alice = {
    did,
    handle: "alice.entryway.atmosbox.test",
    email: "alice@example.com",
    pdsId: "pds1",
    pdsUrl: new URL(hosts[0].url).toString(),
    pdsRevision: (await seeded.registry.readHost("pds1")).activeRevision,
    status: "active",
  };
  const bob = {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    handle: "bob.entryway.atmosbox.test",
    email: "bob@example.com",
    pdsId: "pds2",
    pdsUrl: new URL(hosts[1].url).toString(),
    pdsRevision: (await seeded.registry.readHost("pds2")).activeRevision,
    status: "active",
  };
  const config = {
    issuer: "https://entryway.atmosbox.test",
    serviceDid: "did:web:entryway.atmosbox.test",
    adminPassword: "entryway-admin",
    jwtJwk: {
      ...generateKeyPairSync("ec", {
        namedCurve: "secp256k1",
      }).privateKey.export({
        format: "jwk",
      }),
      alg: "ES256K",
    },
  };
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
  });
  const statusChanges = [];
  const accounts = {
    ...registryAccountResources(placement),
    registryVerifier: seeded.verifier,
    ownership,
    async setStatus(did, status) {
      statusChanges.push({ did, status });
    },
    serialized: (did, operation, intent) =>
      ownership.accountStep(did, intent, operation),
    get(id) {
      return (
        [alice, bob].find((row) => [row.did, row.handle].includes(id)) ?? null
      );
    },
    plcClient: {
      async getDocument(id) {
        assert.equal(id, did);
        return plc.formatDidDoc({ did, ...op });
      },
    },
  };
  const legacy = await createLegacy({ db, config, accounts });
  const routes = new Map();
  const app = Object.fromEntries(
    ["get", "post", "all"].map((method) => [
      method,
      (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
    ]),
  );
  const adminCalls = [];
  const security = {
    async revokeAccount() {},
    adminUpdatePassword(actor, body) {
      adminCalls.push({ actor, body });
      return {};
    },
    adminUpdateEmail(actor, body) {
      adminCalls.push({ actor, body });
      return {};
    },
  };
  await mountXrpc({
    app,
    db,
    config,
    accounts,
    legacy,
    security,
    oauth,
    protocolOperations,
  });
  const invoke = (name, { method = "post", body, authorization } = {}) =>
    new Promise((resolve, reject) => {
      const path = `/xrpc/com.atproto.${name}`;
      const req = {
        method: method.toUpperCase(),
        originalUrl: path,
        headers: authorization ? { authorization } : {},
        body,
        query: {},
      };
      const res = {
        set() {
          return this;
        },
        json: resolve,
      };
      req.res = res;
      const handler = routes.get(`${method}:${path}`);
      if (!handler) throw new Error(`Missing mounted route ${name}`);
      Promise.resolve(handler(req, res, reject)).catch(reject);
    });
  const service = (method, overrides = {}) =>
    createServiceJwt({
      iss: did,
      aud: config.serviceDid,
      lxm: `com.atproto.${method}`,
      keypair: signer,
      ...overrides,
    });
  return {
    db,
    databaseConfiguration,
    accounts,
    alice,
    bob,
    config,
    hosts,
    legacy,
    invoke,
    service,
    adminCalls,
    statusChanges,
  };
}

/** The real directory client against a server that is "up", "failing" (503),
 * "hanging" (never answers) or "absent" (404). */
async function directory(t, document) {
  const state = { mode: "up" };
  const answers = {
    up: [200, document],
    failing: [503, { message: "private upstream text" }],
    absent: [404, { message: "DID not registered" }],
  };
  const server = createServer((_req, res) => {
    if (state.mode === "hanging") return;
    if (state.mode === "malformed") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>proxy error</body></html>");
      return;
    }
    const [status, body] = answers[state.mode];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  state.client = new CustodyPlcClient(
    `http://127.0.0.1:${server.address().port}`,
  );
  return state;
}

const getSession = (invoke, token) =>
  invoke("server.getSession", {
    method: "get",
    authorization: `Bearer ${token}`,
  });

for (const mode of ["failing", "hanging", "malformed"])
  test(
    `password sessions omit didDoc while the directory is ${mode}, and forwarded tokens are refused as unavailable`,
    { timeout: 20_000 },
    async (t) => {
      const { alice, accounts, legacy, invoke, service, statusChanges } =
        await fixture(t, { protocolOperations: { rateLimit: async () => {} } });
      const plcDirectory = await directory(
        t,
        await accounts.plcClient.getDocument(alice.did),
      );
      accounts.plcClient = plcDirectory.client;
      const warn = t.mock.method(console, "warn", () => {});
      const password = "password for a directory outage";
      await legacy.setPassword(alice.did, password);
      const signIn = () =>
        invoke("server.createSession", {
          body: { identifier: alice.did, password },
        });
      const refresh = ({ refreshJwt }) =>
        invoke("server.refreshSession", {
          authorization: `Bearer ${refreshJwt}`,
        });
      const read = (token) => getSession(invoke, token);
      const before = await signIn();
      assert.equal(before.didDoc.id, alice.did);

      plcDirectory.mode = mode;
      const forwarded = await service("server.getSession");
      const deactivation = await service("server.deactivateAccount");
      const unavailable = { status: 503, error: "UpstreamUnavailable" };
      const start = performance.now();
      const [created, refreshed, current] = await Promise.all([
        signIn(),
        refresh(before),
        read(before.accessJwt),
        assert.rejects(read(forwarded), unavailable),
        assert.rejects(
          invoke("server.deactivateAccount", {
            authorization: `Bearer ${deactivation}`,
          }),
          unavailable,
        ),
      ]);
      // Three-second deadline, read in parallel: well under a raised limit.
      assert.ok(performance.now() - start < 4_900);
      for (const answer of [created, refreshed, current]) {
        assert.equal(answer.did, alice.did);
        assert.equal(answer.handle, alice.handle);
        assert.equal(answer.active, true);
        assert.equal(answer.didDoc, undefined);
      }
      assert.deepEqual(statusChanges, []);
      // The whole line is pinned: no DID, address or upstream text.
      const expectedStatus =
        mode === "failing" ? 503 : mode === "malformed" ? 502 : 500;
      const line = JSON.stringify({
        event: "session.did-doc-omitted",
        status: expectedStatus,
      });
      assert.deepEqual(
        warn.mock.calls.map((call) => call.arguments),
        [[line], [line], [line]],
      );

      plcDirectory.mode = "up";
      for (const session of [created, refreshed])
        assert.equal((await refresh(session)).didDoc.id, alice.did);
      // The refusal did not spend the forwarded token.
      assert.equal((await read(forwarded)).did, alice.did);
    },
  );

test("a directory that does not know the signer still refuses a forwarded token as invalid", async (t) => {
  const { accounts, invoke, service } = await fixture(t);
  const plcDirectory = await directory(t, {});
  plcDirectory.mode = "absent";
  accounts.plcClient = plcDirectory.client;
  await assert.rejects(getSession(invoke, await service("server.getSession")), {
    status: 401,
    error: "InvalidToken",
  });
});

test("revoked stateless PDS access cannot establish a durable app password through a fresh service JWT", async (t) => {
  const { db, alice, legacy, invoke, service } = await fixture(t);
  await legacy.setPassword(alice.did, "original password before reset");
  const previous = await legacy.createSession({
    identifier: alice.did,
    password: "original password before reset",
  });
  await legacy.setPassword(alice.did, "replacement password after reset");
  await db.set("security:revoked-at", alice.did, Date.now());
  await assert.rejects(
    invoke("server.createAppPassword", {
      authorization: `Bearer ${await service("server.createAppPassword")}`,
      body: { name: "stale-pds-backdoor" },
    }),
    { status: 403, error: "ReauthenticationRequired" },
  );
  await assert.rejects(
    invoke("server.createAppPassword", {
      authorization: `Bearer ${previous.accessJwt}`,
      body: { name: "stale-direct-backdoor" },
    }),
    { status: 401 },
  );
  assert.deepEqual((await legacy.listAppPasswords(alice.did)).passwords, []);
  const fresh = await legacy.createSession({
    identifier: alice.did,
    password: "replacement password after reset",
  });
  const created = await invoke("server.createAppPassword", {
    authorization: `Bearer ${fresh.accessJwt}`,
    body: { name: "fresh-direct-session" },
  });
  assert.equal(created.name, "fresh-direct-session");
  assert.equal((await legacy.listAppPasswords(alice.did)).passwords.length, 1);
});

test("waiting until quarantine ends cannot upgrade a service JWT issued during the revocation window", async (t) => {
  const { db, alice, legacy, invoke, service } = await fixture(t);
  const timestamp = Math.floor(Date.now() / 1000);
  await db.set("security:revoked-at", alice.did, (timestamp - 301) * 1000);
  const delayed = await service("server.createAppPassword", {
    iat: timestamp - 2,
    exp: timestamp + 58,
  });
  await assert.rejects(
    invoke("server.createAppPassword", {
      authorization: `Bearer ${delayed}`,
      body: { name: "delayed-backdoor" },
    }),
    { error: "ReauthenticationRequired" },
  );
  const newlyIssued = await service("server.createAppPassword");
  const created = await invoke("server.createAppPassword", {
    authorization: `Bearer ${newlyIssued}`,
    body: { name: "after-quarantine" },
  });
  assert.equal(created.name, "after-quarantine");
  await assert.rejects(
    invoke("server.createAppPassword", {
      authorization: `Bearer ${newlyIssued}`,
      body: { name: "replayed-service-jwt" },
    }),
    { status: 401 },
  );
  assert.equal((await legacy.listAppPasswords(alice.did)).passwords.length, 1);
});

test("PDS admin credentials cannot mutate another PDS account and body principals never authorize", async (t) => {
  const { alice, bob, config, hosts, invoke, adminCalls } = await fixture(t);
  const basic = (password) =>
    `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  await assert.rejects(
    invoke("admin.updateAccountPassword", {
      authorization: basic(hosts[0].adminPassword),
      body: { did: bob.did, password: "cross-pds takeover password" },
    }),
    { status: 401, error: "AuthRequired" },
  );
  await assert.rejects(
    invoke("admin.updateAccountEmail", {
      authorization: basic(hosts[1].adminPassword),
      body: { account: alice.handle, email: "attacker@example.com" },
    }),
    { status: 401, error: "AuthRequired" },
  );
  await assert.rejects(
    invoke("server.createAppPassword", {
      body: {
        name: "forged-principal",
        did: alice.did,
        kind: "admin",
        authenticatedAt: new Date().toISOString(),
      },
    }),
    { status: 401 },
  );
  assert.deepEqual(adminCalls, []);
  await invoke("admin.updateAccountPassword", {
    authorization: basic(config.adminPassword),
    body: { did: alice.did, password: "legitimate operator reset" },
  });
  assert.equal(adminCalls[0].actor.did, alice.did);
  assert.equal(adminCalls[0].actor.kind, "admin");
  // The operator is the shared password, not the account it acts on.
  assert.deepEqual(adminCalls[0].actor.admin, {
    did: null,
    role: "fleet-admin",
  });
  assert.equal(adminCalls[0].body.did, alice.did);
});

test("mounted credential creation rechecks revocation after awaited authentication", async (t) => {
  const { alice, legacy, invoke } = await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  const authenticated = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const original = legacy.assertAccessCurrent;
  let checks = 0;
  legacy.assertAccessCurrent = async (...args) => {
    const result = await original(...args);
    if (++checks === 1) {
      authenticated.resolve();
      await proceed.promise;
    }
    return result;
  };
  const request = invoke("server.createAppPassword", {
    authorization: `Bearer ${session.accessJwt}`,
    body: { name: "recheck-race" },
  });
  const rejected = assert.rejects(request, { error: "ExpiredToken" });
  await authenticated.promise;
  await legacy.revokeAccount(alice.did);
  proceed.resolve();
  await rejected;
  assert.deepEqual((await legacy.listAppPasswords(alice.did)).passwords, []);
});

test("mounted credential mutation commits before a contending reset which revokes the new credential", async (t) => {
  const { db, databaseConfiguration, accounts, config, alice, legacy, invoke } =
    await fixture(t);
  const session = await legacy.createAccountSession(alice.did);
  const checked = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const original = legacy.assertAccessCurrent;
  let checks = 0;
  let mutationBackend;
  legacy.assertAccessCurrent = async (...args) => {
    const result = await original(...args);
    if (++checks === 2) {
      if (db.backend === "postgresql")
        mutationBackend = (
          await query(db, "SELECT pg_backend_pid() AS id", [], "get")
        ).id;
      checked.resolve();
      await proceed.promise;
    }
    return result;
  };
  const resetDb =
    db.backend === "postgresql"
      ? await openDatabase(databaseConfiguration)
      : db;
  if (resetDb !== db) t.after(() => resetDb.close());
  const resetLegacy = await createLegacy({ db: resetDb, config, accounts });
  const request = invoke("server.createAppPassword", {
    authorization: `Bearer ${session.accessJwt}`,
    body: { name: "creation-before-reset" },
  });
  await checked.promise;
  const resetBackend =
    db.backend === "postgresql"
      ? (await query(resetDb, "SELECT pg_backend_pid() AS id", [], "get")).id
      : null;
  let resetDone = false;
  const reset = resetLegacy
    .revokeAccount(alice.did, { credentials: true })
    .then(() => {
      resetDone = true;
    });
  try {
    if (db.backend === "postgresql") {
      assert.notEqual(resetBackend, mutationBackend);
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const row = await query(
          resetDb,
          "SELECT wait_event_type, wait_event FROM pg_stat_activity WHERE pid = ?",
          [resetBackend],
          "get",
        );
        if (row?.wait_event_type === "Lock" && row.wait_event === "advisory") {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        waiting,
        true,
        "reset must contend with the mounted transaction",
      );
      t.diagnostic(
        JSON.stringify({
          mutationBackend,
          resetBackend,
          heldTransactionObserved: true,
        }),
      );
    }
    assert.equal(resetDone, false);
  } finally {
    proceed.resolve();
  }
  const created = await request;
  await reset;
  assert.equal(created.name, "creation-before-reset");
  assert.deepEqual((await legacy.listAppPasswords(alice.did)).passwords, []);
  await assert.rejects(
    legacy.createSession({ identifier: alice.did, password: created.password }),
    { error: "AuthenticationRequired" },
  );
  await assert.rejects(legacy.verifyAccess(session.accessJwt), {
    error: "ExpiredToken",
  });
});

test("OAuth account refusals match the stock PDS error names and messages", () => {
  const granted = (...scopes) =>
    new ScopePermissionsTransition(["atproto", ...scopes]);
  const refusal = (method, permissions = granted()) => {
    const error = refuseOAuthAccountMethod(method, permissions);
    return (
      error && {
        status: error.status,
        error: error.error,
        message: error.message,
      }
    );
  };

  for (const method of ["requestEmailUpdate", "updateEmail"])
    assert.deepEqual(refusal(method, granted("account:email?action=manage")), {
      status: 403,
      error: "Forbidden",
      message:
        "Use the account manager interface to update email address associated with an account",
    });
  for (const method of [
    "requestAccountDelete",
    "createAppPassword",
    "revokeAppPassword",
  ])
    assert.deepEqual(refusal(method, granted("identity:*")), {
      status: 403,
      error: "Forbidden",
      message: "OAuth credentials are not supported for this endpoint",
    });

  assert.deepEqual(
    refusal("activateAccount", granted("account:status?action=manage")),
    {
      status: 403,
      error: "Forbidden",
      message:
        "Account reactivation is not available with OAuth credentials. Sign in to your account management page to reactivate.",
    },
  );

  // A missing permission names the scope the app must request.
  assert.deepEqual(refusal("updateHandle"), {
    status: 403,
    error: "ScopeMissingError",
    message: 'Missing required scope "identity:handle"',
  });
  assert.equal(refusal("signPlcOperation").error, "ScopeMissingError");
  assert.equal(refusal("confirmEmail").error, "ScopeMissingError");
  assert.deepEqual(refusal("deactivateAccount"), {
    status: 403,
    error: "ScopeMissingError",
    message: 'Missing required scope "account:status?action=manage"',
  });

  // Granted permissions and always-allowed methods pass.
  assert.equal(refusal("getSession"), null);
  assert.equal(refusal("updateHandle", granted("identity:handle")), null);
  assert.equal(refusal("signPlcOperation", granted("identity:*")), null);
  assert.equal(
    refusal("confirmEmail", granted("account:email?action=manage")),
    null,
  );
  assert.equal(
    refusal("deactivateAccount", granted("account:status?action=manage")),
    null,
  );
});

// Only signature, audience and expiry come from the provider here; the stored
// token rows are real, so revocation goes through the production store.
async function oauthFixture(t) {
  let payload;
  const oauth = {
    provider: {
      nextDpopNonce: () => "nonce",
      authenticateRequest: async () => payload,
    },
  };
  const f = await fixture(t, { oauth });
  oauth.stores = createOAuthStores(f.db, f.accounts, f.config);
  const token = async (jti, did = f.alice.did) => {
    await createApprovedOAuthToken(oauth.stores, jti, { did }, null);
    payload = {
      sub: f.alice.did,
      aud: f.hosts[0].did,
      jti,
      iat: Math.floor(Date.now() / 1000),
      scope: "atproto account:status?action=manage",
    };
  };
  const deactivate = () =>
    f.invoke("server.deactivateAccount", {
      authorization: "DPoP access-token",
      body: {},
    });
  return { ...f, stores: oauth.stores, token, deactivate };
}

test("an unrevoked OAuth token with the status permission can deactivate", async (t) => {
  const f = await oauthFixture(t);
  await f.token("live-token");
  assert.deepEqual(await f.deactivate(), {});
  assert.deepEqual(f.statusChanges, [
    { did: f.alice.did, status: "deactivated" },
  ]);
});

test("a revoked OAuth token cannot call Entryway account methods before it expires", async (t) => {
  const f = await oauthFixture(t);
  await f.token("revoked-token");
  await f.stores.deleteToken("revoked-token");
  await assert.rejects(f.deactivate(), {
    status: 401,
    error: "invalid_token",
  });
  assert.deepEqual(f.statusChanges, []);
});

test("a lowercase DPoP scheme authenticates the same OAuth token", async (t) => {
  const f = await oauthFixture(t);
  await f.token("lowercase-scheme-token");
  assert.deepEqual(
    await f.invoke("server.deactivateAccount", {
      authorization: "dpop access-token",
      body: {},
    }),
    {},
  );
  assert.deepEqual(f.statusChanges, [
    { did: f.alice.did, status: "deactivated" },
  ]);
});

test("a lowercase Bearer scheme authenticates the same session credential", async (t) => {
  const { alice, legacy, invoke } = await fixture(t);
  await legacy.setPassword(alice.did, "a password for the scheme case");
  const session = await legacy.createSession({
    identifier: alice.did,
    password: "a password for the scheme case",
  });
  const created = await invoke("server.createAppPassword", {
    authorization: `bearer ${session.accessJwt}`,
    body: { name: "lowercase-scheme" },
  });
  assert.equal(created.name, "lowercase-scheme");
});

test("a lowercase Basic scheme authenticates the same administrator credential", async (t) => {
  const { alice, bob, config, hosts, invoke, adminCalls } = await fixture(t);
  const basic = (password, scheme) =>
    `${scheme} ${Buffer.from(`admin:${password}`).toString("base64")}`;
  await invoke("admin.updateAccountPassword", {
    authorization: basic(config.adminPassword, "basic"),
    body: { did: alice.did, password: "lowercase scheme operator reset" },
  });
  assert.equal(adminCalls.length, 1);
  assert.equal(adminCalls[0].actor.kind, "admin");
  // The enrolled PDS credential is not an Entryway administrator.
  await assert.rejects(
    invoke("admin.updateAccountPassword", {
      authorization: basic(hosts[0].adminPassword, "BASIC"),
      body: { did: bob.did, password: "cross-pds takeover password" },
    }),
    { status: 401, error: "AuthRequired" },
  );
  await assert.rejects(
    invoke("admin.updateAccountPassword", {
      authorization: basic("not the admin password", "basic"),
      body: { did: alice.did, password: "wrong credential reset" },
    }),
  );
  assert.equal(adminCalls.length, 1);
});

const PASSWORD_FOR_TAKEDOWN = "a password for the takedown cases";
const takendownMigrationMethods = [
  "server.deactivateAccount",
  "identity.requestPlcOperationSignature",
  "identity.signPlcOperation",
];
const takendownRefusedMethods = [
  "server.createAppPassword",
  "server.activateAccount",
  "identity.submitPlcOperation",
  "identity.updateHandle",
];

test("a taken-down account's service token reaches only the three methods a migration away needs", async (t) => {
  const f = await fixture(t, {
    protocolOperations: {
      requestPlcOperationSignature: async () => ({}),
      signPlcOperation: async () => ({ operation: {} }),
      submitPlcOperation: async () => ({}),
    },
  });
  f.alice.takedownRef = "case-1";
  for (const method of takendownMigrationMethods)
    await f.invoke(method, {
      authorization: `Bearer ${await f.service(method)}`,
      body: {},
    });
  for (const method of takendownRefusedMethods)
    await assert.rejects(
      f.invoke(method, {
        authorization: `Bearer ${await f.service(method)}`,
        body: { name: "x", handle: "new.entryway.atmosbox.test" },
      }),
      { status: 401, error: "AccountTakedown" },
      method,
    );

  delete f.alice.takedownRef;
  for (const method of ["server.createAppPassword"])
    assert.equal(
      (
        await f.invoke(method, {
          authorization: `Bearer ${await f.service(method)}`,
          body: { name: "after-reversal" },
        })
      ).name,
      "after-reversal",
    );
});

// Every authenticated account route except the three a migration away needs.
const takendownAuthenticatedRoutes = [
  ["post", "server.requestEmailConfirmation"],
  ["post", "server.confirmEmail"],
  ["post", "server.requestEmailUpdate"],
  ["post", "server.updateEmail"],
  ["post", "server.activateAccount"],
  ["post", "server.createAppPassword"],
  ["post", "server.revokeAppPassword"],
  ["post", "server.requestAccountDelete"],
  ["post", "identity.submitPlcOperation"],
  ["post", "identity.updateHandle"],
  ["get", "server.getSession"],
  ["get", "server.checkAccountStatus"],
  ["get", "server.listAppPasswords"],
  ["get", "server.getAccountInviteCodes"],
  ["get", "temp.checkSignupQueue"],
];

test("a taken-down account's service token and takendown session reach no other authenticated route", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, PASSWORD_FOR_TAKEDOWN);
  f.alice.takedownRef = "case-1";
  const session = await f.legacy.createSession({
    identifier: f.alice.did,
    password: PASSWORD_FOR_TAKEDOWN,
    allowTakendown: true,
  });
  for (const [method, name] of takendownAuthenticatedRoutes) {
    const body = { name: "x", handle: "new.entryway.atmosbox.test" };
    await assert.rejects(
      f.invoke(name, {
        method,
        authorization: `Bearer ${await f.service(name)}`,
        body,
      }),
      { status: 401, error: "AccountTakedown" },
      `service token ${name}`,
    );
    await assert.rejects(
      f.invoke(name, {
        method,
        authorization: `Bearer ${session.accessJwt}`,
        body,
      }),
      { status: 401 },
      `takendown session ${name}`,
    );
  }
  assert.deepEqual(
    (await f.legacy.listAppPasswords(f.alice.did)).passwords,
    [],
  );
  assert.deepEqual(f.statusChanges, []);
});

test("a takendown session opens exactly the three migration methods and ends with the takedown", async (t) => {
  const f = await fixture(t, {
    protocolOperations: {
      requestPlcOperationSignature: async () => ({}),
      signPlcOperation: async () => ({ operation: {} }),
      submitPlcOperation: async () => ({}),
    },
  });
  await f.legacy.setPassword(f.alice.did, PASSWORD_FOR_TAKEDOWN);
  f.alice.takedownRef = "case-1";
  const session = await f.legacy.createSession({
    identifier: f.alice.did,
    password: PASSWORD_FOR_TAKEDOWN,
    allowTakendown: true,
  });
  const authorization = `Bearer ${session.accessJwt}`;
  for (const method of takendownMigrationMethods)
    await f.invoke(method, { authorization, body: {} });
  for (const method of takendownRefusedMethods)
    await assert.rejects(
      f.invoke(method, { authorization, body: { name: "x" } }),
      { status: 401 },
      method,
    );

  // Reversing the takedown ends the takendown session at once.
  delete f.alice.takedownRef;
  await assert.rejects(
    f.invoke("server.deactivateAccount", { authorization, body: {} }),
    { status: 401 },
  );
});

test("an OAuth token of a taken-down account is refused", async (t) => {
  const f = await oauthFixture(t);
  await f.token("live-until-takedown");
  f.alice.takedownRef = "case-1";
  await assert.rejects(f.deactivate(), { status: 401, error: "invalid_token" });
  assert.deepEqual(f.statusChanges, []);
});

// The only routes that take a delegated admin key, with the answer to a key when
// the request holds nothing else: an account that is not named is not on the
// key's PDS, and a list needs no parameter.
const keyRoutes = new Map([
  ["POST /xrpc/com.atproto.admin.updateSubjectStatus", 400],
  ["GET /xrpc/com.atproto.admin.getSubjectStatus", 400],
  ["GET /xrpc/com.atproto.admin.getAccountInfo", 400],
  ["GET /xrpc/com.atproto.admin.getAccountInfos", 400],
  ["GET /xrpc/com.atproto.admin.searchAccounts", 200],
  ["POST /xrpc/com.atproto.admin.updateAccountEmail", 403],
  ["POST /xrpc/com.atproto.admin.updateAccountPassword", 403],
  ["POST /xrpc/com.atproto.admin.sendEmail", 403],
  ["POST /xrpc/com.atproto.admin.deleteAccount", 400],
  ["POST /xrpc/com.atproto.admin.updateAccountHandle", 400],
  ["POST /xrpc/com.atproto.server.createInviteCode", 400],
  ["POST /xrpc/com.atproto.server.createInviteCodes", 400],
  ["GET /xrpc/com.atproto.admin.getInviteCodes", 200],
  ["POST /xrpc/com.atproto.admin.disableInviteCodes", 200],
  ["POST /xrpc/com.atproto.admin.disableAccountInvites", 400],
  ["POST /xrpc/com.atproto.admin.enableAccountInvites", 400],
  ["POST /xrpc/org.hypercerts.entryway.admin.revokeAccountSessions", 400],
  ["GET /xrpc/com.atproto.sync.getRepo", 400],
  ["GET /xrpc/com.atproto.sync.getBlob", 400],
  ["GET /xrpc/com.atproto.sync.getBlocks", 400],
  ["GET /xrpc/com.atproto.sync.getLatestCommit", 400],
  ["GET /xrpc/com.atproto.sync.getRecord", 400],
  ["GET /xrpc/com.atproto.sync.listBlobs", 400],
  ["GET /xrpc/com.atproto.sync.getCheckout", 400],
  ["GET /xrpc/com.atproto.sync.getHead", 400],
  ["GET /xrpc/com.atproto.space.getRepo", 400],
  ["GET /xrpc/com.atproto.space.getBlob", 400],
  ["GET /xrpc/com.atproto.space.getLatestCommit", 400],
  ["GET /xrpc/com.atproto.space.getRecord", 400],
  ["GET /xrpc/com.atproto.space.listBlobs", 400],
  ["GET /xrpc/com.atproto.space.listRecords", 400],
  ["GET /xrpc/com.atproto.space.listRepoOps", 400],
]);

test("a delegated admin key opens its own methods and no other mounted route", async (t) => {
  const world = await createProtocolWorld({
    adminUcanSigner: await UcanRootSigner.fromHex(
      randomBytes(32).toString("hex"),
    ),
  });
  t.after(() => world.close());
  const as = (secret) =>
    `Basic ${Buffer.from(`admin:${secret}`).toString("base64")}`;
  const createKey = (overrides) =>
    world.succeeds("org.hypercerts.entryway.admin.createAdminKey", {
      ...world.asAdmin(),
      body: {
        hostId: "pds1",
        label: "a tool",
        preset: "full",
        expiresAt: Date.now() + 60 * 60_000,
        ...overrides,
      },
    });
  const { secret } = await createKey();
  const delegate = await newDelegate();
  const holder = await openGrant(
    delegate,
    await createKey({ audienceDid: delegate.did }),
  );
  /** Signed for the empty request to the route, or for any other method. */
  const signedFor = ([, path]) => {
    const nsid = path.replace("/xrpc/", "");
    return holder.authorize({
      command: commandOf(
        isGatewayMethod(nsid) ? nsid : "com.atproto.admin.searchAccounts",
      ),
      input: {},
    });
  };
  const routes = world.app._router.stack.flatMap(({ route }) =>
    route
      ? [route.path]
          .flat()
          .flatMap((path) =>
            Object.keys(route.methods).map((method) => [
              method === "_all" ? "POST" : method.toUpperCase(),
              String(path).replace(/:\w+/g, "pds1"),
            ]),
          )
      : [],
  );
  const mounted = routes.map((route) => route.join(" "));
  for (const route of keyRoutes.keys())
    assert.ok(mounted.includes(route), route);

  /** What the route says to a caller, without what differs by request. */
  const visit = async ([method, path], authorization, address) => {
    const { status, text, headers } = await world.request(path, {
      method,
      headers: {
        ...(authorization ? { authorization } : {}),
        // Another address, so that these visits have limits of their own.
        ...(address ? { "x-forwarded-for": address } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      body: method === "POST" ? "{}" : undefined,
    });
    const isJson = /json/.test(headers["content-type"] ?? "");
    const { error, message } = isJson && text ? (JSON.parse(text) ?? {}) : {};
    return { status, error, message, location: headers.location };
  };
  const passwordRoutes = [];
  for (const [index, route] of routes.entries()) {
    const name = mounted[index];
    // Isolate each route's Basic probes to its own address so the 80+ route
    // walk does not trip the shared per-IP Basic auth failure lockout.
    const routeIp = `198.51.${Math.floor(index / 250)}.${(index % 250) + 1}`;
    const unknown = await visit(route, as(newAdminKey().key), routeIp);
    const known = await visit(route, as(secret), routeIp);
    const password = await visit(
      route,
      as(world.config.adminPassword),
      routeIp,
    );
    const signed = await visit(route, await signedFor(route), "192.0.2.1");
    if (keyRoutes.has(name)) {
      // The empty request is refused for what it lacks, and not for who asks.
      assert.equal(unknown.status, 401, name);
      assert.equal(known.status, keyRoutes.get(name), name);
      assert.equal(signed.status, keyRoutes.get(name), name);
      assert.ok(![401, 403].includes(password.status), name);
      continue;
    }
    assert.deepEqual(known, unknown, name);
    const notSigned = await visit(route, "Bearer Cnothing", "192.0.2.1");
    assert.deepEqual(signed, notSigned, name);
    if (unknown.status === 401 && password.status !== 401) {
      passwordRoutes.push(name);
      assert.equal(known.status, 401, name);
    }
  }
  // The walk saw the password at work on every kind of route that takes it.
  const takesPassword = mounted.filter(
    (name) =>
      / \/(_operations|_ready$|admin\/pds-registry)/.test(name) ||
      (/ \/xrpc\/org\.hypercerts\.entryway\.admin\./.test(name) &&
        !keyRoutes.has(name)),
  );
  assert.ok(takesPassword.length > 80, `${takesPassword.length} routes`);
  assert.deepEqual(
    [...keyRoutes.keys()].filter((name) => /hypercerts/.test(name)),
    ["POST /xrpc/org.hypercerts.entryway.admin.revokeAccountSessions"],
  );
  assert.deepEqual(passwordRoutes.sort(), takesPassword.sort());
});

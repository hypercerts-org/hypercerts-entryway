import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import {
  MIGRATION_SCOPE,
  O_PLUS_SCOPE,
} from "./helpers/departure-facts-steps.mjs";
import {
  GrantNotHarvestedError,
  authorizeGrant,
  createGrantStores,
  grantFromStoredSession,
  loopbackClientFor,
} from "./departure-facts-oauth.mjs";

const privateJwk = () =>
  generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({
    format: "jwk",
  });

test("the driver's OAuth client declares exactly the scope it asks for, as a public DPoP loopback client", () => {
  for (const scope of [MIGRATION_SCOPE, O_PLUS_SCOPE]) {
    const { clientId, clientMetadata, redirectUri } = loopbackClientFor(scope);
    assert.equal(clientMetadata.scope, scope);
    assert.equal(clientMetadata.client_id, clientId);
    assert.match(clientId, /^http:\/\/localhost\?/);
    assert.equal(clientMetadata.token_endpoint_auth_method, "none");
    assert.equal(clientMetadata.dpop_bound_access_tokens, true);
    assert.ok(clientMetadata.redirect_uris.includes(redirectUri));
    assert.equal(redirectUri, "http://127.0.0.1/");
  }
  assert.notEqual(
    loopbackClientFor(MIGRATION_SCOPE).clientId,
    loopbackClientFor(O_PLUS_SCOPE).clientId,
  );
});

test("an undeclared scope cannot be requested: the declared scope is the whole request", () => {
  const { clientMetadata } = loopbackClientFor(MIGRATION_SCOPE);
  assert.equal(clientMetadata.scope.includes("repo:*"), false);
});

test("a stored session becomes a grant of exactly five fields", () => {
  const dpopJwk = privateJwk();
  const grant = grantFromStoredSession(
    {
      dpopJwk,
      authMethod: "none",
      tokenSet: {
        iss: "https://entryway.atmosbox.test",
        sub: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        aud: "https://cluster1.atmosbox.test",
        scope: "atproto identity:*",
        refresh_token: "refresh-value",
        access_token: "access-value",
        token_type: "DPoP",
      },
    },
    { clientId: "http://localhost?scope=x" },
  );
  assert.deepEqual(Object.keys(grant).sort(), [
    "clientId",
    "dpopJwk",
    "issuer",
    "refreshToken",
    "scope",
  ]);
  assert.equal(grant.issuer, "https://entryway.atmosbox.test");
  assert.equal(grant.refreshToken, "refresh-value");
  assert.equal(JSON.stringify(grant).includes("access-value"), false);
});

test("a session without a refresh token or without a private key is not a grant, and the error names nothing", () => {
  const good = {
    dpopJwk: privateJwk(),
    tokenSet: {
      iss: "https://e.test",
      scope: "atproto",
      refresh_token: "secret-refresh",
    },
  };
  for (const broken of [
    { ...good, tokenSet: { ...good.tokenSet, refresh_token: undefined } },
    { ...good, dpopJwk: { ...good.dpopJwk, d: undefined } },
    { ...good, tokenSet: undefined },
    undefined,
  ])
    assert.throws(
      () => grantFromStoredSession(broken, { clientId: "http://localhost" }),
      (error) =>
        error instanceof GrantNotHarvestedError &&
        !error.message.includes("secret-refresh"),
    );
});

test("the in-memory stores hold what the OAuth client writes and nothing leaves the process", async () => {
  const { stateStore, sessionStore } = createGrantStores();
  await stateStore.set("s1", { value: 1 });
  assert.deepEqual(await stateStore.get("s1"), { value: 1 });
  await stateStore.del("s1");
  assert.equal(await stateStore.get("s1"), undefined);
  await sessionStore.set("did:plc:x", { tokenSet: { refresh_token: "r" } });
  assert.deepEqual(await sessionStore.get("did:plc:x"), {
    tokenSet: { refresh_token: "r" },
  });
  assert.deepEqual(sessionStore.subjects(), ["did:plc:x"]);
});

// --- CR-11: the callback timer ----------------------------------------------

const ISSUER = "https://entryway.atmosbox.test";

// An authorization server that is just enough for the OAuth client to build the
// authorization URL (metadata, then PAR). `failMetadata` makes it refuse.
function fakeAuthorizationServer({ failMetadata = false } = {}) {
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  return async (input, init) => {
    const { pathname } = new URL(new Request(input, init).url);
    if (failMetadata) throw new Error("connection refused");
    if (pathname === "/.well-known/oauth-protected-resource")
      return json({ resource: ISSUER, authorization_servers: [ISSUER] });
    if (pathname === "/.well-known/oauth-authorization-server")
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        pushed_authorization_request_endpoint: `${ISSUER}/oauth/par`,
        require_pushed_authorization_requests: true,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        dpop_signing_alg_values_supported: ["ES256"],
        scopes_supported: ["atproto"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
      });
    if (pathname === "/oauth/par")
      return json({ request_uri: "urn:test:1", expires_in: 60 }, 201);
    return json({}, 404);
  };
}

const idlePage = { route: async () => {}, goto: async () => {} };

test(
  "CR-11: a sign-in step that outlasts the callback timeout ends as one GrantNotHarvestedError and no unhandled rejection",
  { timeout: 10_000 },
  async () => {
    const unhandled = [];
    const observe = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", observe);
    try {
      await assert.rejects(
        authorizeGrant({
          page: idlePage,
          identity: {},
          scope: "atproto",
          issuer: ISSUER,
          plcUrl: "https://plc.example.test",
          fetchImpl: fakeAuthorizationServer(),
          readSignInCode: () =>
            new Promise((resolve) => setTimeout(resolve, 250)),
          callbackTimeoutMs: 40,
        }),
        GrantNotHarvestedError,
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", observe);
    }
  },
);

test(
  "CR-11: an authorization that fails leaves no armed callback timer and no later rejection",
  { timeout: 10_000 },
  async () => {
    const delays = [4321, 60_000];
    const live = new Set();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, delay, ...rest) => {
      const timer = realSet(callback, delay, ...rest);
      if (delays.includes(delay)) live.add(timer);
      return timer;
    };
    globalThis.clearTimeout = (timer) => {
      live.delete(timer);
      return realClear(timer);
    };
    const unhandled = [];
    const observe = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", observe);
    try {
      await assert.rejects(
        authorizeGrant({
          page: idlePage,
          identity: {},
          scope: "atproto",
          issuer: ISSUER,
          plcUrl: "https://plc.example.test",
          fetchImpl: fakeAuthorizationServer({ failMetadata: true }),
          readSignInCode: async () => {},
          callbackTimeoutMs: 4321,
        }),
      );
      assert.equal(live.size, 0, "a callback timer is still armed");
      assert.deepEqual(unhandled, []);
    } finally {
      for (const timer of live) realClear(timer);
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
      process.off("unhandledRejection", observe);
    }
  },
);

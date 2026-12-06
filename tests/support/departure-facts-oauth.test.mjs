import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import {
  MIGRATION_SCOPE,
  O_PLUS_SCOPE,
} from "./helpers/departure-facts-steps.mjs";
import {
  GrantNotHarvestedError,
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

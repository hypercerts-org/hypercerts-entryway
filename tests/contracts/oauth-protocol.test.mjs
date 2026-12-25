import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, mock, test } from "node:test";
import { eq } from "drizzle-orm";
import { ScopePermissionsTransition } from "@atproto/oauth-scopes";
import { decodeJwt } from "jose";
import { applicationIssuer as issuer } from "../support/application-fixture.mjs";
import {
  createBrowser,
  createOAuthClient,
  newKey,
  publicKey,
} from "../support/oauth-client.mjs";
import { DomainError } from "../../dist/src/accounts/errors.js";
import { createProtocolWorld } from "../support/protocol-world.mjs";

// What Entryway adds to the OAuth library: how it wires it, stores its data
// and serves its own endpoints. Everything goes through `/oauth/*`, the real
// pages and the XRPC methods Entryway serves itself.

const clientHost = "https://client.entryway.example.com";
const confidentialId = `${clientHost}/client-metadata-untrusted.json`;
const confidentialRedirect = `${clientHost}/callback`;
const publicId = "http://localhost";
const publicRedirect = "http://127.0.0.1/";
const getSession = "com.atproto.server.getSession";

let world;
let browser;
let account;
let keys;
before(async () => {
  keys = { a: await newKey("a"), b: await newKey("b") };
  const metadata = {
    client_id: confidentialId,
    client_name: "Contract client",
    client_uri: clientHost,
    redirect_uris: [confidentialRedirect],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: "atproto",
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    dpop_bound_access_tokens: true,
    application_type: "web",
    jwks: { keys: [publicKey(keys.a), publicKey(keys.b)] },
  };
  // Entryway reads this one host through `fetch`; nothing else may be asked.
  mock.method(globalThis, "fetch", async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== confidentialId) throw new Error(`unexpected request to ${url}`);
    return Response.json(metadata);
  });
  world = await createProtocolWorld({
    configuration: { clientUrl: clientHost },
  });
  account = await world.signUp("oauth-user");
  browser = createBrowser(world);
  await browser.signIn(account.email);
});
after(async () => {
  mock.restoreAll();
  await world?.close();
});

const publicClient = (overrides = {}) =>
  createOAuthClient(world, {
    clientId: publicId,
    redirectUri: publicRedirect,
    ...overrides,
  });
const confidentialClient = () =>
  createOAuthClient(world, {
    clientId: confidentialId,
    redirectUri: confidentialRedirect,
    assertionKey: keys.a,
  });
const oauthError = (response) => response.body?.error;
const tokenUrl = `${issuer}/oauth/token`;

/** A client and the tokens of a session it has refreshed once. */
async function refreshedSession(client) {
  const first = await client.signedIn(browser);
  const refreshed = await client.refresh(first.refresh_token);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  return refreshed.body;
}

test("the server metadata has every field the AT Protocol requires", async () => {
  const response = await world.request(
    "/.well-known/oauth-authorization-server",
  );
  assert.equal(response.status, 200);
  assert.match(response.headers["content-type"], /^application\/json/);
  assert.equal(response.headers["access-control-allow-origin"], "*");
  const metadata = JSON.parse(response.text);
  assert.equal(metadata.issuer, issuer);
  assert.equal(metadata.authorization_endpoint, `${issuer}/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${issuer}/oauth/token`);
  assert.equal(
    metadata.pushed_authorization_request_endpoint,
    `${issuer}/oauth/par`,
  );
  const includes = (field, ...values) => {
    for (const value of values)
      assert.ok(metadata[field]?.includes(value), `${field} lacks ${value}`);
  };
  includes("response_types_supported", "code");
  includes("grant_types_supported", "authorization_code", "refresh_token");
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  includes("token_endpoint_auth_methods_supported", "none", "private_key_jwt");
  includes("token_endpoint_auth_signing_alg_values_supported", "ES256");
  assert.ok(
    !metadata.token_endpoint_auth_signing_alg_values_supported.includes("none"),
  );
  includes("scopes_supported", "atproto");
  includes("dpop_signing_alg_values_supported", "ES256");
  for (const flag of [
    "authorization_response_iss_parameter_supported",
    "require_pushed_authorization_requests",
    "client_id_metadata_document_supported",
  ])
    assert.equal(metadata[flag], true, flag);
  assert.notEqual(metadata.require_request_uri_registration, false);
});

test("a DPoP proof works once, for its own request, at the token endpoint", async () => {
  const client = await publicClient();
  const grant = await client.authorize(browser);

  const noNonce = await client.exchange(grant, { nonce: null });
  assert.equal(oauthError(noNonce), "use_dpop_nonce");
  assert.ok(noNonce.headers["dpop-nonce"]);
  for (const claims of [
    { htm: "GET" },
    { htu: `${issuer}/oauth/par` },
    { htu: `${world.hosts[0].url}oauth/token` },
  ]) {
    const dpop = await client.dpop(tokenUrl, "POST", {
      nonce: client.nonce(),
      claims,
    });
    assert.equal(
      oauthError(await client.exchange(grant, { dpop })),
      "invalid_dpop_proof",
      JSON.stringify(claims),
    );
  }

  // The refusals did not use up the code.
  const proof = await client.dpop(tokenUrl, "POST", { nonce: client.nonce() });
  const tokens = await client.exchange(grant, { dpop: proof });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  assert.equal(
    oauthError(
      await client.refresh(tokens.body.refresh_token, { dpop: proof }),
    ),
    "invalid_dpop_proof",
  );
  assert.equal((await client.refresh(tokens.body.refresh_token)).status, 200);
});

test("a DPoP proof works once, for its own request, at Entryway's own methods", async () => {
  const client = await publicClient();
  const { access_token: token, sub } = await client.signedIn(browser);
  const url = `${issuer}/xrpc/${getSession}`;
  const proof = await client.dpop(url, "GET", { token });
  const session = await client.resource(getSession, token, { dpop: proof });
  assert.equal(
    session.status,
    200,
    JSON.stringify([session.body, session.headers]),
  );
  assert.equal(session.body.did, sub);

  // The proof is recorded in the shared database, not in one process.
  const { jti } = decodeJwt(proof);
  assert.ok(
    (await world.db.list("oauth:replay")).some(({ key }) => key.endsWith(jti)),
    "the proof is not recorded",
  );

  // What the stock PDS answers for each refusal: the OAuth error's name.
  const refusals = [
    ["the same proof again", { dpop: proof }, "invalid_dpop_proof"],
    ["another method", { claims: { htm: "POST" } }, "invalid_dpop_proof"],
    [
      "the PDS's address",
      { claims: { htu: `${world.hosts[0].url}xrpc/${getSession}` } },
      "invalid_dpop_proof",
    ],
    [
      "another access token",
      { claims: { ath: "wrong" } },
      "invalid_dpop_proof",
    ],
    ["no token hash", { claims: { ath: undefined } }, "invalid_dpop_proof"],
    ["another key", { key: await newKey() }, "invalid_token"],
    ["no proof", { dpop: null }, "invalid_dpop_proof"],
    ["a wrong nonce", { nonce: "wrong" }, "use_dpop_nonce"],
  ];
  for (const [what, options, name] of refusals) {
    const refused = await client.resource(getSession, token, options);
    assert.equal(refused.status, 401, what);
    assert.equal(refused.body?.error, name, what);
    assert.equal(refused.body?.did, undefined, `${what} returned account data`);
    assert.match(refused.headers["www-authenticate"] ?? "", /^DPoP/, what);
  }
  // An authorization header the OAuth library cannot parse is a bad request.
  const unparsable = await world.request(`/xrpc/${getSession}`, {
    headers: { authorization: "DPoP two tokens" },
  });
  assert.equal(unparsable.status, 400);
  assert.equal(JSON.parse(unparsable.text).error, "invalid_request");
  // A DPoP-bound token is no bearer token.
  const bearer = await client.resource(getSession, token, {
    scheme: "Bearer",
    dpop: null,
  });
  assert.equal(bearer.status, 401);
  assert.equal(bearer.body?.did, undefined);
  assert.equal((await client.resource(getSession, token)).status, 200);
});

test("a revoked or malformed token is refused as the stock PDS refuses it", async () => {
  const client = await publicClient();
  const { access_token: token } = await client.signedIn(browser);

  // Tokens are stateless, so a revoked one still verifies; the stored token
  // is what Entryway checks.
  await world.db.delete("oauth:tokens", decodeJwt(token).jti);
  const revoked = await client.resource(getSession, token);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.body?.error, "invalid_token");
  assert.match(
    revoked.headers["www-authenticate"] ?? "",
    /^DPoP .*error="invalid_token"/,
  );

  const { access_token: live } = await client.signedIn(browser);
  const forged = `${live.slice(0, -4)}${live.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
  for (const [what, bad] of [
    ["a malformed token", "not-a-token"],
    ["a bad signature", forged],
  ]) {
    const refused = await client.resource(getSession, bad);
    assert.equal(refused.status, 401, what);
    assert.equal(refused.body?.error, "invalid_token", what);
    assert.match(refused.headers["www-authenticate"] ?? "", /^DPoP/, what);
  }
});

test("a storage failure while authenticating a DPoP token keeps its own status", async () => {
  const client = await publicClient();
  const { access_token: token } = await client.signedIn(browser);
  const busy = new DomainError(
    "AuthorityBusy",
    503,
    "The account authority is busy; retry shortly",
  );
  // The replay check runs inside the OAuth library, which reports every
  // failure it meets as an invalid token; the stored token is read afterwards.
  const failures = [
    ["get", "oauth:replay", new Error("storage unavailable"), 500],
    ["set", "oauth:replay", new Error("storage unavailable"), 500],
    ["get", "oauth:replay", busy, 503],
    ["get", "oauth:tokens", new Error("storage unavailable"), 500],
  ];
  for (const [method, namespace, failure, status] of failures) {
    const what = `${method} ${namespace} ${failure.message}`;
    const original = world.db[method].bind(world.db);
    const failing = mock.method(world.db, method, async (...args) => {
      if (args[0] === namespace) throw failure;
      return original(...args);
    });
    try {
      const answer = await client.resource(getSession, token);
      assert.equal(answer.status, status, what);
      assert.notEqual(answer.body?.error, "invalid_token", what);
      assert.equal(answer.headers["www-authenticate"], undefined, what);
      if (status === 503) {
        assert.equal(answer.body?.error, "AuthorityBusy", what);
        assert.equal(answer.headers["retry-after"], "1", what);
      }
    } finally {
      failing.mock.restore();
    }
  }
  // Storage failures in accounts.get and accounts.resourceFor after
  // oauth:tokens succeeds also keep their own 5xx status.
  const postTokenFailures = [
    ["accounts", new Error("accounts unavailable"), 500],
    ["accounts", busy, 503],
    ["pds_hosts", new Error("registry unavailable"), 500],
    ["pds_hosts", busy, 503],
  ];
  for (const [table, failure, status] of postTokenFailures) {
    const what = `read ${table} after oauth:tokens ${failure.message}`;
    let sawTokenRead = false;
    const originalGet = world.db.get.bind(world.db);
    const originalRead = world.db.read.bind(world.db);
    const spyGet = mock.method(world.db, "get", async (...args) => {
      const value = await originalGet(...args);
      if (args[0] === "oauth:tokens") sawTokenRead = true;
      return value;
    });
    const failingRead = mock.method(world.db, "read", async (...args) => {
      if (sawTokenRead && args[0] === table) throw failure;
      return originalRead(...args);
    });
    try {
      const answer = await client.resource(getSession, token);
      assert.equal(sawTokenRead, true, what);
      assert.equal(answer.status, status, what);
      assert.notEqual(answer.body?.error, "invalid_token", what);
      assert.equal(answer.headers["www-authenticate"], undefined, what);
      if (status === 503) {
        assert.equal(answer.body?.error, "AuthorityBusy", what);
        assert.equal(answer.headers["retry-after"], "1", what);
      }
    } finally {
      failingRead.mock.restore();
      spyGet.mock.restore();
    }
  }
  // A failure before the library runs (reading the hosts the token may name)
  // is not the library's to wrap.
  const associatedPds = mock.method(world.db, "transact", async () => {
    throw new Error("registry unavailable");
  });
  try {
    const answer = await client.resource(getSession, token);
    assert.equal(answer.status, 500);
    assert.equal(answer.headers["www-authenticate"], undefined);
  } finally {
    associatedPds.mock.restore();
  }
  assert.equal((await client.resource(getSession, token)).status, 200);
});

test("a valid DPoP token for an account with no current PDS returns 403 AccountUnavailable", async () => {
  const orphan = await world.signUp("no-pds");
  const orphanBrowser = createBrowser(world);
  await orphanBrowser.signIn(orphan.email);
  const client = await publicClient();
  const { access_token: token } = await client.signedIn(orphanBrowser);

  await world.db.update(
    "accounts",
    { pds_id: "missing-pds" },
    eq(world.db.tables.accounts.did, orphan.did),
  );
  const answer = await client.resource(getSession, token);
  assert.equal(answer.status, 403);
  assert.equal(answer.body?.error, "AccountUnavailable");
  assert.equal(answer.headers["www-authenticate"], undefined);
});

test("a proof's jti the database cannot store as a key still works once", async () => {
  const client = await publicClient();
  const { access_token: token } = await client.signedIn(browser);
  const url = `${issuer}/xrpc/${getSession}`;
  // The jti is the caller's own text. PostgreSQL refuses a NUL in a key and an
  // index entry of a few kilobytes that does not compress; the header limit
  // still lets the proof carry about 8 kB.
  const jtis = [
    ["a NUL", `nul-\u0000-${randomBytes(8).toString("hex")}`],
    ["8 kB of random text", randomBytes(6000).toString("base64url")],
  ];
  for (const [what, jti] of jtis) {
    const proof = await client.dpop(url, "GET", { token, claims: { jti } });
    const first = await client.resource(getSession, token, { dpop: proof });
    assert.equal(first.status, 200, `${what}: ${JSON.stringify(first.body)}`);
    const again = await client.resource(getSession, token, { dpop: proof });
    assert.equal(again.status, 401, what);
    assert.equal(again.body?.error, "invalid_dpop_proof", what);
  }
});

test("a wrong PKCE value is refused for a public client", async () => {
  const client = await publicClient();
  const grant = await client.authorize(browser);
  const guess = randomBytes(32).toString("base64url");
  assert.equal(guess.length, 43);
  const wrong = await client.exchange(grant, { codeVerifier: guess });
  assert.equal(wrong.status, 400);
  assert.equal(oauthError(wrong), "invalid_grant");
  // A guess ends the code: the right verifier no longer redeems it.
  const right = await client.exchange(grant);
  assert.equal(right.status, 400);
  assert.equal(oauthError(right), "invalid_grant");

  const fresh = await client.authorize(browser);
  const without = await client.exchange(fresh, { codeVerifier: undefined });
  assert.equal(without.status, 400);
  // The same code with its verifier is also spent.
  assert.equal(oauthError(await client.exchange(fresh)), "invalid_grant");

  // The right verifier redeems a code that was not attacked.
  assert.equal(
    (await client.exchange(await client.authorize(browser))).status,
    200,
  );
});

test("a reused code ends the session it opened", async () => {
  const client = await publicClient();
  const grant = await client.authorize(browser);
  const first = await client.exchange(grant);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.sub, account.did);
  assert.equal(first.body.token_type, "DPoP");
  assert.equal(
    (await client.resource(getSession, first.body.access_token)).status,
    200,
  );

  const again = await client.exchange(grant);
  assert.equal(again.status, 400);
  assert.equal(oauthError(again), "invalid_grant");
  assert.equal(
    oauthError(await client.refresh(first.body.refresh_token)),
    "invalid_grant",
  );
  assert.equal(
    (await client.resource(getSession, first.body.access_token)).status,
    401,
  );
});

test("a reused refresh token ends the session", async () => {
  const client = await publicClient();
  const first = await client.signedIn(browser);
  const next = await client.refresh(first.refresh_token);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.notEqual(next.body.refresh_token, first.refresh_token);

  assert.equal(
    (await client.resource(getSession, next.body.access_token)).status,
    200,
  );

  const replay = await client.refresh(first.refresh_token);
  assert.equal(replay.status, 400);
  assert.equal(oauthError(replay), "invalid_grant");
  assert.equal(
    oauthError(await client.refresh(next.body.refresh_token)),
    "invalid_grant",
  );
  assert.equal(
    (await client.resource(getSession, next.body.access_token)).status,
    401,
  );
});

test("a session belongs to one client and its keys", async () => {
  const otherKey = await newKey();
  // Each row opens a new session and refreshes it once, so the check runs on
  // data that Entryway's own rotation wrote.
  const rows = [
    {
      what: "a public client with another DPoP key",
      open: publicClient,
      refresh: { key: otherKey },
      error: "invalid_grant",
    },
    {
      what: "a public client with another client ID",
      open: publicClient,
      refresh: {
        clientId: `${publicId}?redirect_uri=${encodeURIComponent("http://127.0.0.1/other")}`,
      },
      error: "invalid_grant",
    },
    {
      what: "an assertion signed by a key the client does not publish",
      open: confidentialClient,
      refresh: async () => ({ assertionKey: await newKey("a") }),
      error: "invalid_client",
      // Only the assertion was wrong, so the session is still there.
      stillOpen: true,
    },
    {
      what: "an assertion signed by the client's other registered key",
      open: confidentialClient,
      refresh: { assertionKey: keys.b },
      error: "invalid_grant",
    },
  ];
  for (const { what, open, refresh, error, stillOpen } of rows) {
    const client = await open();
    const session = await refreshedSession(client);
    const options = typeof refresh === "function" ? await refresh() : refresh;
    const refused = await client.refresh(session.refresh_token, options);
    assert.equal(refused.status, 400, what);
    assert.equal(oauthError(refused), error, what);
    if (stillOpen)
      assert.equal(
        (await client.refresh(session.refresh_token)).status,
        200,
        what,
      );
  }

  const bound = await publicClient();
  assert.equal(
    oauthError(
      await bound.exchange(await bound.authorize(browser), { key: otherKey }),
    ),
    "invalid_grant",
    "a code exchanged with another DPoP key",
  );

  // An assertion is good for one request.
  const client = await confidentialClient();
  const session = await refreshedSession(client);
  const used = await client.assertion(keys.a);
  const accepted = await client.refresh(session.refresh_token, {
    assertion: used,
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const replayed = await client.refresh(accepted.body.refresh_token, {
    assertion: used,
  });
  assert.equal(oauthError(replayed), "invalid_grant", "a used assertion");
  assert.equal((await client.refresh(accepted.body.refresh_token)).status, 200);
});

test("unregistered redirect addresses are refused before anything is stored", async () => {
  const stored = async () => (await world.db.list("oauth:requests")).length;
  const publicOne = await publicClient();
  const confidential = await confidentialClient();
  const before = await stored();
  const refusals = [
    [
      "another host",
      publicOne,
      { redirect_uri: "https://attacker.example/callback" },
    ],
    ["another path", publicOne, { redirect_uri: "http://127.0.0.1/other" }],
    [
      "a longer path",
      confidential,
      { redirect_uri: `${confidentialRedirect}/extra` },
    ],
    [
      "no challenge",
      publicOne,
      { code_challenge: undefined, code_challenge_method: undefined },
    ],
    ["method plain", publicOne, { code_challenge_method: "plain" }],
  ];
  for (const [what, client, overrides] of refusals) {
    const refused = await client.push(overrides);
    assert.equal(refused.status, 400, what);
    assert.equal(oauthError(refused), "invalid_request", what);
  }
  assert.equal(await stored(), before, "a refused request was stored");

  // The same requests with a registered address are accepted and stored.
  assert.equal((await publicOne.push()).status, 201);
  assert.equal((await confidential.push()).status, 201);
  assert.equal(await stored(), before + 2);

  // A code is redeemed at the address it was issued for only.
  const grant = await publicOne.authorize(browser);
  const other = await publicOne.exchange(grant, {
    redirectUri: "http://[::1]/",
  });
  assert.equal(other.status, 400);
  assert.equal(oauthError(other), "invalid_grant");
});

test("a permission set becomes exact permissions in the token", async () => {
  const now = new Date();
  const stored = (id, lexicon) =>
    world.db.set("oauth:lexicons", id, {
      createdAt: now,
      updatedAt: now,
      lastSucceededAt: lexicon ? now : null,
      uri: null,
      lexicon,
    });
  await stored("org.example.notes.basic", {
    lexicon: 1,
    id: "org.example.notes.basic",
    defs: {
      main: {
        type: "permission-set",
        permissions: [
          {
            type: "permission",
            resource: "repo",
            collection: ["org.example.notes.note"],
          },
          {
            type: "permission",
            resource: "repo",
            collection: ["app.bsky.feed.post"],
          },
          { type: "permission", resource: "identity", attr: "*" },
        ],
      },
    },
  });
  const asking = (name) => {
    const scope = `atproto include:${name}`;
    return publicClient({
      clientId: `${publicId}?scope=${encodeURIComponent(scope)}`,
      scope,
    });
  };

  const client = await asking("org.example.notes.basic");
  const first = await client.signedIn(browser);
  const refreshed = await client.refresh(first.refresh_token);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  for (const tokens of [first, refreshed.body]) {
    assert.ok(!tokens.scope.includes("include:"), tokens.scope);
    // The PDS reads the scope claim of the access token.
    assert.equal(decodeJwt(tokens.access_token).scope, tokens.scope);
    const granted = new ScopePermissionsTransition(tokens.scope);
    const allows = (collection) =>
      granted.allowsRepo({ collection, action: "create" });
    assert.equal(allows("org.example.notes.note"), true);
    // Another authority's collection is not granted by the set.
    assert.equal(allows("app.bsky.feed.post"), false);
    assert.equal(granted.allowsIdentity({ attr: "*" }), false);
  }

  await stored("org.example.notes.missing", null);
  const before = (await world.db.list("oauth:requests")).length;
  const missing = await (await asking("org.example.notes.missing")).push();
  assert.equal(missing.status, 400);
  assert.equal(oauthError(missing), "invalid_scope");
  assert.equal((await world.db.list("oauth:requests")).length, before);
});

test("PAR without a DPoP nonce returns 400 use_dpop_nonce with a fresh DPoP-Nonce header", async () => {
  const client = await publicClient();
  const challenged = await client.push({}, { retryNonce: false });
  assert.equal(challenged.status, 400);
  assert.equal(oauthError(challenged), "use_dpop_nonce");
  assert.ok(challenged.headers["dpop-nonce"], "missing DPoP-Nonce header");
  assert.equal(challenged.headers["cache-control"], "no-store");
  assert.match(
    challenged.headers["access-control-expose-headers"] ?? "",
    /\bDPoP-Nonce\b/,
  );

  const accepted = await client.push({}, { retryNonce: false });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
  assert.ok(accepted.body.request_uri);
});

test("universal space read_self scope requires consent acknowledgment and survives refresh", async () => {
  const scope = "atproto space:*?authority=*&action=read_self";
  const clientId = `${publicId}?scope=${encodeURIComponent(scope)}`;
  const client = await publicClient({ clientId, scope });

  const pushed = await client.push();
  assert.equal(pushed.status, 201, JSON.stringify(pushed.body));

  const consent = await browser.consentPage(clientId, pushed.body.request_uri);
  assert.ok(consent.page.text.includes("All spaces on the network"));
  assert.ok(consent.page.text.includes('name="acknowledge"'));
  assert.ok(consent.page.text.includes('value="acknowledged"'));

  const refused = await consent.submit({ decision: "approve" });
  assert.equal(refused.status, 400);
  assert.ok(
    refused.text.includes(
      "Confirm that you trust this app before you authorize it.",
    ),
  );

  const approved = await consent.submit({
    decision: "approve",
    acknowledge: "acknowledged",
  });
  assert.equal(approved.status, 303);
  const callback = new URL(approved.headers.location);
  assert.equal(callback.searchParams.get("iss"), issuer);
  assert.equal(callback.searchParams.get("state"), pushed.state);

  const first = await client.exchange({
    code: callback.searchParams.get("code"),
    verifier: pushed.verifier,
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const refreshed = await client.refresh(first.body.refresh_token);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));

  const anySpace = {
    space: "did:plc:example00000000000000001",
    authority: "did:plc:other0000000000000000001",
  };
  for (const tokens of [first.body, refreshed.body]) {
    assert.ok(
      tokens.scope.split(" ").includes("space:*?authority=*&action=read_self"),
      tokens.scope,
    );
    assert.equal(decodeJwt(tokens.access_token).scope, tokens.scope);
    const granted = new ScopePermissionsTransition(tokens.scope);
    assert.equal(granted.allowsSpace(anySpace, { action: "read_self" }), true);
    assert.equal(granted.allowsSpace(anySpace, { action: "read" }), false);
    assert.equal(
      granted.allowsSpace(anySpace, {
        action: "create",
        collection: "app.bsky.feed.post",
      }),
      false,
    );
    assert.equal(
      granted.allowsSpace(anySpace, {
        action: "update",
        collection: "app.bsky.feed.post",
      }),
      false,
    );
    assert.equal(
      granted.allowsSpace(anySpace, {
        action: "delete",
        collection: "app.bsky.feed.post",
      }),
      false,
    );
  }
});

test("space authority=self rewrites to the account DID in issued and refreshed tokens", async () => {
  const scope = "atproto space:*?authority=self&action=read";
  const clientId = `${publicId}?scope=${encodeURIComponent(scope)}`;
  const client = await publicClient({ clientId, scope });

  const pushed = await client.push();
  assert.equal(pushed.status, 201, JSON.stringify(pushed.body));

  const consent = await browser.consentPage(clientId, pushed.body.request_uri);
  assert.ok(!consent.page.text.includes('name="acknowledge"'));

  const approved = await consent.submit({ decision: "approve" });
  assert.equal(approved.status, 303);
  const callback = new URL(approved.headers.location);
  const first = await client.exchange({
    code: callback.searchParams.get("code"),
    verifier: pushed.verifier,
  });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const refreshed = await client.refresh(first.body.refresh_token);
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));

  for (const tokens of [first.body, refreshed.body]) {
    assert.ok(!tokens.scope.includes("authority=self"), tokens.scope);
    assert.ok(tokens.scope.includes(`authority=${account.did}`), tokens.scope);
    assert.equal(decodeJwt(tokens.access_token).scope, tokens.scope);
  }
});

test("a non-space atproto client requires no acknowledgment checkbox on consent", async () => {
  const client = await publicClient({ scope: "atproto" });
  const pushed = await client.push({ prompt: "consent" });
  assert.equal(pushed.status, 201, JSON.stringify(pushed.body));

  const consent = await browser.consentPage(publicId, pushed.body.request_uri);
  assert.ok(!consent.page.text.includes('name="acknowledge"'));

  const approved = await consent.submit({ decision: "approve" });
  assert.equal(approved.status, 303);
  const callback = new URL(approved.headers.location);
  const tokens = await client.exchange({
    code: callback.searchParams.get("code"),
    verifier: pushed.verifier,
  });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  assert.equal(tokens.body.scope, "atproto");
});

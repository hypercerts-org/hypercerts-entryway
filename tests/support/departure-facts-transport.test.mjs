import assert from "node:assert/strict";
import {
  createPublicKey,
  generateKeyPairSync,
  verify as verifySignature,
  createHash,
} from "node:crypto";
import test from "node:test";
import {
  ActivationRefusedError,
  CredentialNotIssuedError,
  OriginNotVerifiedError,
  ResponseTooLargeError,
  createDpopSigner,
  createGrantHolder,
  createTransport,
  originsFromAccess,
} from "./departure-facts-transport.mjs";
import {
  ACCESS,
  ORIGINS,
  SECRET,
  createFakeClock,
  fakeJwt,
  newGrant,
  respond,
} from "./departure-facts-fakes.mjs";

const decode = (part) =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

function recorder(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body,
      redirect: init.redirect,
      signal: init.signal,
    };
    calls.push(call);
    return handler(call, calls.length);
  };
  return { calls, fetchImpl };
}

const newTransport = (handler, options = {}) => {
  const { calls, fetchImpl } = recorder(handler);
  const clock = createFakeClock();
  return {
    calls,
    clock,
    transport: createTransport({
      fetchImpl,
      access: ACCESS,
      clock,
      phase: "restored",
      ...options,
    }),
  };
};

test("origins come from the access projection; the accounts' PDS is the first destination", () => {
  const origins = originsFromAccess(ACCESS);
  assert.deepEqual(origins, {
    entryway: ORIGINS.entryway,
    "managed-pds": ORIGINS.pds1,
    "retained-pds": ORIGINS.pds1,
    "destination-pds": ORIGINS.pds3,
    plc: ORIGINS.plc,
    mailpit: ORIGINS.mailpit,
  });
  assert.throws(() => (origins.entryway = "https://evil.test"), TypeError);
  for (const broken of [
    null,
    {},
    { ...ACCESS, destinationUrls: [] },
    { ...ACCESS, sourceUrl: "http://plain.test" },
    { ...ACCESS, entrywayUrl: `${ORIGINS.entryway}/path` },
  ])
    assert.throws(() => originsFromAccess(broken), OriginNotVerifiedError);
});

test("a request goes to the role's projected origin, once, without redirects", async () => {
  const { transport, calls } = newTransport(() =>
    respond(200, { handle: "a.test" }),
  );
  const result = await transport.send({
    role: "managed-pds",
    nsid: "com.atproto.repo.describeRepo",
    query: { repo: "did:plc:aaaa" },
    purpose: "probe",
    cell: "k1",
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { handle: "a.test" });
  assert.equal(result.nonceChallenge, "not-applicable");
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `${ORIGINS.pds1}/xrpc/com.atproto.repo.describeRepo?repo=did%3Aplc%3Aaaaa`,
  );
  assert.equal(calls[0].redirect, "error");
  assert.ok(calls[0].signal instanceof AbortSignal);
});

test("an unknown role or an origin that is not in the projection is refused before any request", async () => {
  const { transport, calls } = newTransport(() => respond(200, {}));
  for (const role of ["somewhere-else", undefined, "plc-admin"])
    await assert.rejects(
      transport.send({ role, nsid: "com.atproto.server.describeServer" }),
      OriginNotVerifiedError,
    );
  assert.equal(calls.length, 0);
  // A transport cannot be handed an origin the projection does not hold.
  assert.throws(
    () =>
      createTransport({
        fetchImpl: async () => respond(200, {}),
        access: ACCESS,
        clock: createFakeClock(),
        phase: "restored",
        origins: {
          ...originsFromAccess(ACCESS),
          "managed-pds": "https://evil.test",
        },
      }),
    OriginNotVerifiedError,
  );
});

test("bearer credentials are sent as a header and never reach the log", async () => {
  const { transport } = newTransport(() => respond(200, {}));
  await transport.send({
    role: "entryway",
    nsid: "com.atproto.server.getSession",
    auth: { scheme: "Bearer", token: SECRET },
    purpose: "probe",
    cell: "k2",
    account: "A",
  });
  assert.equal(JSON.stringify(transport.log).includes(SECRET), false);
  assert.deepEqual(Object.keys(transport.log[0]).sort(), [
    "account",
    "attempt",
    "cell",
    "method",
    "nsid",
    "purpose",
    "role",
    "seq",
    "status",
    "timeMs",
  ]);
});

test("a network failure is reported as unavailable, never thrown with a body", async () => {
  const { transport } = newTransport(() => {
    throw new Error(`socket closed ${SECRET}`);
  });
  const result = await transport.send({
    role: "plc",
    nsid: "did",
    path: "/did:plc:x",
  });
  assert.equal(result.networkError, true);
  assert.equal(result.status, null);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
});

test("a response over the size cap is a network failure, not a partial read", async () => {
  const { transport } = newTransport(
    () =>
      new Response(Buffer.alloc(2048), {
        status: 200,
        headers: { "content-type": "application/vnd.ipld.car" },
      }),
    { maxBytes: 1024 },
  );
  const result = await transport.send({
    role: "managed-pds",
    nsid: "com.atproto.sync.getRepo",
    query: { did: "did:plc:aaaa" },
  });
  assert.equal(result.networkError, true);
  assert.ok(new ResponseTooLargeError() instanceof Error);
});

test("binary responses come back as bytes and JSON ones as a parsed body", async () => {
  const car = Buffer.from([1, 2, 3, 4]);
  const { transport } = newTransport(
    () =>
      new Response(car, {
        status: 200,
        headers: { "content-type": "application/vnd.ipld.car" },
      }),
  );
  const result = await transport.send({
    role: "managed-pds",
    nsid: "com.atproto.sync.getRepo",
    query: { did: "did:plc:aaaa" },
  });
  assert.deepEqual(result.bytes, car);
  assert.equal(result.body, null);
  assert.equal(result.contentType, "application/vnd.ipld.car");
});

test("activateAccount is sent only for a cutover, the control account's reactivation, or an F7 build cell", async () => {
  const { transport, calls } = newTransport(() => respond(200, {}), {
    phase: "restored",
  });
  const activate = (fields) =>
    transport.send({
      nsid: "com.atproto.server.activateAccount",
      method: "POST",
      ...fields,
    });
  // The retained source of a departed DID, and any unlabelled use, never.
  for (const fields of [
    { role: "retained-pds", account: "A", purpose: "probe" },
    { role: "managed-pds", account: "A", purpose: "cutover" },
    { role: "managed-pds", account: "B", purpose: "control-reactivation" },
    { role: "destination-pds", account: "C", purpose: "cutover" },
    { role: "managed-pds", account: "A", purpose: "f7-build" },
    { role: "managed-pds", account: "A" },
    { role: "entryway", account: "C", purpose: "control-reactivation" },
  ])
    await assert.rejects(activate(fields), ActivationRefusedError);
  assert.equal(calls.length, 0);
  for (const fields of [
    { role: "destination-pds", account: "W", purpose: "cutover" },
    { role: "destination-pds", account: "A", purpose: "cutover" },
    { role: "managed-pds", account: "C", purpose: "control-reactivation" },
  ])
    await activate(fields);
  assert.equal(calls.length, 3);
});

test("the F7 build cells are sendable only while the transport is in the build phase", async () => {
  const build = newTransport(() => respond(403, { error: "Forbidden" }), {
    phase: "build",
  });
  for (const role of ["managed-pds", "entryway", "destination-pds"])
    await build.transport.send({
      role,
      nsid: "com.atproto.server.activateAccount",
      method: "POST",
      account: "A",
      purpose: "f7-build",
    });
  assert.equal(build.calls.length, 3);
  await assert.rejects(
    build.transport.send({
      role: "managed-pds",
      nsid: "com.atproto.server.activateAccount",
      method: "POST",
      account: "B",
      purpose: "f7-build",
    }),
    ActivationRefusedError,
  );
  assert.throws(
    () =>
      createTransport({
        fetchImpl: async () => respond(200, {}),
        access: ACCESS,
        clock: createFakeClock(),
        phase: "sometime",
      }),
    TypeError,
  );
});

test("a DPoP proof carries the method, the origin and path, the token hash and a fresh id", () => {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const signer = createDpopSigner(privateKey.export({ format: "jwk" }));
  assert.equal(signer.publicJwk.d, undefined);
  const first = signer.proof({
    method: "POST",
    url: "https://pds1.atmosbox.test/xrpc/com.atproto.server.deactivateAccount?x=1#f",
    token: "access-token-value",
    nonce: "n-1",
    nowMs: 1_700_000_000_000,
  });
  const second = signer.proof({
    method: "POST",
    url: "https://pds1.atmosbox.test/xrpc/com.atproto.server.deactivateAccount",
    token: "access-token-value",
    nowMs: 1_700_000_000_000,
  });
  const [header, payload, signature] = first.split(".");
  assert.deepEqual(Object.keys(decode(header)).sort(), ["alg", "jwk", "typ"]);
  assert.equal(decode(header).typ, "dpop+jwt");
  assert.equal(decode(header).alg, "ES256");
  const claims = decode(payload);
  assert.equal(claims.htm, "POST");
  assert.equal(
    claims.htu,
    "https://pds1.atmosbox.test/xrpc/com.atproto.server.deactivateAccount",
  );
  assert.equal(claims.iat, 1_700_000_000);
  assert.equal(claims.nonce, "n-1");
  assert.equal(
    claims.ath,
    createHash("sha256").update("access-token-value").digest("base64url"),
  );
  assert.notEqual(claims.jti, decode(second.split(".")[1]).jti);
  assert.equal(decode(second.split(".")[1]).nonce, undefined);
  assert.equal(
    verifySignature(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      {
        key: createPublicKey({ key: decode(header).jwk, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      },
      Buffer.from(signature, "base64url"),
    ),
    true,
  );
});

test("a nonce challenge is answered once inside the same cell and recorded, never as the outcome", async () => {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const signer = createDpopSigner(privateKey.export({ format: "jwk" }));
  const { transport, calls } = newTransport((call) => {
    const nonce = decode(call.headers.dpop.split(".")[1]).nonce;
    if (nonce !== "server-nonce")
      return respond(
        401,
        { error: "use_dpop_nonce" },
        {
          "DPoP-Nonce": "server-nonce",
          "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
        },
      );
    return respond(200, { ok: true });
  });
  const result = await transport.send({
    role: "managed-pds",
    nsid: "com.atproto.server.deactivateAccount",
    method: "POST",
    auth: { scheme: "DPoP", token: "tok", signer },
    cell: "cell-1",
    account: "F4ii",
    purpose: "probe",
  });
  assert.equal(result.status, 200);
  assert.equal(result.nonceChallenge, "yes");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.authorization, "DPoP tok");
  assert.deepEqual(
    transport.log.map((entry) => [entry.cell, entry.attempt]),
    [
      ["cell-1", 1],
      ["cell-1", 2],
    ],
  );
  // The nonce is remembered for the origin: the next cell needs no challenge.
  const next = await transport.send({
    role: "managed-pds",
    nsid: "com.atproto.server.deactivateAccount",
    method: "POST",
    auth: { scheme: "DPoP", token: "tok", signer },
    cell: "cell-2",
    account: "F4ii",
    purpose: "probe",
  });
  assert.equal(next.nonceChallenge, "no");
  assert.equal(calls.length, 3);
});

test("a second challenge is returned as the answer and a bearer request is never retried", async () => {
  const { privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const signer = createDpopSigner(privateKey.export({ format: "jwk" }));
  const challenge = () =>
    respond(401, { error: "use_dpop_nonce" }, { "DPoP-Nonce": "again" });
  const dpop = newTransport(challenge);
  const result = await dpop.transport.send({
    role: "managed-pds",
    nsid: "com.atproto.server.deactivateAccount",
    method: "POST",
    auth: { scheme: "DPoP", token: "tok", signer },
  });
  assert.equal(result.status, 401);
  assert.equal(dpop.calls.length, 2);
  const bearer = newTransport(challenge);
  const plain = await bearer.transport.send({
    role: "managed-pds",
    nsid: "com.atproto.server.deactivateAccount",
    method: "POST",
    auth: { scheme: "Bearer", token: "tok" },
  });
  assert.equal(plain.status, 401);
  assert.equal(plain.nonceChallenge, "not-applicable");
  assert.equal(bearer.calls.length, 1);
});

function tokenServer({
  grantStatus = 200,
  tokenEndpoint = `${ORIGINS.entryway}/oauth/token`,
} = {}) {
  let issued = 0;
  return (call) => {
    const url = new URL(call.url);
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return respond(200, {
        issuer: ORIGINS.entryway,
        token_endpoint: tokenEndpoint,
      });
    if (grantStatus !== 200)
      return respond(grantStatus, { error: "invalid_grant" });
    const form = new URLSearchParams(call.body);
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("client_id"), "http://localhost?scope=x");
    assert.equal(form.get("refresh_token"), `rt-${issued}`);
    assert.ok(call.headers.dpop);
    assert.equal(call.headers.authorization, undefined);
    issued += 1;
    return respond(200, {
      access_token: fakeJwt({
        exp: Math.floor(Date.now() / 1000) + 300,
        lbl: "O",
      }),
      refresh_token: `rt-${issued}`,
      token_type: "DPoP",
      scope: "atproto identity:*",
      expires_in: 300,
    });
  };
}

test("a grant issues an access credential and rotates its refresh token", async () => {
  const { transport, calls, clock } = newTransport(tokenServer());
  const grant = newGrant({ refreshToken: "rt-0" });
  const holder = createGrantHolder({ transport, grant, clock });
  const credential = await holder.credential();
  assert.equal(credential.scheme, "DPoP");
  assert.equal(typeof credential.token, "string");
  assert.equal(holder.scope(), "atproto identity:*");
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1].url).pathname, "/oauth/token");
  assert.equal(JSON.stringify(transport.log).includes("rt-0"), false);
  // Still comfortably valid: the same credential is returned, no new request.
  assert.equal(await holder.credential(), credential);
  assert.equal(calls.length, 2);
  // Inside its last two minutes it is refreshed, with the rotated token (the
  // server asserts rt-1 is the one presented).
  clock.advance(4 * 60 * 1000);
  const refreshed = await holder.credential();
  assert.notEqual(refreshed, credential);
  assert.equal(calls.length, 3);
  // The caller's stored grant is never mutated: a spare restore re-reads it.
  assert.equal(grant.refreshToken, "rt-0");
});

test("a refused or misdirected grant is a fixed failure that names nothing", async () => {
  const refused = newTransport(tokenServer({ grantStatus: 400 }));
  const grant = newGrant({ refreshToken: "rt-0" });
  await assert.rejects(
    createGrantHolder({
      transport: refused.transport,
      grant,
      clock: refused.clock,
    }).credential(),
    (error) =>
      error instanceof CredentialNotIssuedError &&
      !error.message.includes("rt-0") &&
      !error.message.includes("invalid_grant"),
  );
  const elsewhere = newTransport(
    tokenServer({ tokenEndpoint: "https://evil.test/oauth/token" }),
  );
  await assert.rejects(
    createGrantHolder({
      transport: elsewhere.transport,
      grant,
      clock: elsewhere.clock,
    }).credential(),
    CredentialNotIssuedError,
  );
  assert.equal(elsewhere.calls.length, 1);
});

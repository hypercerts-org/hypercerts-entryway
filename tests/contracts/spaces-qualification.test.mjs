import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { before, test } from "node:test";
import { P256Keypair } from "@atproto/crypto";
import {
  COMMIT_MAC_PROFILE,
  createSpaceSigHeaders,
  encapsulate,
  formatMacRequest,
  verifyRepoStarFull,
} from "@atproto/space";
import { SignJWT, exportJWK, generateKeyPair, importJWK } from "jose";
import { proof } from "../browser/support/dpop-session.mjs";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";

const enabled =
  process.env.SPACES_QUALIFICATION === "1" &&
  Boolean(process.env.INCOMING_ACCESS_PATH) &&
  Boolean(process.env.SERVICE_CONFIG_PATH);
const live = enabled ? test : test.skip;
const TIMEOUT_MS = 15_000;
const SPACE_SCOPE = "atproto space:*?authority=*&action=read_self";
const ORIGIN_MESSAGE =
  "Spaces endpoints are not served by Entryway; send requests to the account's PDS origin.";

const sha256 = (value) =>
  createHash("sha256").update(value).digest("base64url");
const hidden = (html, name) =>
  html.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
const timedFetch = (origin, path, init = {}) =>
  fetch(new URL(path, origin), {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

async function xrpcJson(
  origin,
  nsid,
  { method = "GET", token, query, body } = {},
) {
  const params = new URLSearchParams();
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) params.set(key, String(value));
    }
  }
  const path = params.size ? `/xrpc/${nsid}?${params}` : `/xrpc/${nsid}`;
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await timedFetch(origin, path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

function readClientJwk(clientId) {
  const db = new DatabaseSync("/entryway-data/account-authority.sqlite", {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db
      .prepare(
        "SELECT value FROM key_value_state WHERE namespace = 'client:keys' AND key = ?",
      )
      .get(clientId);
    assert.ok(row, `missing stored JWK for client ${clientId}`);
    return JSON.parse(row.value);
  } finally {
    db.close();
  }
}

async function dpopFetch(
  origin,
  path,
  { method = "GET", dpopJwk, token, headers = {}, body } = {},
) {
  const target = new URL(path, origin);
  const htu = `${target.origin}${target.pathname}`;
  let nonce;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await timedFetch(origin, path, {
      method,
      headers: {
        ...headers,
        ...(token ? { authorization: `DPoP ${token}` } : {}),
        dpop: await proof(dpopJwk, htu, method, nonce, token),
      },
      body,
    });
    nonce = response.headers.get("dpop-nonce") ?? nonce;
    if (
      attempt === 0 &&
      nonce &&
      (response.status === 400 || response.status === 401)
    ) {
      const text = await response.clone().text();
      if (text.includes("use_dpop_nonce")) {
        await response.arrayBuffer();
        continue;
      }
    }
    return response;
  }
  throw new Error("DPoP nonce negotiation failed");
}

function createCookieBrowser(issuer) {
  const cookies = new Map();
  const send = async (pathOrUrl, form) => {
    const response = await timedFetch(issuer, pathOrUrl, {
      method: form ? "POST" : "GET",
      redirect: "manual",
      headers: {
        ...(cookies.size
          ? {
              cookie: [...cookies]
                .map(([name, value]) => `${name}=${value}`)
                .join("; "),
            }
          : {}),
        ...(form
          ? {
              origin: new URL(issuer).origin,
              "content-type": "application/x-www-form-urlencoded",
            }
          : {}),
      },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(";")[0];
      const idx = pair.indexOf("=");
      if (idx > 0) cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
    return {
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    };
  };
  return { send };
}

async function clientAssertion(clientId, jwk, issuer) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: clientId,
    sub: clientId,
    aud: issuer,
    iat: now,
    exp: now + 60,
    jti: randomUUID(),
  })
    .setProtectedHeader({ alg: "ES256", kid: jwk.kid, typ: "JWT" })
    .sign(await importJWK(jwk, "ES256"));
}

async function acquireClientSession({
  issuer,
  mailpitUrl,
  browser,
  email,
  excludeMessageIds = [],
  clientId,
  redirectUri,
  scope,
  clientJwk,
  expectSpaceConsent = false,
}) {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  const dpopJwk = { ...(await exportJWK(privateKey)), alg: "ES256" };
  const verifier = randomBytes(32).toString("base64url");
  const clientAssertionFields = async () =>
    clientJwk
      ? {
          client_assertion_type:
            "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: await clientAssertion(clientId, clientJwk, issuer),
        }
      : {};

  const parRes = await dpopFetch(issuer, "/oauth/par", {
    method: "POST",
    dpopJwk,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope,
      state: randomUUID(),
      code_challenge: sha256(verifier),
      code_challenge_method: "S256",
      ...(await clientAssertionFields()),
    }).toString(),
  });
  assert.equal(parRes.status, 201, "PAR must succeed");
  const { request_uri: requestUri } = await parRes.json();

  let page = await browser.send(
    `/oauth/authorize?${new URLSearchParams({ client_id: clientId, request_uri: requestUri })}`,
  );
  if (page.text.includes('action="/auth/email"')) {
    const since = Date.now() - 2_000;
    const form = {
      flow: hidden(page.text, "flow"),
      csrf: hidden(page.text, "csrf"),
    };
    assert.equal(
      (await browser.send("/auth/email", { ...form, email })).status,
      200,
    );
    const { code } = await waitForMailpitCode({
      recipient: email,
      since,
      excludeIds: excludeMessageIds,
      baseUrl: mailpitUrl,
    });
    const verified = await browser.send("/auth/verify", { ...form, otp: code });
    assert.ok(verified.status === 200 || verified.status === 303);
    page =
      verified.status === 303
        ? await browser.send(verified.headers.get("location"))
        : verified;
  } else if (page.text.includes('action="/auth/remembered-login"')) {
    const chosen = await browser.send("/auth/remembered-login", {
      flow: hidden(page.text, "flow"),
      csrf: hidden(page.text, "csrf"),
      did: hidden(page.text, "did"),
    });
    assert.equal(chosen.status, 303);
    page = await browser.send(chosen.headers.get("location"));
  }

  assert.ok(
    page.text.includes('action="/auth/consent"'),
    "expected consent page",
  );
  if (expectSpaceConsent) {
    assert.match(
      page.text,
      /space/i,
      "consent page must name Space permission",
    );
  }
  const consentRes = await browser.send("/auth/consent", {
    flow: hidden(page.text, "flow"),
    csrf: hidden(page.text, "csrf"),
    did: hidden(page.text, "did"),
    decision: "approve",
    ...(expectSpaceConsent ? { acknowledge: "acknowledged" } : {}),
  });
  assert.equal(consentRes.status, 303);
  const code = new URL(consentRes.headers.get("location")).searchParams.get(
    "code",
  );
  assert.ok(code, "authorization code missing from callback");

  const tokenRes = await dpopFetch(issuer, "/oauth/token", {
    method: "POST",
    dpopJwk,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      ...(await clientAssertionFields()),
    }).toString(),
  });
  assert.equal(tokenRes.status, 200, "token exchange must succeed");
  return { token: (await tokenRes.json()).access_token, dpopJwk };
}

async function readPlcKemKey(plcUrl, did) {
  const res = await timedFetch(plcUrl, `/${encodeURIComponent(did)}`);
  assert.equal(res.status, 200);
  const doc = await res.json();
  const method = doc.verificationMethod?.find((m) =>
    m.id?.endsWith("#atproto_kem"),
  );
  assert.ok(
    method?.publicKeyMultibase,
    `missing #atproto_kem in PLC doc for ${did}`,
  );
  return { doc, kemKey: `did:key:${method.publicKeyMultibase}` };
}

async function syncSpaceRepo({
  readerPds,
  readerToken,
  authorityPds,
  targetPds,
  targetDid,
  targetKemKey,
  spaceUri,
  checkWriters = false,
}) {
  const del = await xrpcJson(
    readerPds,
    "com.atproto.space.getDelegationToken",
    {
      token: readerToken,
      query: { space: spaceUri },
    },
  );
  assert.equal(del.status, 200);
  const keypair = await P256Keypair.create();
  const authz = await xrpcJson(
    authorityPds,
    "com.atproto.space.authorizeSpaceSync",
    {
      method: "POST",
      body: {
        space: spaceUri,
        credentialKey: keypair.did(),
        delegationToken: del.body.token,
      },
    },
  );
  assert.equal(authz.status, 200);
  const authorization = `Atproto-Space-Credential ${authz.body.credential}`;

  if (checkWriters) {
    const writerSig = await createSpaceSigHeaders({
      authorization,
      audience: targetDid,
      keypair,
    });
    const writersRes = await timedFetch(
      authorityPds,
      `/xrpc/com.atproto.space.listWriters?space=${encodeURIComponent(spaceUri)}`,
      { headers: writerSig.headers },
    );
    assert.equal(writersRes.status, 200);
    const writers = await writersRes.json();
    assert.ok(
      writers.repos?.some((entry) => entry.repo === targetDid),
      "expected authority in listWriters",
    );
  }

  const enc = await encapsulate(targetKemKey);
  const repoSig = await createSpaceSigHeaders({
    authorization,
    audience: targetDid,
    keypair,
  });
  const repoRes = await timedFetch(
    targetPds,
    `/xrpc/com.atproto.space.getRepo?space=${encodeURIComponent(spaceUri)}&repo=${encodeURIComponent(targetDid)}`,
    {
      headers: {
        ...repoSig.headers,
        "accept-signature": formatMacRequest(COMMIT_MAC_PROFILE, enc.keyShare),
      },
    },
  );
  assert.equal(repoRes.status, 200);
  const bytes = new Uint8Array(await repoRes.arrayBuffer());
  return verifyRepoStarFull([bytes], {
    ...enc,
    headers: repoRes.headers,
    space: spaceUri,
    repo: targetDid,
  });
}

let ctx;
before(async () => {
  if (!enabled) return;
  const config = await readSandboxConfig();
  const access = JSON.parse(
    await readFile(process.env.INCOMING_ACCESS_PATH, "utf8"),
  );
  ctx = {
    config,
    issuer: config.issuer,
    pds1: config.pds.find((p) => p.id === "pds1"),
    pds3Url: access.sourceUrl,
    plcUrl: access.plcUrl,
    mailpitUrl: access.mailpitUrl,
  };
  assert.ok(ctx.pds1, "sandbox pds1 missing");
});

live(
  "Spaces end-to-end qualification across Entryway, pds1, and pds3",
  async () => {
    const tag = randomBytes(4).toString("hex");
    const aliceEmail = `spaces-alice-${tag}@example.test`;
    const alicePassword = `Pass-${randomUUID()}`;
    const handleDomain = ctx.config.handleDomains?.[0] ?? ".entryway.test";
    const since = Date.now() - 2_000;

    assert.equal(
      (
        await xrpcJson(
          ctx.issuer,
          "org.hypercerts.entryway.signup.requestCode",
          {
            method: "POST",
            body: { email: aliceEmail },
          },
        )
      ).status,
      200,
    );
    const signupMail = await waitForMailpitCode({
      recipient: aliceEmail,
      since,
      baseUrl: ctx.mailpitUrl,
    });
    const aliceRes = await xrpcJson(
      ctx.issuer,
      "com.atproto.server.createAccount",
      {
        method: "POST",
        body: {
          email: aliceEmail,
          handle: `alice-${tag}${handleDomain}`,
          password: alicePassword,
          verificationCode: signupMail.code,
        },
      },
    );
    assert.equal(aliceRes.status, 200);
    const alice = aliceRes.body;

    const alicePlc = await readPlcKemKey(ctx.plcUrl, alice.did);
    assert.equal(
      alicePlc.doc.service?.find((s) => s.id === "#atproto_pds")
        ?.serviceEndpoint,
      ctx.pds1.url,
    );
    const recommended = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.identity.getRecommendedDidCredentials",
      { token: alice.accessJwt },
    );
    assert.equal(recommended.status, 200);
    assert.equal(
      recommended.body.verificationMethods?.atproto_kem,
      alicePlc.kemKey,
    );

    const bobRes = await xrpcJson(
      ctx.pds3Url,
      "com.atproto.server.createAccount",
      {
        method: "POST",
        body: {
          email: `spaces-bob-${tag}@example.test`,
          handle: `bob-${tag}.${new URL(ctx.pds3Url).hostname}`,
          password: `Pass-${randomUUID()}`,
        },
      },
    );
    assert.equal(bobRes.status, 200);
    const bob = bobRes.body;
    const bobPlc = await readPlcKemKey(ctx.plcUrl, bob.did);

    const browser = createCookieBrowser(ctx.issuer);
    const spaceSession = await acquireClientSession({
      issuer: ctx.issuer,
      mailpitUrl: ctx.mailpitUrl,
      browser,
      email: aliceEmail,
      excludeMessageIds: [signupMail.messageId],
      clientId: `${ctx.config.clientUrl}/client-metadata-untrusted.json`,
      redirectUri: `${ctx.config.clientUrl}/client/callback/untrusted`,
      scope: SPACE_SCOPE,
      clientJwk: readClientJwk("untrusted"),
      expectSpaceConsent: true,
    });
    const listWithScope = await dpopFetch(
      ctx.pds1.url,
      "/xrpc/com.atproto.space.listSpaces?limit=1",
      { dpopJwk: spaceSession.dpopJwk, token: spaceSession.token },
    );
    assert.equal(listWithScope.status, 200);
    assert.ok(Array.isArray((await listWithScope.json()).spaces));

    const basicSession = await acquireClientSession({
      issuer: ctx.issuer,
      mailpitUrl: ctx.mailpitUrl,
      browser,
      email: aliceEmail,
      clientId: `${ctx.config.clientUrl}/client-metadata-public.json`,
      redirectUri: `${ctx.config.clientUrl}/client/callback/public`,
      scope: "atproto transition:generic",
    });
    const listWithoutScope = await dpopFetch(
      ctx.pds1.url,
      "/xrpc/com.atproto.space.listSpaces?limit=1",
      { dpopJwk: basicSession.dpopJwk, token: basicSession.token },
    );
    assert.equal(listWithoutScope.status, 403);
    assert.equal((await listWithoutScope.json()).error, "ScopeMissingError");

    const created = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.space.createSpace",
      {
        method: "POST",
        token: alice.accessJwt,
        body: {
          spaceType: "org.hypercerts.space.qualification",
          policy: { $type: "com.atproto.memberspace.policy" },
        },
      },
    );
    assert.equal(created.status, 200);
    const spaceUri = created.body.space;

    assert.equal(
      (
        await xrpcJson(ctx.pds1.url, "com.atproto.memberspace.putMembers", {
          method: "POST",
          token: alice.accessJwt,
          body: {
            space: spaceUri,
            members: [{ did: bob.did, read: true, write: true }],
          },
        })
      ).status,
      200,
    );

    const blobBytes = Buffer.from(`space-only-blob-${tag}`, "utf8");
    const blobRes = await timedFetch(
      ctx.pds1.url,
      "/xrpc/com.atproto.repo.uploadBlob",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${alice.accessJwt}`,
          "content-type": "text/plain",
        },
        body: blobBytes,
      },
    );
    assert.equal(blobRes.status, 200);
    const { blob } = await blobRes.json();
    const blobCid = blob.ref.$link;

    const aliceRec = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.space.createRecord",
      {
        method: "POST",
        token: alice.accessJwt,
        body: {
          space: spaceUri,
          repo: alice.did,
          collection: "org.hypercerts.space.note",
          validate: false,
          record: {
            $type: "org.hypercerts.space.note",
            text: `alice-${tag}`,
            blob,
          },
        },
      },
    );
    assert.equal(aliceRec.status, 200);

    const publicBlobs = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.sync.listBlobs",
      {
        query: { did: alice.did },
      },
    );
    assert.equal(publicBlobs.status, 200);
    assert.ok(!publicBlobs.body.cids?.includes(blobCid));

    const spaceBlobs = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.space.listBlobs",
      {
        token: alice.accessJwt,
        query: { space: spaceUri, repo: alice.did },
      },
    );
    assert.equal(spaceBlobs.status, 200);
    assert.ok(spaceBlobs.body.cids?.includes(blobCid));

    const fetchedBlob = await timedFetch(
      ctx.pds1.url,
      `/xrpc/com.atproto.space.getBlob?space=${encodeURIComponent(spaceUri)}&repo=${encodeURIComponent(alice.did)}&cid=${encodeURIComponent(blobCid)}`,
      { headers: { authorization: `Bearer ${alice.accessJwt}` } },
    );
    assert.equal(fetchedBlob.status, 200);
    assert.deepEqual(Buffer.from(await fetchedBlob.arrayBuffer()), blobBytes);

    const fromAlice = await syncSpaceRepo({
      readerPds: ctx.pds3Url,
      readerToken: bob.accessJwt,
      authorityPds: ctx.pds1.url,
      targetPds: ctx.pds1.url,
      targetDid: alice.did,
      targetKemKey: alicePlc.kemKey,
      spaceUri,
      checkWriters: true,
    });
    assert.ok(fromAlice.records.some((r) => r.record?.text === `alice-${tag}`));

    assert.equal(
      (
        await xrpcJson(ctx.pds3Url, "com.atproto.space.createRecord", {
          method: "POST",
          token: bob.accessJwt,
          body: {
            space: spaceUri,
            repo: bob.did,
            collection: "org.hypercerts.space.note",
            validate: false,
            record: { $type: "org.hypercerts.space.note", text: `bob-${tag}` },
          },
        })
      ).status,
      200,
    );
    const fromBob = await syncSpaceRepo({
      readerPds: ctx.pds1.url,
      readerToken: alice.accessJwt,
      authorityPds: ctx.pds1.url,
      targetPds: ctx.pds3Url,
      targetDid: bob.did,
      targetKemKey: bobPlc.kemKey,
      spaceUri,
    });
    assert.ok(fromBob.records.some((r) => r.record?.text === `bob-${tag}`));

    assert.equal(
      (
        await xrpcJson(ctx.pds1.url, "com.atproto.space.listSpaces", {
          token: alice.accessJwt,
          query: { limit: 1 },
        })
      ).status,
      200,
    );
    const appPass = await xrpcJson(
      ctx.issuer,
      "com.atproto.server.createAppPassword",
      {
        method: "POST",
        token: alice.accessJwt,
        body: { name: `spaces-parity-${tag}` },
      },
    );
    assert.equal(appPass.status, 200);
    const appSession = await xrpcJson(
      ctx.issuer,
      "com.atproto.server.createSession",
      {
        method: "POST",
        body: { identifier: alice.handle, password: appPass.body.password },
      },
    );
    assert.equal(appSession.status, 200);
    const appSpaces = await xrpcJson(
      ctx.pds1.url,
      "com.atproto.space.listSpaces",
      {
        token: appSession.body.accessJwt,
        query: { limit: 1 },
      },
    );
    assert.equal(appSpaces.status, 400);
    assert.equal(appSpaces.body?.error, "InvalidToken");

    for (const [nsid, query] of [
      ["com.atproto.space.listSpaces", { limit: 1 }],
      ["com.atproto.memberspace.listMembers", { space: spaceUri }],
    ]) {
      const refused = await xrpcJson(ctx.issuer, nsid, { query });
      assert.deepEqual(refused, {
        status: 501,
        body: { error: "MethodNotImplemented", message: ORIGIN_MESSAGE },
      });
    }
  },
);

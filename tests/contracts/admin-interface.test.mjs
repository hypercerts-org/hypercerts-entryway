import assert from "node:assert/strict";
import test from "node:test";
import { createECDH, randomBytes } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import express from "express";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { loadServiceConfiguration } from "../../dist/src/config.mjs";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createRuntimeSettingsStore } from "../../dist/src/database/drizzle/runtime-settings-store.js";
import { createResendWebhookSettings } from "../../dist/src/database/drizzle/resend-webhook-settings.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createAuthorityPhase } from "../../dist/src/database/drizzle/authority-phase.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsRetention } from "../../dist/src/database/drizzle/pds-retention.js";
import { readRetirementBlockers } from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { mountAdminFeature } from "../../dist/src/features/admin/index.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { passingRegistryObservation } from "../support/registry-fixture.mjs";

const SEED_DID = "did:plc:seedadmin123456789012345";
const SECOND_DID = "did:plc:secondadmin1234567890123";
const OUTSIDER_DID = "did:plc:outsider1234567890123456";

function extractCookies(response) {
  const values = response.headers.getSetCookie?.() ?? [];
  const jar = {};
  for (const raw of values) {
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) {
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (v) jar[k] = v;
      else delete jar[k];
    }
  }
  return jar;
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function extractHiddenInput(html, name) {
  const match = new RegExp(
    `name="${name}"[^>]*value="([^"]*)"|value="([^"]*)"[^>]*name="${name}"`,
  ).exec(html);
  return match?.[1] ?? match?.[2] ?? "";
}

async function createAdminHarness(t, { seedDid = SEED_DID } = {}) {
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
    adminPassword: "global-admin-password",
    adminSeedDid: seedDid,
    handleDomains: [".certified.test"],
  };

  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "key-1",
    keys: { "key-1": randomBytes(32).toString("base64") },
  });

  const handles = new Map([
    ["alice.example.test", SEED_DID],
    ["bob.example.test", SECOND_DID],
    ["mallory.example.test", OUTSIDER_DID],
  ]);

  const verifierTargets = new Map([
    ["https://pds-a.example", ["192.0.2.10"]],
    ["https://pds-a.internal.example", ["192.0.2.11"]],
    ["https://pds-b.example", ["192.0.2.20"]],
    ["https://pds-b.internal.example", ["192.0.2.21"]],
  ]);
  const verifierCa = Buffer.from(
    "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n",
  );
  // Reassigned to simulate a node restarted with a changed target allowlist.
  let targets = snapshotPdsRegistryVerifier({
    targets: verifierTargets,
    ca: verifierCa,
  });
  const retarget = (origin, addresses) => {
    verifierTargets.set(origin, addresses);
    targets = snapshotPdsRegistryVerifier({
      targets: verifierTargets,
      ca: verifierCa,
    });
  };
  const trust = () => pdsPublicTrust(config);
  const registry = createPdsRegistry(db, keyring, trust);
  const checks = createPdsOutboundCheckStore(db, trust, (rev) =>
    targets.policyFor(rev),
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const health = createPdsHealthStore(db);
  const pdsLifecycle = createPdsLifecycle(db, registry, health, trust, (rev) =>
    targets.policyFor(rev),
  );
  const phase = createAuthorityPhase(db, pdsLifecycle, async () => {});
  const drains = createPdsDrainStore(db, pdsLifecycle);
  const retention = createPdsRetention(db);
  const adminStore = createAdminStore(db);
  const runtimeSettingsStore = createRuntimeSettingsStore(db);
  if (seedDid) await adminStore.seedInitialAdmin(seedDid);

  const pendingOAuth = new Map();
  const signedOut = [];

  const oauthAdapter = {
    clientMetadata: {
      client_id: `${config.issuer}/admin/oauth/client-metadata.json`,
      client_name: "Entryway Admin",
      client_uri: `${config.issuer}/admin`,
      redirect_uris: [`${config.issuer}/admin/oauth/callback`],
      scope: "atproto",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      application_type: "web",
      token_endpoint_auth_method: "none",
      dpop_bound_access_tokens: true,
    },
    async authorize(input, opts) {
      const did =
        handles.get(input) ?? (input.startsWith("did:") ? input : null);
      if (!did) throw new Error("UnknownHandle");
      const code = randomBytes(12).toString("base64url");
      pendingOAuth.set(code, { did, state: opts?.state ?? null });
      const url = new URL("https://pds.auth.example/oauth/authorize");
      url.searchParams.set("code", code);
      url.searchParams.set("state", opts?.state ?? "");
      return url;
    },
    async callback(params) {
      const code = params.get("code");
      const saved = pendingOAuth.get(code);
      if (!saved) throw new Error("InvalidCode");
      pendingOAuth.delete(code);
      return {
        session: {
          did: saved.did,
          signOut: async () => {
            signedOut.push(saved.did);
          },
        },
        state: saved.state,
      };
    },
  };

  const handleResolver = {
    resolve: async (handle) => handles.get(handle),
  };

  const app = express();
  mountAdminFeature({
    app,
    config,
    adminStore,
    runtimeSettingsStore,
    resendWebhook: createResendWebhookSettings(db, keyring),
    oauthAdapter,
    handleResolver,
    trust,
    keyring,
    keyStatus: () => pdsRegistryKeyStatus(db, keyring),
    registry,
    checks,
    outboundCheck: async () => passingRegistryObservation,
    enrollment,
    health,
    incidents: { status: async () => null },
    retirement: (hostId) => readRetirementBlockers(db, hostId),
    retention,
    drain: {
      start: (hostId, req) => drains.start(hostId, req),
      status: async (hostId) => ({
        drain: await drains.read(hostId),
        gate: null,
      }),
      cancel: (hostId, drainId, expectedVersion) =>
        drains.cancel(hostId, drainId, expectedVersion),
    },
    phase,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires 4 args.
  app.use((error, _req, res, _next) => {
    const status = Number(error.status ?? 500);
    res.status(status).json({
      error: error.error ?? error.code ?? "InternalError",
      message: error.message,
    });
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function loginAs(handle) {
    const jar = {};
    const loginPage = await fetch(`${origin}/admin/login`, {
      redirect: "manual",
    });
    assert.equal(loginPage.status, 200);
    Object.assign(jar, extractCookies(loginPage));
    const loginHtml = await loginPage.text();
    const csrf = extractHiddenInput(loginHtml, "csrf");
    assert.ok(csrf, "login page must include CSRF token");

    const postLogin = await fetch(`${origin}/admin/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrf, handle }),
      redirect: "manual",
    });
    assert.equal(postLogin.status, 303);
    Object.assign(jar, extractCookies(postLogin));
    const authUrl = new URL(postLogin.headers.get("location"));

    const cb = await fetch(
      `${origin}/admin/oauth/callback?code=${encodeURIComponent(authUrl.searchParams.get("code"))}&state=${encodeURIComponent(authUrl.searchParams.get("state"))}`,
      {
        headers: { cookie: cookieHeader(jar) },
        redirect: "manual",
      },
    );
    Object.assign(jar, extractCookies(cb));
    return { callbackResponse: cb, jar };
  }

  return {
    origin,
    config,
    db,
    adminStore,
    signedOut,
    loginAs,
    phase,
    health,
    retarget,
    registry,
  };
}

function sectionByTestId(html, testId) {
  const start = html.indexOf(`data-testid="${testId}"`);
  if (start === -1) return null;
  return html.slice(start, html.indexOf("</section>", start));
}

function formFields(html, action, names) {
  const start = html.indexOf(`action="${action}"`);
  assert.notEqual(start, -1, `page offers ${action}`);
  const form = html.slice(start, html.indexOf("</form>", start));
  return Object.fromEntries(
    names.map((name) => [name, extractHiddenInput(form, name)]),
  );
}

/** The admin harness with Basic-auth XRPC, host onboarding and a signed-in browser. */
async function createPolicyHarness(t) {
  const harness = await createAdminHarness(t);
  const { origin, config } = harness;
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  async function xrpc(name, body) {
    const response = await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.${name}`,
      body === undefined
        ? { headers: { authorization: basic } }
        : {
            method: "POST",
            headers: {
              authorization: basic,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
    );
    const json = await response.json();
    assert.equal(response.status, 200, `${name}: ${JSON.stringify(json)}`);
    return json;
  }
  const policyAction = async (hostId) =>
    (await xrpc("listPdsHosts")).hosts.find((host) => host.hostId === hostId)
      .policyAction;
  const stage = (hostId) =>
    xrpc("stagePdsHost", {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example`,
        publicUrl: `https://${hostId}.example`,
        internalUrl: `https://${hostId}.internal.example`,
        order: 10,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
      expectedRevision: 0,
      idempotencyKey: `stage-${hostId}`,
    });
  async function associate(hostId) {
    const check = await xrpc("checkPdsHost", { hostId, expectedRevision: 1 });
    const { attestationId } = await xrpc("attestPdsHost", {
      hostId,
      revision: 1,
      receiptId: check.outbound.last.receiptId,
      idempotencyKey: `attest-${hostId}`,
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    await xrpc("associatePdsHost", {
      hostId,
      revision: 1,
      attestationId,
      idempotencyKey: `associate-${hostId}`,
    });
  }
  const { jar } = await harness.loginAs("alice.example.test");
  const page = async (path) =>
    (
      await fetch(`${origin}${path}`, {
        headers: { cookie: cookieHeader(jar) },
      })
    ).text();
  const submit = async (path, fields) => {
    const response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
    assert.equal(response.status, 303);
    assert.match(response.headers.get("location"), /[?&]notice=/);
  };
  return { ...harness, xrpc, policyAction, stage, associate, page, submit };
}

test("ADMIN_SEED_DID validates syntax in loadServiceConfiguration", () => {
  const baseEnv = {
    OAUTH_ISSUER_URL: "https://entryway.example",
    SERVICE_DID: "did:web:entryway.example",
    OAUTH_CLIENT_URL: "https://client.example",
    PLC_DIRECTORY_URL: "https://plc.example",
    JWT_PUBLIC_KEY_HEX: "02" + "a".repeat(64),
    JWT_SIGNING_KEY_JWK: JSON.stringify({ kty: "EC" }),
    PLC_ROTATION_KEY_HEX: "b".repeat(64),
    PLC_ROTATION_KEY_DID: "did:key:zQ3shabc",
    PLC_RECOVERY_KEY_DID: "did:key:zQ3shdef",
    OAUTH_DPOP_SECRET: "dpop-secret",
    BETTER_AUTH_SECRET: "better-auth-secret",
    ADMIN_PASSWORD: "admin-password",
    SERVICE_HANDLE_DOMAINS: ".certified.test",
  };
  const valid = loadServiceConfiguration(
    { ...baseEnv, ADMIN_SEED_DID: SEED_DID },
    {},
  );
  assert.equal(valid.adminSeedDid, SEED_DID);

  const omitted = loadServiceConfiguration(baseEnv, {});
  assert.equal(omitted.adminSeedDid, undefined);

  assert.throws(
    () =>
      loadServiceConfiguration(
        { ...baseEnv, ADMIN_SEED_DID: "not-a-valid-did" },
        {},
      ),
    { code: "InvalidAdministratorConfiguration" },
  );
});

test("ATProto handle login, non-admin refusal, seed admin replacement, and CSRF/Basic auth rules", async (t) => {
  const { origin, config, adminStore, signedOut, loginAs } =
    await createAdminHarness(t);

  // 1. Client metadata is public.
  const metaRes = await fetch(`${origin}/admin/oauth/client-metadata.json`);
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.scope, "atproto");
  assert.equal(meta.dpop_bound_access_tokens, true);

  // 2. Unauthenticated browser & XRPC are refused; ADMIN_PASSWORD does NOT unlock browser UI.
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const unauthPage = await fetch(`${origin}/admin`, {
    headers: { authorization: basic },
    redirect: "manual",
  });
  assert.equal(unauthPage.status, 303);
  assert.equal(unauthPage.headers.get("location"), "/admin/login");

  const unauthXrpc = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.listPdsHosts`,
  );
  assert.equal(unauthXrpc.status, 401);

  // 3. Headless ADMIN_PASSWORD fallback works on XRPC (Decision 2a).
  const basicXrpc = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.listPdsHosts`,
    { headers: { authorization: basic } },
  );
  assert.equal(basicXrpc.status, 200);
  assert.deepEqual(await basicXrpc.json(), { hosts: [] });

  // 4. Non-admin ATProto account is refused at callback, signed out, and gets no session.
  const outsider = await loginAs("mallory.example.test");
  assert.equal(outsider.callbackResponse.status, 403);
  const outsiderHtml = await outsider.callbackResponse.text();
  assert.match(outsiderHtml, new RegExp(OUTSIDER_DID));
  assert.deepEqual(signedOut, [OUTSIDER_DID]);
  assert.equal(outsider.jar.entryway_admin_session, undefined);

  // 5. Seed admin logs in with ATProto handle and reaches the fleet overview.
  const alice = await loginAs("alice.example.test");
  assert.equal(alice.callbackResponse.status, 303);
  assert.equal(alice.callbackResponse.headers.get("location"), "/admin");
  assert.ok(alice.jar.entryway_admin_session);

  const adminsPage = await fetch(`${origin}/admin/admins`, {
    headers: { cookie: cookieHeader(alice.jar) },
  });
  assert.equal(adminsPage.status, 200);
  const adminsHtml = await adminsPage.text();
  const aliceCsrf = extractHiddenInput(adminsHtml, "csrf");
  assert.match(adminsHtml, new RegExp(SEED_DID));

  // 6. Browser session XRPC POST enforces CSRF.
  const missingCsrf = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.addAdmin`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(alice.jar),
      },
      body: JSON.stringify({ handle: "bob.example.test" }),
    },
  );
  assert.equal(missingCsrf.status, 403);

  // 7. Resolve handle preview and add Bob via UI.
  const resolveRes = await fetch(`${origin}/admin/admins/resolve`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(alice.jar),
    },
    body: new URLSearchParams({
      csrf: aliceCsrf,
      identifier: "bob.example.test",
    }),
  });
  assert.equal(resolveRes.status, 200);
  const resolveHtml = await resolveRes.text();
  assert.match(resolveHtml, new RegExp(SECOND_DID));

  const addBob = await fetch(`${origin}/admin/admins/add`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(alice.jar),
    },
    body: new URLSearchParams({
      csrf: aliceCsrf,
      did: SECOND_DID,
    }),
    redirect: "manual",
  });
  assert.equal(addBob.status, 303);

  // 8. Bob signs in and removes Alice (the seed DID).
  const bob = await loginAs("bob.example.test");
  assert.equal(bob.callbackResponse.status, 303);
  const bobAdminsHtml = await (
    await fetch(`${origin}/admin/admins`, {
      headers: { cookie: cookieHeader(bob.jar) },
    })
  ).text();
  const bobCsrf = extractHiddenInput(bobAdminsHtml, "csrf");

  const removeAlice = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.removeAdmin`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(bob.jar),
        "x-admin-csrf": bobCsrf,
      },
      body: JSON.stringify({ did: SEED_DID }),
    },
  );
  assert.equal(removeAlice.status, 200);
  assert.deepEqual(await removeAlice.json(), { removed: true, remaining: 1 });

  // 9. Alice's existing session is immediately invalid.
  const aliceAfterRemoval = await fetch(`${origin}/admin`, {
    headers: { cookie: cookieHeader(alice.jar) },
    redirect: "manual",
  });
  assert.equal(aliceAfterRemoval.status, 303);
  assert.equal(aliceAfterRemoval.headers.get("location"), "/admin/login");

  // 10. Restart re-seeding does NOT re-add Alice, and Bob cannot remove himself as last admin.
  assert.deepEqual(await adminStore.seedInitialAdmin(SEED_DID), {
    seeded: false,
  });
  assert.equal(await adminStore.isAdmin(SEED_DID), false);

  const removeLast = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.removeAdmin`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(bob.jar),
        "x-admin-csrf": bobCsrf,
      },
      body: JSON.stringify({ did: SECOND_DID }),
    },
  );
  assert.equal(removeLast.status, 409);
  assert.equal((await removeLast.json()).error, "LastAdminCannotBeRemoved");
});

test("a verifier policy change is flagged on the fleet and host pages and resolved through the guided steps", async (t) => {
  const { xrpc, policyAction, stage, associate, page, submit, retarget } =
    await createPolicyHarness(t);
  const listed = () => policyAction("pds-a");
  await stage("pds-a");
  await associate("pds-a");
  assert.equal((await xrpc("getPdsPolicy?hostId=pds-a")).authorized, true);
  assert.equal(await listed(), null);
  assert.doesNotMatch(await page("/admin"), /policy-change-banner/);

  // The node restarts with a new address for pds-a: its policy fingerprint changes.
  retarget("https://pds-a.example", ["192.0.2.99"]);
  const fleet = await page("/admin");
  assert.match(fleet, /data-testid="policy-change-banner"/);
  assert.match(
    fleet,
    /data-testid="pds-policy-badge-pds-a"[^>]*>[\s\S]*?Verifier policy changed/,
  );
  assert.equal(await listed(), "advance");

  let detail = await page("/admin/pds/pds-a");
  let card = sectionByTestId(detail, "policy-change-card");
  assert.ok(card, "host page shows the policy change card");
  assert.match(detail, /data-testid="health-policy-refused"/);
  assert.doesNotMatch(card, /action="\/admin\/pds\/pds-a\/reauthorize"/);
  await submit("/admin/pds/pds-a/policy", {
    csrf: extractHiddenInput(detail, "csrf"),
    ...formFields(card, "/admin/pds/pds-a/policy", [
      "revision",
      "expectedGeneration",
      "fingerprint",
    ]),
  });

  // Advancing restores health sampling but not authorization.
  assert.equal(await listed(), "check");
  assert.match(
    await page("/admin"),
    /data-testid="pds-policy-badge-pds-a"[^>]*>[\s\S]*?Reauthorization required/,
  );
  detail = await page("/admin/pds/pds-a");
  card = sectionByTestId(detail, "policy-change-card");
  assert.doesNotMatch(detail, /data-testid="health-policy-refused"/);
  assert.doesNotMatch(card, /action="\/admin\/pds\/pds-a\/policy"/);
  await submit("/admin/pds/pds-a/check", {
    csrf: extractHiddenInput(detail, "csrf"),
    ...formFields(card, "/admin/pds/pds-a/check", ["expectedRevision"]),
  });

  assert.equal(await listed(), "reauthorize");
  detail = await page("/admin/pds/pds-a");
  card = sectionByTestId(detail, "policy-change-card");
  const reauthorization = formFields(card, "/admin/pds/pds-a/reauthorize", [
    "revision",
    "policyGeneration",
    "receiptId",
  ]);
  assert.equal(reauthorization.policyGeneration, "2");
  await submit("/admin/pds/pds-a/reauthorize", {
    csrf: extractHiddenInput(detail, "csrf"),
    ...reauthorization,
  });

  assert.equal(await listed(), null);
  assert.equal((await xrpc("getPdsPolicy?hostId=pds-a")).authorized, true);
  assert.doesNotMatch(await page("/admin"), /policy-change-banner/);
  assert.equal(
    sectionByTestId(await page("/admin/pds/pds-a"), "policy-change-card"),
    null,
  );
});

test("policy steps record a first policy, resolve a pending successor first, and skip a retired host", async (t) => {
  const { xrpc, policyAction, stage, associate, page, submit, retarget } =
    await createPolicyHarness(t);

  // A staged host's first policy can be recorded before its first check.
  await stage("pds-b");
  let detail = await page("/admin/pds/pds-b");
  assert.equal((await xrpc("getPdsPolicy?hostId=pds-b")).current, null);
  await submit("/admin/pds/pds-b/policy", {
    csrf: extractHiddenInput(detail, "csrf"),
    ...formFields(detail, "/admin/pds/pds-b/policy", [
      "revision",
      "expectedGeneration",
      "fingerprint",
    ]),
  });
  assert.equal((await xrpc("getPdsPolicy?hostId=pds-b")).current.generation, 1);
  await associate("pds-b");

  // A pending successor blocks the transition: withdraw it first.
  await stage("pds-a");
  await associate("pds-a");
  await xrpc("stagePdsHost", {
    host: {
      hostId: "pds-a",
      serviceDid: "did:web:pds-a.example",
      publicUrl: "https://pds-a.example",
      internalUrl: "https://pds-a.internal.example",
      order: 10,
      stagedIncomingMigration: true,
    },
    credentials: {},
    expectedRevision: 1,
    idempotencyKey: "successor-pds-a",
  });
  retarget("https://pds-a.example", ["192.0.2.99"]);
  assert.equal(await policyAction("pds-a"), "resolve-successor");
  detail = await page("/admin/pds/pds-a");
  let card = sectionByTestId(detail, "policy-change-card");
  assert.match(card, /data-testid="policy-successor-step"/);
  assert.doesNotMatch(card, /action="\/admin\/pds\/pds-a\/policy"/);
  await submit("/admin/pds/pds-a/withdraw", {
    csrf: extractHiddenInput(detail, "csrf"),
    ...formFields(card, "/admin/pds/pds-a/withdraw", ["revision"]),
  });
  assert.equal(await policyAction("pds-a"), "advance");

  // A retired host is never asked to act on its policy. Lifecycle commands run
  // only once registry serving is active.
  await xrpc("activateAuthority", {
    expectedGeneration: 1,
    commandKey: "activate",
  });
  const retiring = (await xrpc("listPdsHosts")).hosts.find(
    (host) => host.hostId === "pds-b",
  );
  await xrpc("transitionPdsLifecycle", {
    hostId: "pds-b",
    command: "retire",
    revision: 1,
    expectedLifecycleVersion: retiring.lifecycleVersion,
    commandKey: "retire-pds-b",
  });
  retarget("https://pds-b.example", ["192.0.2.98"]);
  assert.equal(await policyAction("pds-b"), null);
  detail = await page("/admin/pds/pds-b");
  assert.equal(sectionByTestId(detail, "policy-change-card"), null);
  assert.doesNotMatch(detail, /data-testid="health-policy-refused"/);
  assert.doesNotMatch(await page("/admin"), /pds-policy-badge-pds-b/);
});

test("full PDS onboarding, activation, successor staging, lifecycle, and keyring rewrap via structured UI and XRPC", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");

  // 1. Open "Add PDS" form.
  const newFormRes = await fetch(`${origin}/admin/pds/new`, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(newFormRes.status, 200);
  const newFormHtml = await newFormRes.text();
  const csrf = extractHiddenInput(newFormHtml, "csrf");
  const suggestedToken = extractHiddenInput(newFormHtml, "inboundToken");
  assert.ok(suggestedToken.length >= 32, "inbound token suggestion generated");

  // 2. Stage pds-a through structured form (never echoes secrets!).
  const secretPw = "pds-a-outbound-super-secret";
  const stageRes = await fetch(`${origin}/admin/pds/stage`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({
      csrf,
      expectedRevision: "0",
      hostId: "pds-a",
      serviceDid: "did:web:pds-a.example",
      publicUrl: "https://pds-a.example",
      internalUrl: "https://pds-a.internal.example",
      order: "10",
      outboundPassword: secretPw,
      inboundToken: suggestedToken,
    }),
    redirect: "manual",
  });
  assert.equal(stageRes.status, 303);
  assert.match(stageRes.headers.get("location"), /^\/admin\/pds\/pds-a\?/);

  // 3. Fleet overview lists pds-a; detail view never echoes credentials.
  const overviewHtml = await (
    await fetch(`${origin}/admin`, { headers: { cookie: cookieHeader(jar) } })
  ).text();
  assert.match(overviewHtml, /pds-a/);
  assert.doesNotMatch(overviewHtml, new RegExp(secretPw));
  assert.doesNotMatch(overviewHtml, new RegExp(suggestedToken));

  const detailBeforeCheck = await (
    await fetch(`${origin}/admin/pds/pds-a`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  assert.doesNotMatch(detailBeforeCheck, new RegExp(secretPw));
  assert.doesNotMatch(detailBeforeCheck, new RegExp(suggestedToken));

  // 4. Run outbound check via UI form.
  const checkRes = await fetch(`${origin}/admin/pds/pds-a/check`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, expectedRevision: "1" }),
    redirect: "manual",
  });
  assert.equal(checkRes.status, 303);
  assert.match(checkRes.headers.get("location"), /notice=Outbound/);

  const detailAfterCheck = await (
    await fetch(`${origin}/admin/pds/pds-a`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  const receiptId = extractHiddenInput(detailAfterCheck, "receiptId");
  assert.ok(receiptId, "detail page surfaces receiptId for attestation");

  // 5. Attest and associate via UI forms.
  const attestRes = await fetch(`${origin}/admin/pds/pds-a/attest`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({
      csrf,
      revision: "1",
      receiptId,
      emptyStock: "true",
      manifestApplied: "true",
      callbackCredentialApplied: "true",
      restartedBeforeCheck: "true",
    }),
    redirect: "manual",
  });
  assert.equal(attestRes.status, 303);
  assert.match(attestRes.headers.get("location"), /notice=Attestation/);

  const detailAfterAttest = await (
    await fetch(`${origin}/admin/pds/pds-a`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  const attestationId = extractHiddenInput(detailAfterAttest, "attestationId");
  assert.ok(attestationId);

  const assocRes = await fetch(`${origin}/admin/pds/pds-a/associate`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, revision: "1", attestationId }),
    redirect: "manual",
  });
  assert.equal(assocRes.status, 303);
  assert.match(assocRes.headers.get("location"), /notice=Associated/);

  // 6. Activate authority via UI form.
  const activateRes = await fetch(`${origin}/admin/authority/activate`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, expectedGeneration: "1" }),
    redirect: "manual",
  });
  assert.equal(activateRes.status, 303);

  const phaseJson = await (
    await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.getAuthorityPhase`,
      { headers: { cookie: cookieHeader(jar) } },
    )
  ).json();
  assert.deepEqual(phaseJson, { phase: "registry-serving", generation: 2 });

  // 7. Stage a successor revision (enabling stagedIncomingMigration without re-entering secrets) and withdraw it.
  const succRes = await fetch(`${origin}/admin/pds/pds-a/stage`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({
      csrf,
      expectedRevision: "1",
      serviceDid: "did:web:pds-a.example",
      publicUrl: "https://pds-a.example",
      internalUrl: "https://pds-a.internal.example",
      order: "10",
      stagedIncomingMigration: "true",
    }),
    redirect: "manual",
  });
  assert.equal(succRes.status, 303);
  assert.match(succRes.headers.get("location"), /notice=Staged%20revision%202/);

  const withdrawRes = await fetch(`${origin}/admin/pds/pds-a/withdraw`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, revision: "2" }),
    redirect: "manual",
  });
  assert.equal(withdrawRes.status, 303);
  assert.match(withdrawRes.headers.get("location"), /notice=Withdrew/);

  // 8. Public trust and keyring rewrap via XRPC & UI.
  const trustRes = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.getPublicTrust`,
    { headers: { cookie: cookieHeader(jar) } },
  );
  assert.equal(trustRes.status, 200);
  assert.equal((await trustRes.json()).issuer, "https://entryway.example");

  const rewrapRes = await fetch(`${origin}/admin/authority/rewrap`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, activeKeyId: "key-1" }),
    redirect: "manual",
  });
  assert.equal(rewrapRes.status, 303);
  assert.match(rewrapRes.headers.get("location"), /notice=Keyring%20rewrap/);
});

test("admin interface manages trusted OAuth clients and runtime settings via UI and XRPC", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");
  const clientA = "https://partner-a.example.org/client-metadata.json";
  const clientB = "https://partner-b.example.org/client-metadata.json";

  // 1. UI page loads empty state.
  const initialPage = await fetch(`${origin}/admin/clients`, {
    headers: { cookie: cookieHeader(jar) },
  });
  assert.equal(initialPage.status, 200);
  const initialHtml = await initialPage.text();
  const csrf = extractHiddenInput(initialHtml, "csrf");
  assert.ok(csrf, "clients page includes csrf token");
  assert.match(initialHtml, /Whitelist OAuth Client/);
  assert.match(initialHtml, /No OAuth clients have been whitelisted yet/);

  // 2. Add client via UI form.
  const addUiRes = await fetch(`${origin}/admin/clients/add`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, clientId: clientA }),
    redirect: "manual",
  });
  assert.equal(addUiRes.status, 303);
  assert.match(
    addUiRes.headers.get("location"),
    /\/admin\/clients\?notice=Whitelisted/,
  );

  // 3. Add second client and update runtime settings via XRPC.
  const addXrpc = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.addTrustedClient`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(jar),
        "x-admin-csrf": csrf,
      },
      body: JSON.stringify({ clientId: clientB }),
    },
  );
  assert.equal(addXrpc.status, 200);
  assert.equal((await addXrpc.json()).client.clientId, clientB);

  const listRes = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.listTrustedClients`,
    { headers: { cookie: cookieHeader(jar) } },
  );
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    (await listRes.json()).clients.map((c) => c.clientId),
    [clientA, clientB],
  );

  // Invalid URL rejected with 400.
  const badAdd = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.addTrustedClient`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(jar),
        "x-admin-csrf": csrf,
      },
      body: JSON.stringify({ clientId: "http://insecure.example/meta.json" }),
    },
  );
  assert.equal(badAdd.status, 400);

  // Update & read runtime settings via XRPC.
  const updateRes = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(jar),
        "x-admin-csrf": csrf,
      },
      body: JSON.stringify({
        settings: {
          previewRoutesEnabled: true,
          emailTemplateAllowedDomains: ["partner-a.example.org"],
        },
      }),
    },
  );
  assert.equal(updateRes.status, 200);
  const settingsRes = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.getRuntimeSettings`,
    { headers: { cookie: cookieHeader(jar) } },
  );
  assert.equal(settingsRes.status, 200);
  const settingsJson = await settingsRes.json();
  assert.equal(settingsJson.settings.length, 2);

  // 4. UI page shows both clients and settings; remove via UI form.
  const updatedHtml = await (
    await fetch(`${origin}/admin/clients`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  assert.ok(updatedHtml.includes(clientA));
  assert.match(updatedHtml, /previewRoutesEnabled/);

  // The default signup handle mode accepts only the three known modes, through
  // both the XRPC procedure and the Admin form.
  const settingsRequest = (settings) =>
    fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(jar),
          "x-admin-csrf": csrf,
        },
        body: JSON.stringify({ settings }),
      },
    );
  assert.equal(
    (await settingsRequest({ defaultHandleMode: "Random" })).status,
    400,
  );
  assert.equal((await settingsRequest({ defaultHandleMode: 3 })).status, 400);
  assert.equal(
    (await settingsRequest({ defaultHandleMode: "picker" })).status,
    200,
  );
  const handleModeForm = (mode) =>
    fetch(`${origin}/admin/clients/handle-mode`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrf, mode }),
      redirect: "manual",
    });
  const rejectedMode = await handleModeForm("everyone");
  assert.equal(rejectedMode.status, 303);
  assert.match(rejectedMode.headers.get("location"), /[?&]error=/);
  const acceptedMode = await handleModeForm("random");
  assert.equal(acceptedMode.status, 303);
  assert.match(acceptedMode.headers.get("location"), /[?&]notice=/);
  const modeHtml = await (
    await fetch(`${origin}/admin/clients`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  assert.match(modeHtml, /default-handle-mode-status[^>]*>\s*random\s*</);
  assert.match(modeHtml, /<option value="random"[^>]*selected/);

  const removeUiRes = await fetch(`${origin}/admin/clients/remove`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, clientId: clientA }),
    redirect: "manual",
  });
  assert.equal(removeUiRes.status, 303);
  assert.match(
    removeUiRes.headers.get("location"),
    /\/admin\/clients\?notice=Removed/,
  );

  // 5. Remove via XRPC.
  const removeXrpc = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.removeTrustedClient`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(jar),
        "x-admin-csrf": csrf,
      },
      body: JSON.stringify({ clientId: clientB }),
    },
  );
  assert.equal(removeXrpc.status, 200);
  assert.deepEqual(
    (
      await (
        await fetch(
          `${origin}/xrpc/org.hypercerts.entryway.admin.listTrustedClients`,
          { headers: { cookie: cookieHeader(jar) } },
        )
      ).json()
    ).clients,
    [],
  );
});

test("Resend webhook secret is set through its own form and procedure and is never readable back", async (t) => {
  const { origin, loginAs, db } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");
  const secret = `whsec_${randomBytes(24).toString("base64")}`;
  const replacement = `whsec_${randomBytes(32).toString("base64")}`;
  const headers = (csrf) => ({
    "content-type": "application/json",
    cookie: cookieHeader(jar),
    "x-admin-csrf": csrf,
  });
  const xrpc = (name) => `${origin}/xrpc/org.hypercerts.entryway.admin.${name}`;

  const pageHtml = await (
    await fetch(`${origin}/admin/clients`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  const csrf = extractHiddenInput(pageHtml, "csrf");
  assert.match(pageHtml, /Resend Email Event Logs/);
  assert.match(pageHtml, /Not configured/);

  // Enabling without a stored secret is refused; the generic settings
  // procedure has no way to reach the secret.
  const early = await fetch(xrpc("setResendWebhook"), {
    method: "POST",
    headers: headers(csrf),
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(early.status, 400);

  // A malformed secret is rejected without being repeated.
  const malformed = "whsec_not base64 at all";
  const rejected = await fetch(xrpc("setResendWebhook"), {
    method: "POST",
    headers: headers(csrf),
    body: JSON.stringify({ enabled: true, secret: malformed }),
  });
  assert.equal(rejected.status, 400);
  assert.ok(!(await rejected.text()).includes(malformed));

  // Saving through the form stores it and redirects without echoing it.
  const saved = await fetch(`${origin}/admin/clients/resend-webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf, secret, enabled: "true" }),
    redirect: "manual",
  });
  assert.equal(saved.status, 303);
  const location = saved.headers.get("location");
  assert.match(location, /\/admin\/clients\?notice=Saved/);
  assert.ok(!decodeURIComponent(location).includes(secret));

  const read = await fetch(xrpc("getRuntimeSettings"), {
    headers: { cookie: cookieHeader(jar) },
  });
  const readText = await read.text();
  assert.deepEqual(JSON.parse(readText).resendWebhook, {
    enabled: true,
    configured: true,
  });
  assert.ok(!readText.includes(secret));
  assert.deepEqual(JSON.parse(readText).settings, []);

  const html = await (
    await fetch(`${origin}/admin/clients`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  assert.match(html, /Enabled, signing secret stored/);
  assert.ok(!html.includes(secret));

  // Disabling without a secret keeps the stored one; replacing re-seals it.
  const disabled = await fetch(xrpc("setResendWebhook"), {
    method: "POST",
    headers: headers(csrf),
    body: JSON.stringify({ enabled: false }),
  });
  assert.deepEqual(await disabled.json(), { enabled: false, configured: true });
  const replaced = await fetch(xrpc("setResendWebhook"), {
    method: "POST",
    headers: headers(csrf),
    body: JSON.stringify({ enabled: true, secret: replacement }),
  });
  const replacedText = await replaced.text();
  assert.deepEqual(JSON.parse(replacedText), {
    enabled: true,
    configured: true,
  });
  assert.ok(!replacedText.includes(replacement));

  // The stored row holds only the sealed envelope.
  const rows = await db.read("resend_webhook_settings");
  assert.equal(rows.length, 1);
  assert.ok(
    !JSON.stringify(rows).includes(secret) &&
      !JSON.stringify(rows).includes(replacement),
  );
});

test("admin interface validates and applies the sign-in code policy", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");
  const read = async (path) =>
    await fetch(`${origin}${path}`, { headers: { cookie: cookieHeader(jar) } });
  const html = await (await read("/admin/clients")).text();
  const csrf = extractHiddenInput(html, "csrf");
  assert.match(html, /data-testid="otp-policy-status"[^>]*>\s*8\s+digits/);

  const update = (settings) =>
    fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(jar),
          "x-admin-csrf": csrf,
        },
        body: JSON.stringify({ settings }),
      },
    );
  const stored = async () =>
    Object.fromEntries(
      (
        await (
          await read("/xrpc/org.hypercerts.entryway.admin.getRuntimeSettings")
        ).json()
      ).settings.map(({ key, value }) => [key, value]),
    );

  for (const settings of [
    { otpLength: 3 },
    { otpLength: 13 },
    { otpLength: 6.5 },
    { otpLength: "8" },
    { otpCharset: "hex" },
    { otpLength: 6, otpCharset: "hex" },
  ]) {
    const response = await update(settings);
    assert.equal(response.status, 400, JSON.stringify(settings));
    assert.equal((await response.json()).error, "InvalidRequest");
  }
  assert.deepEqual(await stored(), {}, "a rejected update stores nothing");

  assert.equal(
    (await update({ otpLength: 12, otpCharset: "alphanumeric" })).status,
    200,
  );
  assert.deepEqual(await stored(), {
    otpLength: 12,
    otpCharset: "alphanumeric",
  });

  const uiUpdate = (fields) =>
    fetch(`${origin}/admin/clients/otp-policy`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrf, ...fields }),
      redirect: "manual",
    });
  const rejected = await uiUpdate({ otpLength: "3", otpCharset: "numeric" });
  assert.equal(rejected.status, 303);
  assert.match(rejected.headers.get("location"), /[?&]error=/);
  assert.equal((await stored()).otpLength, 12);

  const accepted = await uiUpdate({ otpLength: "6", otpCharset: "numeric" });
  assert.equal(accepted.status, 303);
  assert.match(accepted.headers.get("location"), /[?&]notice=/);
  assert.deepEqual(await stored(), { otpLength: 6, otpCharset: "numeric" });
  const updated = await (await read("/admin/clients")).text();
  assert.match(updated, /data-testid="otp-policy-status"[^>]*>\s*6\s+digits/);
  assert.match(updated, /<option value="numeric" selected/);
});

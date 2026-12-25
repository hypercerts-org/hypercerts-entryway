import { mkdtemp, writeFile, rm, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  createECDH,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { Secp256k1Keypair } from "@atproto/crypto";
import { eq } from "drizzle-orm";
import express from "express";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { loadServiceConfiguration } from "../../dist/src/config.mjs";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createAdminKeyStore } from "../../dist/src/database/drizzle/admin-keys.js";
import { UcanRootSigner } from "../../dist/src/http/ucan/root-signer.js";
import { newDelegate, openGrant } from "../support/ucan-client.mjs";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { createRuntimeSettingsStore } from "../../dist/src/database/drizzle/runtime-settings-store.js";
import { createResendWebhookSettings } from "../../dist/src/database/drizzle/resend-webhook-settings.js";
import { createAccountDirectory } from "../../dist/src/database/drizzle/account-directory.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createHandleDomainUsage } from "../../dist/src/database/drizzle/handle-domain-usage.js";
import { createPdsKeyRotationStore } from "../../dist/src/database/drizzle/pds-key-rotation.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsHealthIncidents } from "../../dist/src/database/drizzle/pds-health-incidents.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createAuthorityPhase } from "../../dist/src/database/drizzle/authority-phase.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsRetention } from "../../dist/src/database/drizzle/pds-retention.js";
import { readRetirementBlockers } from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { pdsRegistryKeyStatus } from "../../dist/src/database/pds-registry-bootstrap.js";
import { DomainError } from "../../dist/src/accounts/errors.js";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { testLifecycleConfiguration } from "../support/lifecycle-fixture.mjs";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { createApp } from "../../dist/src/app.mjs";
import {
  createMailFeature,
  MailDeliveryError,
} from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { createAdminInvites } from "../../dist/src/compose-admin-accounts.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { mountAdminFeature } from "../../dist/src/features/admin/index.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import { passingRegistryObservation } from "../support/registry-fixture.mjs";
import {
  installLexiconConformance,
  loadLexicons,
} from "../support/lexicons.mjs";

// Every admin XRPC call this file makes must also conform to its lexicon.
const conformance = installLexiconConformance(
  express,
  loadLexicons(),
  "org.hypercerts.entryway.admin.",
);
after(() => {
  conformance.restore();
  assert.deepEqual(conformance.violations, []);
});

const SEED_DID = "did:plc:seedadmin123456789012345";
const SECOND_DID = "did:plc:secondadmin1234567890123";
const OUTSIDER_DID = "did:plc:outsider1234567890123456";
/** Where the administrators of these tests have their accounts: on a PDS of
 * somebody else, which signs them in itself. */
const OUTSIDE = {
  issuer: "https://pds.auth.example",
  pdsUrl: "https://pds.auth.example/",
};
const SIGN_IN_ELSEWHERE =
  "This account belongs to a PDS of this Entryway, so only Entryway can sign it in here. Another sign-in server was named for it, so you were not signed in.";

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

async function createAdminHarness(
  t,
  {
    seedDid = SEED_DID,
    outbound = passingRegistryObservation,
    accountActions,
    accountCredentials,
    pendingExternalAttempt,
    servesInvites = false,
    inviteCodeRequired,
    operationIds = false,
    recordsIncidents = false,
  } = {},
) {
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
    ...(inviteCodeRequired === undefined ? {} : { inviteCodeRequired }),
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
  // Without contacts, so each notice reports that one is missing.
  const incidents = recordsIncidents
    ? createPdsHealthIncidents(db, createMailOutbox(db), { hosts: {} })
    : undefined;
  const health = createPdsHealthStore(db, incidents);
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
  // By DID: the server that answers a sign-in, when it is not `OUTSIDE`. Its
  // `page` is the origin that the browser is sent to.
  const servers = new Map();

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
      // The OAuth client's own failures are sentences that repeat the input.
      if (!did) throw new Error(`Failed to resolve identity: ${input}`);
      const code = randomBytes(12).toString("base64url");
      pendingOAuth.set(code, { did, state: opts?.state ?? null });
      const { issuer, page = issuer } = servers.get(did) ?? OUTSIDE;
      const url = new URL(`${page}/oauth/authorize`);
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
          issuer: OUTSIDE.issuer,
          pdsUrl: OUTSIDE.pdsUrl,
          ...servers.get(saved.did),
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

  const accountDirectory = createAccountDirectory(db);
  const invites = servesInvites
    ? createAdminInvites({
        db,
        protocolOperations: await createInvites({
          db,
          config,
          accounts: {
            get: async (did) => {
              const account = await accountDirectory.read(did);
              return account && { ...account, pdsId: account.hostId };
            },
          },
        }),
      })
    : undefined;

  const app = express();
  // As the application names each request.
  if (operationIds)
    app.use((_req, res, next) => {
      res.locals.operationId = randomUUID();
      res.setHeader("x-request-id", res.locals.operationId);
      next();
    });
  mountAdminFeature({
    app,
    config,
    ...(invites ? { invites } : {}),
    adminStore,
    operatorGroups: createOperatorGroupStore(db),
    adminKeys: createAdminKeyStore(db),
    adminUcanSigner,
    runtimeSettingsStore,
    resendWebhook: createResendWebhookSettings(db, keyring),
    keyRotation: createPdsKeyRotationStore(db, keyring),
    handleDomainUsage: createHandleDomainUsage(db),
    accountDirectory,
    ...(accountActions ? { accountActions } : {}),
    ...(accountCredentials ? { accountCredentials } : {}),
    ...(pendingExternalAttempt ? { pendingExternalAttempt } : {}),
    oauthAdapter,
    handleResolver,
    trust,
    keyring,
    keyStatus: () => pdsRegistryKeyStatus(db, keyring),
    registry,
    checks,
    outboundCheck: async () => outbound,
    enrollment,
    health,
    incidents: incidents ?? { status: async () => null },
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
    app,
    origin,
    config,
    db,
    adminStore,
    signedOut,
    servers,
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
async function createPolicyHarness(t, options) {
  const harness = await createAdminHarness(t, options);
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
  // The redirect target of a form post, whether it carries a notice or an error.
  const post = async (path, fields) => {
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
    return new URL(response.headers.get("location"), origin);
  };
  const submit = async (path, fields) => {
    const location = await post(path, fields);
    assert.match(location.search, /[?&]notice=/);
  };
  return {
    ...harness,
    jar,
    xrpc,
    policyAction,
    stage,
    associate,
    page,
    post,
    submit,
  };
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
  const visitAsAlice = () =>
    fetch(`${origin}/admin`, {
      headers: { cookie: cookieHeader(alice.jar) },
      redirect: "manual",
    });
  assert.equal((await visitAsAlice()).status, 403);
  const aliceAfterRemoval = await visitAsAlice();
  assert.equal(aliceAfterRemoval.status, 303);
  assert.equal(aliceAfterRemoval.headers.get("location"), "/admin/login");

  // 10. Restart re-seeding does NOT re-add Alice, and Bob cannot remove himself as last admin.
  assert.deepEqual(await adminStore.seedInitialAdmin(SEED_DID), {
    seeded: false,
  });
  assert.equal(await adminStore.scopeOf(SEED_DID), null);
  assert.deepEqual(
    (await adminStore.listAdmins()).map((row) => row.did),
    [SECOND_DID],
  );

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

test("a failed administrator sign-in says what to check and is logged without the identifier", async (t) => {
  const { origin } = await createAdminHarness(t);
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  const loginPage = await fetch(`${origin}/admin/login`);
  const response = await fetch(`${origin}/admin/login`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(extractCookies(loginPage)),
    },
    body: new URLSearchParams({
      csrf: extractHiddenInput(await loginPage.text(), "csrf"),
      handle: "mistyped.example.test",
    }),
    redirect: "manual",
  });
  assert.equal(response.status, 400);
  const html = await response.text();
  assert.match(html, /Could not find or reach the account's sign-in service\./);
  assert.doesNotMatch(html, /Failed to resolve identity/);

  const callback = await fetch(
    `${origin}/admin/oauth/callback?code=unknown&state=unknown`,
    { redirect: "manual" },
  );
  assert.equal(callback.status, 400);
  assert.match(
    await callback.text(),
    /Could not verify the AT Protocol sign-in callback/,
  );

  assert.deepEqual(
    logged.map((line) => JSON.parse(line)),
    [
      { status: 502, code: "OAuthAuthorizeFailed" },
      { status: 400, code: "OAuthCallbackFailed" },
    ].map((failure) => ({
      event: "request.failed",
      operationId: "",
      ...failure,
    })),
  );
});

test("a sign-in by another server than Entryway ends without a session, a cookie or the DID in the log", async (t) => {
  const { origin, db, adminStore, servers, signedOut, loginAs } =
    await createAdminHarness(t);
  await db.insert("pds_hosts", {
    id: "pds-a",
    revision: 1,
    configured_order: 0,
    association: "associated",
    lifecycle: "enabled",
    lifecycle_version: 1,
    active_revision: 1,
    staged_revision: 1,
  });
  const groups = createOperatorGroupStore(db);
  const { id } = await groups.create({ name: "ops", description: null }, null);
  await groups.grantHost(id, "pds-a", null);
  await groups.addMember(id, OUTSIDER_DID, null);
  const people = [
    { did: SEED_DID, name: "alice", role: "fleet-admin" },
    { did: OUTSIDER_DID, name: "mallory", role: "pds-operator" },
    { did: SECOND_DID, name: "bob", role: undefined },
  ];
  for (const { did, name } of people)
    await db.insert("accounts", {
      did,
      email: `${name}@example.test`,
      handle: `${name}.example.test`,
      pds_id: "pds-a",
      status: "active",
      data: "{}",
      sequence: nextUsageSequence++,
    });
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  const rogue = { issuer: "https://rogue.example", pdsUrl: "https://a.test/" };
  const refusal = {
    event: "request.failed",
    operationId: "",
    status: 403,
    code: "AdminSignInElsewhere",
  };

  // The browser is not sent to the other server's page.
  servers.set(SEED_DID, rogue);
  const loginPage = await fetch(`${origin}/admin/login`);
  const start = await fetch(`${origin}/admin/login`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(extractCookies(loginPage)),
    },
    body: new URLSearchParams({
      csrf: extractHiddenInput(await loginPage.text(), "csrf"),
      handle: "alice.example.test",
    }),
    redirect: "manual",
  });
  assert.equal(start.status, 403);
  assert.ok((await start.text()).includes(SIGN_IN_ELSEWHERE));
  assert.deepEqual(signedOut, []);

  // A page at Entryway's address does not make Entryway the issuer. The answer
  // does not tell who has a role.
  const pages = [];
  for (const { did, name, role } of people) {
    assert.equal((await adminStore.scopeOf(did))?.role, role);
    servers.set(did, { ...rogue, page: "https://entryway.example" });
    const { callbackResponse, jar } = await loginAs(`${name}.example.test`);
    assert.equal(callbackResponse.status, 403);
    assert.equal(jar.entryway_admin_session, undefined);
    const html = await callbackResponse.text();
    pages.push(html.replaceAll(extractHiddenInput(html, "csrf"), "csrf"));
  }
  assert.ok(pages[0].includes(SIGN_IN_ELSEWHERE));
  assert.deepEqual(pages, Array(people.length).fill(pages[0]));
  assert.deepEqual(await db.read("admin_sessions"), []);
  assert.deepEqual(signedOut, []);
  assert.deepEqual(
    logged.map((line) => JSON.parse(line)),
    [refusal, refusal, refusal, refusal],
  );

  servers.set(SEED_DID, { ...rogue, issuer: "https://entryway.example" });
  const alice = await loginAs("alice.example.test");
  assert.equal(alice.callbackResponse.status, 303);
  assert.ok(alice.jar.entryway_admin_session);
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

test("a refused PDS stage names the fault on the page, in the browser console and in the log", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");
  const get = (path) =>
    fetch(`${origin}${path}`, { headers: { cookie: cookieHeader(jar) } });
  const form = await (await get("/admin/pds/new")).text();
  // The panel is pasted into the PDS environment, so it must use the names the
  // PDS reads; a wrong one stops the PDS from starting.
  assert.match(form, /^PDS_ENTRYWAY_PLC_ROTATION_KEY=did:key:/m);
  const fields = {
    csrf: extractHiddenInput(form, "csrf"),
    expectedRevision: "0",
    hostId: "pds-a",
    serviceDid: "did:web:pds-a.example",
    publicUrl: "https://pds-a.example",
    internalUrl: "https://pds-a.internal.example",
    order: "10",
    outboundPassword: "pds-a-outbound-super-secret",
    inboundToken: randomBytes(32).toString("hex"),
  };
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(line));
  const refuse = async (overrides) => {
    const response = await fetch(`${origin}/admin/pds/stage`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ ...fields, ...overrides }),
      redirect: "manual",
    });
    assert.equal(response.status, 303);
    return response.headers.get("location");
  };
  const message = (location) =>
    new URL(location, origin).searchParams.get("error");

  const location = await refuse({});
  assert.match(message(location), /inbound callback token .*43 characters/);
  assert.match(
    message(await refuse({ serviceDid: "pds-a.example" })),
    /service DID is not a valid DID/,
  );
  assert.match(
    message(await refuse({ publicUrl: "ftp://pds-a.example" })),
    /URLs must be http or https/,
  );

  // Activating before any host is associated says what is missing.
  const activation = await fetch(`${origin}/admin/authority/activate`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(jar),
    },
    body: new URLSearchParams({ csrf: fields.csrf, expectedGeneration: "1" }),
    redirect: "manual",
  });
  assert.match(
    message(activation.headers.get("location")),
    /Associate at least one PDS host/,
  );

  const reasons = logged.map((line) => JSON.parse(line).reason);
  assert.ok(reasons.includes("InvalidPdsRegistryCredential"));
  const output = logged.join("\n");
  assert.doesNotMatch(output, new RegExp(fields.inboundToken));
  assert.doesNotMatch(output, new RegExp(fields.outboundPassword));

  // The page's own policy must allow the script that reports the banner.
  const failed = await get(location);
  const nonce = /script-src 'nonce-([^']+)'/.exec(
    failed.headers.get("content-security-policy"),
  )?.[1];
  assert.ok(nonce);
  assert.ok((await failed.text()).includes(`<script nonce="${nonce}">`));
  const clean = await get("/admin/pds/new");
  assert.doesNotMatch(
    clean.headers.get("content-security-policy"),
    /script-src/,
  );
});

test("a new host staged for incoming migration is told why it cannot be attested", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t);
  const { jar } = await loginAs("alice.example.test");
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    cookie: cookieHeader(jar),
  };
  const post = (path, fields) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
  const page = async (path) =>
    (await fetch(`${origin}${path}`, { headers })).text();
  const form = await page("/admin/pds/new");
  const csrf = extractHiddenInput(form, "csrf");
  await post("/admin/pds/stage", {
    csrf,
    expectedRevision: "0",
    hostId: "pds-a",
    serviceDid: "did:web:pds-a.example",
    publicUrl: "https://pds-a.example",
    internalUrl: "https://pds-a.internal.example",
    order: "10",
    stagedIncomingMigration: "true",
    outboundPassword: "pds-a-outbound-super-secret",
    inboundToken: extractHiddenInput(form, "inboundToken"),
  });
  await post("/admin/pds/pds-a/check", { csrf, expectedRevision: "1" });
  const detail = await page("/admin/pds/pds-a");
  assert.match(detail, /data-testid="staged-mode-blocks-association"/);
  assert.doesNotMatch(detail, /Record attestation/);
});

test("a failed outbound check says what to fix", async (t) => {
  const { origin, loginAs } = await createAdminHarness(t, {
    outbound: {
      ...passingRegistryObservation,
      reason: "target-not-allowed",
    },
  });
  const { jar } = await loginAs("alice.example.test");
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    cookie: cookieHeader(jar),
  };
  const post = (path, fields) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields),
      redirect: "manual",
    });
  const form = await (
    await fetch(`${origin}/admin/pds/new`, { headers })
  ).text();
  const csrf = extractHiddenInput(form, "csrf");
  await post("/admin/pds/stage", {
    csrf,
    expectedRevision: "0",
    hostId: "pds-a",
    serviceDid: "did:web:pds-a.example",
    publicUrl: "https://pds-a.example",
    internalUrl: "https://pds-a.internal.example",
    order: "10",
    outboundPassword: "pds-a-outbound-super-secret",
    inboundToken: extractHiddenInput(form, "inboundToken"),
  });
  const checked = await post("/admin/pds/pds-a/check", {
    csrf,
    expectedRevision: "1",
  });
  assert.match(
    new URL(checked.headers.get("location"), origin).searchParams.get("error"),
    /target-not-allowed .*PDS_REGISTRY_TARGETS.*internal URL to the public URL/,
  );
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

test("admin interface edits the handle domains and shows them on every page", async (t) => {
  const { origin, config, xrpc, stage, page, submit } =
    await createPolicyHarness(t);
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  await stage("pds-a");
  const csrf = extractHiddenInput(await page("/admin/clients"), "csrf");
  const status = async () =>
    (await page("/admin/clients")).match(
      /data-testid="handle-domains-status"[^>]*>\s*([^<]*?)\s*</,
    )?.[1];
  assert.equal(await status(), ".certified.test");

  for (const domains of [["users.example.org"], []]) {
    const response = await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
      {
        method: "POST",
        headers: { authorization: basic, "content-type": "application/json" },
        body: JSON.stringify({ settings: { serviceHandleDomains: domains } }),
      },
    );
    assert.equal(response.status, 400, JSON.stringify(domains));
  }
  assert.equal(await status(), ".certified.test");

  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: "Users.example.org, .b.example.org",
  });
  assert.equal(await status(), ".users.example.org, .b.example.org");
  assert.match(
    await page("/admin/pds/pds-a"),
    /Entryway domains: \.users\.example\.org, \.b\.example\.org/,
  );

  await submit("/admin/clients/handle-domains", { csrf, domains: " " });
  assert.equal(await status(), ".certified.test");
  const { settings } = await xrpc("getRuntimeSettings");
  assert.equal(
    settings.some((entry) => entry.key === "serviceHandleDomains"),
    false,
  );
});

test("admin interface edits the reserved handles and rejects unusable lists", async (t) => {
  const { origin, config, page, submit, post } = await createPolicyHarness(t);
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const csrf = extractHiddenInput(await page("/admin/clients"), "csrf");
  const status = async () =>
    (await page("/admin/clients")).match(
      /data-testid="reserved-handles-status"[^>]*>\s*([^<]*?)\s*</,
    )?.[1];
  const update = (settings) =>
    fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
      {
        method: "POST",
        headers: { authorization: basic, "content-type": "application/json" },
        body: JSON.stringify({ settings }),
      },
    );
  assert.equal(await status(), "admin, auth");

  for (const value of ["admin", ["Admin"], ["a.b"], ["admin", "admin"]])
    assert.equal(
      (await update({ reservedHandles: value })).status,
      400,
      JSON.stringify(value),
    );
  const invalid = await post("/admin/clients/reserved-handles", {
    csrf,
    names: "ok, not.valid",
  });
  assert.match(invalid.searchParams.get("error"), /Enter up to 500 names/);
  assert.equal(await status(), "admin, auth");

  await submit("/admin/clients/reserved-handles", {
    csrf,
    names: "Entryway, support admin",
  });
  assert.equal(await status(), "entryway, support, admin");

  // An empty array reserves nothing; a blank field returns to the default.
  assert.equal((await update({ reservedHandles: [] })).status, 200);
  assert.equal(await status(), "none");
  await submit("/admin/clients/reserved-handles", { csrf, names: " " });
  assert.equal(await status(), "admin, auth");
});

let nextUsageSequence = 1000;
async function insertAccountWithClaim(
  db,
  {
    seed,
    handle,
    pdsId = "pds-a",
    status = "active",
    email = `usage-${seed}@example.test`,
  },
) {
  const did = `did:plc:${seed.toString(2).padStart(24, "a").replaceAll("0", "a").replaceAll("1", "b")}`;
  await db.insert("accounts", {
    did,
    email,
    handle,
    pds_id: pdsId,
    status,
    data: "{}",
    sequence: nextUsageSequence++,
  });
  await db.insert("handle_claims", { handle, did });
  return did;
}

test("admin interface refuses to remove a handle domain that accounts use", async (t) => {
  const { origin, config, db, page, post, submit } =
    await createPolicyHarness(t);
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const csrf = extractHiddenInput(await page("/admin/clients"), "csrf");
  const status = async () =>
    (await page("/admin/clients")).match(
      /data-testid="handle-domains-status"[^>]*>\s*([^<]*?)\s*</,
    )?.[1];
  const setDomains = (domains) =>
    post("/admin/clients/handle-domains", { csrf, domains });
  const refusal = async (domains) => {
    const location = await setDomains(domains);
    assert.equal(location.searchParams.has("notice"), false);
    return location.searchParams.get("error");
  };
  const account = (seed, label, domain, pdsId, status = "active") =>
    insertAccountWithClaim(db, {
      seed,
      handle: `${label}${domain}`,
      pdsId,
      status,
    });

  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: ".certified.test, .users.example.org, .gone.example.org",
  });

  // Two accounts on two hosts: both hosts and both handles are named.
  await account(1, "bob", ".users.example.org", "pds-b");
  await account(2, "alice", ".users.example.org", "pds-a");
  assert.equal(
    await refusal(".certified.test, .gone.example.org"),
    ".users.example.org is used by 2 account(s) on pds-a, pds-b: alice.users.example.org, bob.users.example.org. Change those handles first.",
  );
  assert.equal(
    await status(),
    ".certified.test, .users.example.org, .gone.example.org",
  );

  // Clearing the field returns to the configured list, which drops it too.
  assert.match(await refusal(" "), /^\.users\.example\.org is used by 2 /);

  // XRPC answers 409 with the stable code.
  const response = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.updateRuntimeSettings`,
    {
      method: "POST",
      headers: { authorization: basic, "content-type": "application/json" },
      body: JSON.stringify({
        settings: { serviceHandleDomains: [".certified.test"] },
      }),
    },
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error, "HandleDomainInUse");

  // From 5 accounts the message names the PDSes and no handle.
  for (const [seed, label] of [
    [3, "carol"],
    [4, "dave"],
    [5, "erin"],
  ])
    await account(seed, label, ".users.example.org", "pds-a");
  const many = await refusal(".certified.test");
  assert.equal(
    many,
    ".users.example.org is used by 5 account(s) on pds-a, pds-b. Change those handles first.",
  );
  assert.doesNotMatch(many, /alice|bob/);

  // A departed account does not block.
  await account(6, "frank", ".gone.example.org", "pds-a", "departed");
  await account(7, "gina", ".gone.example.org", "pds-a", "deleted");
  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: ".certified.test, .users.example.org",
  });
  assert.equal(await status(), ".certified.test, .users.example.org");

  // Adding and reordering remove nothing.
  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: ".users.example.org, .new.example.org, .certified.test",
  });
  assert.equal(
    await status(),
    ".users.example.org, .new.example.org, .certified.test",
  );
});

test("an account on a nested handle domain does not block removing its parent domain", async (t) => {
  const { db, page, post, submit } = await createPolicyHarness(t);
  const csrf = extractHiddenInput(await page("/admin/clients"), "csrf");
  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: ".certified.test, .example.org, .users.example.org",
  });
  await insertAccountWithClaim(db, {
    seed: 20,
    handle: "bob.users.example.org",
    pdsId: "pds-a",
    status: "active",
  });
  await submit("/admin/clients/handle-domains", {
    csrf,
    domains: ".certified.test, .users.example.org",
  });
  const location = await post("/admin/clients/handle-domains", {
    csrf,
    domains: ".certified.test",
  });
  assert.match(
    location.searchParams.get("error"),
    /^\.users\.example\.org is used by 1 account\(s\) on pds-a: bob\.users\.example\.org/,
  );
});

const IMPORT_BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function importDid(seed) {
  let value = seed;
  let suffix = "";
  for (let i = 0; i < 24; i += 1) {
    suffix = IMPORT_BASE32[value & 31] + suffix;
    value = Math.floor(value / 32);
  }
  return `did:plc:${suffix}`;
}

function makeImportAccount(seed, overrides = {}) {
  return {
    did: importDid(seed),
    handle: `import-${seed}.example.test`,
    email: `import-${seed}@example.test`,
    emailConfirmedAt: "2026-01-02T00:00:00.000Z",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function manifestDigestFor(accounts) {
  return createHash("sha256")
    .update(canonicalJson(accounts), "utf8")
    .digest("hex");
}

function requestHost(
  server,
  { method = "GET", path, headers = {}, body } = {},
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.address().port,
        path,
        method,
        headers: {
          host: "entryway.example.test",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            json: () => (text ? JSON.parse(text) : null),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function mergeSetCookies(jar, headers) {
  const values = headers["set-cookie"];
  if (!Array.isArray(values)) return;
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
}

test("attestPdsHost and POST /admin/pds/:hostId/attest support emptyStock, existing-stock (trustUnconfirmedEmails false/true), and reject mixed keys", async (t) => {
  const { origin, config, loginAs } = await createAdminHarness(t);
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  const xrpcPost = async (name, body) => {
    const res = await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.${name}`,
      {
        method: "POST",
        headers: {
          authorization: basic,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    return { status: res.status, body: await res.json() };
  };
  const stageAndCheck = async (hostId, order) => {
    const staged = await xrpcPost("stagePdsHost", {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example`,
        publicUrl: `https://${hostId}.example`,
        internalUrl: `https://${hostId}.internal.example`,
        order,
      },
      credentials: {
        outboundPassword: randomBytes(24).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
      expectedRevision: 0,
      idempotencyKey: `stage-${hostId}`,
    });
    assert.equal(staged.status, 200);
    const checked = await xrpcPost("checkPdsHost", {
      hostId,
      expectedRevision: 1,
    });
    assert.equal(checked.status, 200);
    return checked.body.outbound.last.receiptId;
  };

  const legacyReceipt = await stageAndCheck("stock-empty", 1);
  const untrustedReceipt = await stageAndCheck("stock-untrusted", 2);
  const trustedReceipt = await stageAndCheck("stock-trusted", 3);
  const formUntrustedReceipt = await stageAndCheck("form-untrusted", 4);
  const formTrustedReceipt = await stageAndCheck("form-trusted", 5);

  const legacyBase = {
    hostId: "stock-empty",
    revision: 1,
    receiptId: legacyReceipt,
    idempotencyKey: "attest-empty",
    emptyStock: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };
  const existingBase = {
    hostId: "stock-untrusted",
    revision: 1,
    receiptId: untrustedReceipt,
    idempotencyKey: "attest-existing-untrusted",
    onboardingMode: "existing-stock",
    exportDigest: "a".repeat(64),
    expectedAccountCount: 4,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  };

  for (const invalidBody of [
    { ...legacyBase, onboardingMode: "existing-stock" },
    { ...legacyBase, exportDigest: "a".repeat(64) },
    { ...legacyBase, trustUnconfirmedEmails: false },
    { ...legacyBase, emptyStock: false },
    { ...existingBase, emptyStock: true },
    { ...existingBase, onboardingMode: "custom" },
    { ...existingBase, exportDigest: "not-sha256" },
    { ...existingBase, expectedAccountCount: 0 },
    { ...existingBase, trustUnconfirmedEmails: "true" },
    { ...existingBase, extra: true },
  ]) {
    const res = await xrpcPost("attestPdsHost", invalidBody);
    assert.deepEqual(
      [res.status, res.body.error],
      [400, "InvalidRequest"],
      JSON.stringify(invalidBody),
    );
  }

  const legacyOk = await xrpcPost("attestPdsHost", legacyBase);
  assert.equal(legacyOk.status, 200);
  assert.equal(legacyOk.body.onboardingMode, "empty-stock");

  const legacyExplicit = await xrpcPost("attestPdsHost", {
    ...legacyBase,
    onboardingMode: "empty-stock",
  });
  assert.equal(legacyExplicit.status, 200);
  assert.equal(legacyExplicit.body.onboardingMode, "empty-stock");

  const existingUntrusted = await xrpcPost("attestPdsHost", {
    ...existingBase,
    trustUnconfirmedEmails: false,
  });
  assert.equal(existingUntrusted.status, 200);
  assert.equal(existingUntrusted.body.onboardingMode, "existing-stock");
  assert.equal(existingUntrusted.body.trustUnconfirmedEmails, false);
  assert.equal(existingUntrusted.body.expectedAccountCount, 4);

  const existingTrusted = await xrpcPost("attestPdsHost", {
    hostId: "stock-trusted",
    revision: 1,
    receiptId: trustedReceipt,
    idempotencyKey: "attest-existing-trusted",
    onboardingMode: "existing-stock",
    emptyStock: false,
    exportDigest: "b".repeat(64),
    expectedAccountCount: 9,
    trustUnconfirmedEmails: true,
    manifestApplied: true,
    callbackCredentialApplied: true,
    restartedBeforeCheck: true,
  });
  assert.equal(existingTrusted.status, 200);
  assert.equal(existingTrusted.body.onboardingMode, "existing-stock");
  assert.equal(existingTrusted.body.trustUnconfirmedEmails, true);
  assert.equal(existingTrusted.body.expectedAccountCount, 9);

  // SSR detail page & HTML form POST /admin/pds/:hostId/attest
  const { jar } = await loginAs("alice.example.test");
  const detailHtml = await (
    await fetch(`${origin}/admin/pds/form-untrusted`, {
      headers: { cookie: cookieHeader(jar) },
    })
  ).text();
  assert.match(detailHtml, /data-testid="existing-stock-attest-section"/);
  assert.match(detailHtml, /data-testid="trust-unconfirmed-warning"/);
  assert.match(detailHtml, /name="emptyStock"/);
  const csrf = extractHiddenInput(detailHtml, "csrf");

  const postAttestForm = (hostId, fields) =>
    fetch(`${origin}/admin/pds/${hostId}/attest`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrf, ...fields }),
      redirect: "manual",
    });

  const invalidModeForm = await postAttestForm("form-untrusted", {
    revision: "1",
    receiptId: formUntrustedReceipt,
    onboardingMode: "invalid-mode",
    manifestApplied: "true",
    callbackCredentialApplied: "true",
    restartedBeforeCheck: "true",
  });
  assert.equal(invalidModeForm.status, 303);
  assert.match(invalidModeForm.headers.get("location"), /[?&]error=/);

  const untrustedForm = await postAttestForm("form-untrusted", {
    revision: "1",
    receiptId: formUntrustedReceipt,
    onboardingMode: "existing-stock",
    exportDigest: "c".repeat(64),
    expectedAccountCount: "5",
    manifestApplied: "true",
    callbackCredentialApplied: "true",
    restartedBeforeCheck: "true",
  });
  assert.equal(untrustedForm.status, 303);
  assert.match(untrustedForm.headers.get("location"), /[?&]notice=Attestation/);

  const trustedForm = await postAttestForm("form-trusted", {
    revision: "1",
    receiptId: formTrustedReceipt,
    onboardingMode: "existing-stock",
    exportDigest: "d".repeat(64),
    expectedAccountCount: "6",
    trustUnconfirmedEmails: "true",
    manifestApplied: "true",
    callbackCredentialApplied: "true",
    restartedBeforeCheck: "true",
  });
  assert.equal(trustedForm.status, 303);
  assert.match(trustedForm.headers.get("location"), /[?&]notice=Attestation/);

  const readHost = async (hostId) => {
    const res = await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.getPdsHost?hostId=${hostId}`,
      { headers: { authorization: basic } },
    );
    assert.equal(res.status, 200);
    return res.json();
  };
  const untrustedHost = await readHost("form-untrusted");
  assert.equal(untrustedHost.attestation.onboardingMode, "existing-stock");
  assert.equal(untrustedHost.attestation.trustUnconfirmedEmails, false);
  assert.equal(untrustedHost.attestation.expectedAccountCount, 5);
  const trustedHost = await readHost("form-trusted");
  assert.equal(trustedHost.attestation.onboardingMode, "existing-stock");
  assert.equal(trustedHost.attestation.trustUnconfirmedEmails, true);
  assert.equal(trustedHost.attestation.expectedAccountCount, 6);
});

test("existing-stock PDS import XRPC endpoints and PdsDetail SSR work in both bootstrap and registry-serving modes", async (t) => {
  const db = await openTestDatabase();
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      {
        format: "jwk",
      },
    ),
    alg: "ES256K",
  };
  const pdsRotationKeyDir = await mkdtemp(join(tmpdir(), "rotation-keys-"));
  t.after(() => rm(pdsRotationKeyDir, { recursive: true, force: true }));
  const keyPath = (hostId, ref) =>
    join(pdsRotationKeyDir, hostId + "." + ref + ".key");
  const provision = (hostId, ref, value) =>
    writeFile(keyPath(hostId, ref), value, { mode: 0o600 });
  const config = {
    pdsRotationKeyDir,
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
    adminPassword: randomBytes(32).toString("base64url"),
    adminSeedDid: SEED_DID,
    database: { mode: "single-node" },
    mail: {
      host: "mail.invalid",
      port: 25,
      sender: "noreply@entryway.example.test",
    },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
  };
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "test",
    keys: { test: randomBytes(32).toString("base64") },
  });
  const hosts = ["pds-a", "pds-b", "pds-c"];
  const verifierTargets = new Map(
    hosts.flatMap((id) => [
      [`https://${id}.example`, ["127.0.0.1"]],
      [`https://${id}.internal.example`, ["127.0.0.1"]],
    ]),
  );
  const verifier = {
    targets: verifierTargets,
    ca: Buffer.from(
      "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n",
    ),
  };
  const pendingOAuth = new Map();
  // Who signs in next, and at which server.
  let signsIn = { did: SEED_DID, ...OUTSIDE };
  const adminOAuthAdapter = {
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
      const code = randomBytes(12).toString("base64url");
      pendingOAuth.set(code, {
        ...signsIn,
        state: opts?.state ?? null,
        input,
      });
      const url = new URL("https://pds.auth.example/oauth/authorize");
      url.searchParams.set("code", code);
      url.searchParams.set("state", opts?.state ?? "");
      return url;
    },
    async callback(params) {
      const saved = pendingOAuth.get(params.get("code"));
      if (!saved) throw new Error("InvalidCode");
      pendingOAuth.delete(params.get("code"));
      return {
        session: {
          did: saved.did,
          issuer: saved.issuer,
          pdsUrl: saved.pdsUrl,
          signOut: async () => {},
        },
        state: saved.state,
      };
    },
  };
  const adminHandleResolver = {
    resolve: async (handle) => {
      if (handle === "down.example.test") throw new Error("getaddrinfo");
      return handle === "alice.example.test" ? SEED_DID : undefined;
    },
  };

  // Mock HTTPS PDS responses for outbound checks and live getAccountInfos verification.
  const infosByInternalHost = new Map();
  let verifyCalls = 0;
  t.mock.method(https, "request", (url, _options, onResponse) => {
    const parsed = typeof url === "string" ? new URL(url) : url;
    const req = {
      write() {},
      destroy() {},
      on() {
        return this;
      },
      end() {
        const hostId = parsed.hostname.split(".")[0];
        let payload;
        if (parsed.pathname.endsWith("describeServer")) {
          payload = { did: `did:web:${hostId}.example` };
        } else if (parsed.pathname.endsWith("oauth-protected-resource")) {
          payload = {
            resource: `https://${hostId}.example`,
            authorization_servers: [config.issuer],
          };
        } else if (parsed.pathname.endsWith("getAccountInfos")) {
          const dids = parsed.searchParams.getAll("dids");
          if (dids.length > 0) verifyCalls += 1;
          const map = infosByInternalHost.get(parsed.hostname) ?? new Map();
          payload = {
            infos: dids.map((did) => map.get(did)).filter(Boolean),
          };
        } else if (parsed.pathname.endsWith("getSubjectStatus")) {
          const did = parsed.searchParams.get("did");
          payload = {
            subject: { $type: "com.atproto.admin.defs#repoRef", did },
            takedown: { applied: false },
          };
        } else {
          payload = {};
        }
        const stream = Readable.from([Buffer.from(JSON.stringify(payload))]);
        stream.statusCode = 200;
        stream.headers = { "content-type": "application/json" };
        onResponse(stream);
      },
    };
    return req;
  });

  const lifecycle = createLifecycle({
    probe: db.probe,
    configuration: testLifecycleConfiguration,
  });
  lifecycle.initialize();
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: keyring,
    registryTargets: verifier,
    healthContacts: {},
    workerId: "admin-import-test",
    adminOAuthAdapter,
    adminHandleResolver,
  });
  await runtime.seedAdmin();

  const servers = [];
  const listenServer = async (app) => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    servers.push(server);
    return server;
  };
  t.after(async () => {
    for (const server of servers) {
      await new Promise((resolve) => server.close(resolve));
    }
    await db.close();
  });

  const bootstrapServer = await listenServer(runtime.app);
  const basic = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;

  const callbackOnServer = async (server) => {
    const jar = {};
    const loginPage = await requestHost(server, { path: "/admin/login" });
    assert.equal(loginPage.status, 200);
    mergeSetCookies(jar, loginPage.headers);
    const csrf = extractHiddenInput(loginPage.text, "csrf");
    const postLogin = await requestHost(server, {
      method: "POST",
      path: "/admin/login",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        csrf,
        handle: "alice.example.test",
      }).toString(),
    });
    assert.equal(postLogin.status, 303);
    mergeSetCookies(jar, postLogin.headers);
    const authUrl = new URL(postLogin.headers.location);
    const cb = await requestHost(server, {
      path: `/admin/oauth/callback?code=${encodeURIComponent(authUrl.searchParams.get("code"))}&state=${encodeURIComponent(authUrl.searchParams.get("state"))}`,
      headers: { cookie: cookieHeader(jar) },
    });
    return { jar, cb };
  };
  const loginOnServer = async (server) => {
    const { jar, cb } = await callbackOnServer(server);
    assert.equal(cb.status, 303);
    mergeSetCookies(jar, cb.headers);
    const home = await requestHost(server, {
      path: "/admin",
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(home.status, 200);
    return { jar, csrf: extractHiddenInput(home.text, "csrf") };
  };

  const xrpcCall = (
    server,
    method,
    name,
    { auth, cookie, csrf, query, body } = {},
  ) => {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
    const headers = {
      ...(auth ? { authorization: auth } : {}),
      ...(cookie ? { cookie } : {}),
      ...(csrf ? { "x-admin-csrf": csrf } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    return requestHost(server, {
      method,
      path: `/xrpc/org.hypercerts.entryway.admin.${name}${qs}`,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  };

  const verifyAuthAndCsrf = async (server, browserSession, hostId) => {
    const fakeId = "00000000-0000-4000-8000-000000000001";
    const dummyAccount = makeImportAccount(999);
    // 401 when unauthenticated on all 5 endpoints
    assert.equal(
      (await xrpcCall(server, "GET", "getPdsImport", { query: { hostId } }))
        .status,
      401,
    );
    for (const [name, payload] of [
      [
        "startPdsImport",
        {
          hostId,
          revision: 1,
          exportDigest: "a".repeat(64),
          expectedAccountCount: 1,
          commandKey: "unauth",
        },
      ],
      [
        "importPdsAccountBatch",
        { hostId, importId: fakeId, dryRun: true, accounts: [dummyAccount] },
      ],
      [
        "completePdsImport",
        { hostId, importId: fakeId, commandKey: "unauth-complete" },
      ],
      [
        "cancelPdsImport",
        { hostId, importId: fakeId, commandKey: "unauth-cancel" },
      ],
    ]) {
      assert.equal(
        (await xrpcCall(server, "POST", name, { body: payload })).status,
        401,
        `${name} unauthenticated`,
      );
      // 403 when browser session lacks x-admin-csrf
      assert.equal(
        (
          await xrpcCall(server, "POST", name, {
            cookie: cookieHeader(browserSession.jar),
            body: payload,
          })
        ).status,
        403,
        `${name} missing csrf`,
      );
    }
  };

  const enrollExistingStock = async (
    server,
    hostId,
    order,
    digest,
    count,
    trustUnconfirmed,
  ) => {
    const staged = await xrpcCall(server, "POST", "stagePdsHost", {
      auth: basic,
      body: {
        host: {
          hostId,
          serviceDid: `did:web:${hostId}.example`,
          publicUrl: `https://${hostId}.example`,
          internalUrl: `https://${hostId}.internal.example`,
          order,
        },
        credentials: {
          outboundPassword: randomBytes(24).toString("base64url"),
          inboundToken: randomBytes(32).toString("base64url"),
        },
        expectedRevision: 0,
        idempotencyKey: `stage-${hostId}`,
      },
    });
    assert.equal(staged.status, 200);
    const checked = await xrpcCall(server, "POST", "checkPdsHost", {
      auth: basic,
      body: { hostId, expectedRevision: 1 },
    });
    assert.equal(checked.status, 200);
    const attested = await xrpcCall(server, "POST", "attestPdsHost", {
      auth: basic,
      body: {
        hostId,
        revision: 1,
        receiptId: checked.json().outbound.last.receiptId,
        idempotencyKey: `attest-${hostId}`,
        onboardingMode: "existing-stock",
        exportDigest: digest,
        expectedAccountCount: count,
        trustUnconfirmedEmails: trustUnconfirmed,
        manifestApplied: true,
        callbackCredentialApplied: true,
        restartedBeforeCheck: true,
      },
    });
    assert.equal(attested.status, 200);
    const associated = await xrpcCall(server, "POST", "associatePdsHost", {
      auth: basic,
      body: {
        hostId,
        revision: 1,
        attestationId: attested.json().attestationId,
        idempotencyKey: `associate-${hostId}`,
      },
    });
    assert.equal(associated.status, 200);
  };

  // Every Hypercerts font, logo and icon an admin page asks for is served, by
  // the bootstrap app as well as the serving one.
  const assertBrandAssetsServed = async (server) => {
    const page = await requestHost(server, { path: "/admin/login" });
    const assets = new Set(page.text.match(/\/hypercerts\/[\w.-]+/g));
    assert.equal(assets.size, 6);
    for (const path of assets) {
      const asset = await requestHost(server, { path });
      assert.equal(asset.status, 200, path);
      assert.match(
        asset.headers["content-type"],
        path.endsWith(".woff2") ? /^font\/woff2/ : /^image\/svg\+xml/,
      );
    }
  };

  // --- Bootstrap Mode ---
  await assertBrandAssetsServed(bootstrapServer);
  const bootstrapSession = await loginOnServer(bootstrapServer);
  const aConfirmed = makeImportAccount(1, {
    handle: "alice-import.example.test",
    email: "alice-import@example.test",
  });
  const aUnconfirmed = makeImportAccount(2, {
    handle: "bob-import.example.test",
    email: "bob-import@example.test",
    emailConfirmedAt: null,
  });
  const aAccounts = [aConfirmed, aUnconfirmed];
  const aDigest = manifestDigestFor(aAccounts);

  // An empty host is enrolled first: once accounts exist, empty enrollment is refused.
  // The bootstrap composition itself, not a harness without the dependency.
  const invitesOf = async (server, { jar, csrf }) => {
    const headers = { cookie: cookieHeader(jar) };
    const shown = await requestHost(server, {
      path: "/admin/invites",
      headers,
    });
    const created = await xrpcCall(server, "POST", "createInviteCodes", {
      cookie: headers.cookie,
      csrf,
      body: { useCount: 1 },
    });
    return {
      offered: shown.text.includes('action="/admin/invites/create"'),
      asksForRestart: shown.text.includes(
        "Restart Entryway to manage invite codes",
      ),
      status: created.status,
    };
  };
  assert.deepEqual(await invitesOf(bootstrapServer, bootstrapSession), {
    offered: false,
    asksForRestart: false,
    status: 503,
  });
  assert.deepEqual(await db.list("entryway:invites"), []);

  // Creates a group on the page and reads the names through XRPC.
  const groupsOf = async (server, { jar, csrf }, name) => {
    const created = await requestHost(server, {
      method: "POST",
      path: "/admin/operators/create",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({ csrf, name }).toString(),
    });
    assert.match(created.headers.location, /notice=Group%20created\.$/);
    const shown = await requestHost(server, {
      path: created.headers.location,
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(shown.status, 200);
    const listed = await xrpcCall(server, "GET", "listOperatorGroups", {
      auth: basic,
    });
    assert.equal(listed.status, 200);
    return listed.json().groups.map((group) => group.name);
  };
  assert.deepEqual(
    await groupsOf(bootstrapServer, bootstrapSession, "Bootstrap"),
    ["Bootstrap"],
  );

  const emptyStaged = await xrpcCall(bootstrapServer, "POST", "stagePdsHost", {
    auth: basic,
    body: {
      host: {
        hostId: "pds-c",
        serviceDid: "did:web:pds-c.example",
        publicUrl: "https://pds-c.example",
        internalUrl: "https://pds-c.internal.example",
        order: 3,
      },
      credentials: {
        outboundPassword: randomBytes(24).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
      expectedRevision: 0,
      idempotencyKey: "stage-pds-c",
    },
  });
  assert.equal(emptyStaged.status, 200);
  const emptyChecked = await xrpcCall(bootstrapServer, "POST", "checkPdsHost", {
    auth: basic,
    body: { hostId: "pds-c", expectedRevision: 1 },
  });
  const emptyAttested = await xrpcCall(
    bootstrapServer,
    "POST",
    "attestPdsHost",
    {
      auth: basic,
      body: {
        hostId: "pds-c",
        revision: 1,
        receiptId: emptyChecked.json().outbound.last.receiptId,
        idempotencyKey: "attest-pds-c",
        emptyStock: true,
        manifestApplied: true,
        callbackCredentialApplied: true,
        restartedBeforeCheck: true,
      },
    },
  );
  assert.equal(emptyAttested.status, 200, emptyAttested.text);
  const emptyAssociated = await xrpcCall(
    bootstrapServer,
    "POST",
    "associatePdsHost",
    {
      auth: basic,
      body: {
        hostId: "pds-c",
        revision: 1,
        attestationId: emptyAttested.json().attestationId,
        idempotencyKey: "associate-pds-c",
      },
    },
  );
  assert.equal(emptyAssociated.status, 200, emptyAssociated.text);
  await enrollExistingStock(bootstrapServer, "pds-a", 1, aDigest, 2, false);
  await verifyAuthAndCsrf(bootstrapServer, bootstrapSession, "pds-a");

  // PdsDetail SSR shows import card before session starts
  const aDetailBefore = await requestHost(bootstrapServer, {
    path: "/admin/pds/pds-a",
    headers: { cookie: cookieHeader(bootstrapSession.jar) },
  });
  assert.equal(aDetailBefore.status, 200);
  const aCardBefore = sectionByTestId(aDetailBefore.text, "pds-import-card");
  assert.ok(aCardBefore);
  assert.match(aCardBefore, /pending/);
  assert.match(aCardBefore, /Not started/);
  assert.match(aCardBefore, /Not trusted/);
  assert.match(aCardBefore, /scripts\/import-pds-accounts\.mjs/);

  // Before the import completes the page still takes a key, replaces it, and
  // takes one again after a discard.
  {
    const early = await Secp256k1Keypair.create({ exportable: true });
    const earlyHex = Buffer.from(await early.export()).toString("hex");
    await provision("pds-a", "early", earlyHex);
    const earlyCard = async () =>
      sectionByTestId(
        (
          await requestHost(bootstrapServer, {
            path: "/admin/pds/pds-a",
            headers: { cookie: cookieHeader(bootstrapSession.jar) },
          })
        ).text,
        "pds-key-rotation-card",
      );
    assert.match(await earlyCard(), /name="keyRef"/);
    const storedEarly = await xrpcCall(
      bootstrapServer,
      "POST",
      "setPdsRotationKey",
      {
        auth: basic,
        body: { hostId: "pds-a", keyRef: "early" },
      },
    );
    assert.equal(storedEarly.status, 200, storedEarly.text);
    let card = await earlyCard();
    assert.match(card, /Stored/);
    assert.match(card, /name="keyRef"/);
    assert.match(card, /Replace rotation key/);
    const discardedEarly = await xrpcCall(
      bootstrapServer,
      "POST",
      "discardPdsRotationKey",
      { auth: basic, body: { hostId: "pds-a" } },
    );
    assert.equal(discardedEarly.status, 200, discardedEarly.text);
    card = await earlyCard();
    assert.match(card, /Not stored/);
    assert.match(card, /name="keyRef"/);
  }

  // activateAuthority is refused with 409 AuthorityPhaseImportPending while import is pending
  const earlyActivate = await xrpcCall(
    bootstrapServer,
    "POST",
    "activateAuthority",
    {
      auth: basic,
      body: { expectedGeneration: 1, commandKey: "activate-early" },
    },
  );
  assert.deepEqual(
    [earlyActivate.status, earlyActivate.json().error],
    [409, "AuthorityPhaseImportPending"],
  );

  // getPdsImport (cookie session without CSRF works for GET query)
  const aInitialStatus = await xrpcCall(
    bootstrapServer,
    "GET",
    "getPdsImport",
    {
      cookie: cookieHeader(bootstrapSession.jar),
      query: { hostId: "pds-a" },
    },
  );
  assert.equal(aInitialStatus.status, 200);
  assert.equal(aInitialStatus.json().session, null);

  // startPdsImport -> cancelPdsImport at 0 -> startPdsImport again
  const aStartCancelled = await xrpcCall(
    bootstrapServer,
    "POST",
    "startPdsImport",
    {
      cookie: cookieHeader(bootstrapSession.jar),
      csrf: bootstrapSession.csrf,
      body: {
        hostId: "pds-a",
        revision: 1,
        exportDigest: aDigest,
        expectedAccountCount: 2,
        trustUnconfirmedEmails: false,
        commandKey: "start-a-1",
      },
    },
  );
  assert.equal(aStartCancelled.status, 200);
  assert.equal(aStartCancelled.json().state, "open");

  const aCancelled = await xrpcCall(
    bootstrapServer,
    "POST",
    "cancelPdsImport",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aStartCancelled.json().id,
        commandKey: "cancel-a-0",
      },
    },
  );
  assert.equal(aCancelled.status, 200);
  assert.equal(aCancelled.json().state, "cancelled");

  const aSessionRes = await xrpcCall(
    bootstrapServer,
    "POST",
    "startPdsImport",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        revision: 1,
        exportDigest: aDigest,
        expectedAccountCount: 2,
        trustUnconfirmedEmails: false,
        commandKey: "start-a-2",
      },
    },
  );
  assert.equal(aSessionRes.status, 200);
  const aImportId = aSessionRes.json().id;

  // A syntactically invalid DID is refused at the request boundary and is
  // never echoed back or carried into live verification.
  const malformedDid = "not-a-did@example.test";
  const badDid = await xrpcCall(
    bootstrapServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        dryRun: true,
        accounts: [{ ...aAccounts[0], did: malformedDid }],
      },
    },
  );
  assert.equal(badDid.status, 400);
  assert.equal(badDid.text.includes(malformedDid), false);

  // Batch size cap (> 50) & duplicate DID/handle rejected upfront before verifyPdsImportBatch
  const callsBeforeValidation = verifyCalls;
  const overCap = Array.from({ length: 51 }, (_, idx) =>
    makeImportAccount(100 + idx),
  );
  assert.deepEqual(
    [
      (
        await xrpcCall(bootstrapServer, "POST", "importPdsAccountBatch", {
          auth: basic,
          body: {
            hostId: "pds-a",
            importId: aImportId,
            dryRun: true,
            accounts: overCap,
          },
        })
      ).status,
      verifyCalls,
    ],
    [400, callsBeforeValidation],
  );
  assert.deepEqual(
    [
      (
        await xrpcCall(bootstrapServer, "POST", "importPdsAccountBatch", {
          auth: basic,
          body: {
            hostId: "pds-a",
            importId: aImportId,
            dryRun: true,
            accounts: [aConfirmed, { ...aUnconfirmed, did: aConfirmed.did }],
          },
        })
      ).status,
      verifyCalls,
    ],
    [400, callsBeforeValidation],
  );
  assert.deepEqual(
    [
      (
        await xrpcCall(bootstrapServer, "POST", "importPdsAccountBatch", {
          auth: basic,
          body: {
            hostId: "pds-a",
            importId: aImportId,
            dryRun: true,
            accounts: [
              aConfirmed,
              { ...aUnconfirmed, handle: aConfirmed.handle.toUpperCase() },
            ],
          },
        })
      ).status,
      verifyCalls,
    ],
    [400, callsBeforeValidation],
  );

  // Live verification failure: dryRun: true -> 200 { verified: false, mismatches }, dryRun: false -> 409 PdsImportVerificationFailed (no emails)
  infosByInternalHost.set(
    "pds-a.internal.example",
    new Map([
      [
        aConfirmed.did,
        {
          did: aConfirmed.did,
          handle: aConfirmed.handle,
          email: "wrong-live-email@example.test",
          emailConfirmedAt: aConfirmed.emailConfirmedAt,
          deactivatedAt: null,
        },
      ],
    ]),
  );
  const dryMismatch = await xrpcCall(
    bootstrapServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        dryRun: true,
        accounts: aAccounts,
      },
    },
  );
  assert.equal(dryMismatch.status, 200);
  assert.deepEqual(dryMismatch.json(), {
    dryRun: true,
    verified: false,
    mismatches: [
      { did: aConfirmed.did, code: "PdsEmailMismatch" },
      { did: aUnconfirmed.did, code: "PdsAccountNotFound" },
    ],
    importedCount: 0,
    results: [],
  });
  assert.equal(
    dryMismatch.text.includes("wrong-live-email@example.test"),
    false,
  );
  assert.equal(dryMismatch.text.includes(aConfirmed.email), false);

  const liveMismatch = await xrpcCall(
    bootstrapServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        dryRun: false,
        accounts: aAccounts,
      },
    },
  );
  assert.equal(liveMismatch.status, 409);
  assert.equal(liveMismatch.json().error, "PdsImportVerificationFailed");
  assert.deepEqual(liveMismatch.json().mismatches, [
    { did: aConfirmed.did, code: "PdsEmailMismatch" },
    { did: aUnconfirmed.did, code: "PdsAccountNotFound" },
  ]);
  assert.equal(
    liveMismatch.text.includes("wrong-live-email@example.test"),
    false,
  );
  assert.equal(liveMismatch.text.includes(aConfirmed.email), false);

  // Live PDS matches -> dryRun passes, live commit binds confirmed and leaves unconfirmed unbound
  infosByInternalHost.set(
    "pds-a.internal.example",
    new Map(
      aAccounts.map((acc) => [
        acc.did,
        {
          did: acc.did,
          handle: acc.handle,
          email: acc.email,
          emailConfirmedAt: acc.emailConfirmedAt,
          deactivatedAt: null,
        },
      ]),
    ),
  );
  const dryOk = await xrpcCall(
    bootstrapServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        dryRun: true,
        accounts: aAccounts,
      },
    },
  );
  assert.equal(dryOk.status, 200);
  assert.equal(dryOk.json().verified, true);
  assert.equal(dryOk.json().importedCount, 0);

  const liveOk = await xrpcCall(
    bootstrapServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        dryRun: false,
        accounts: aAccounts,
      },
    },
  );
  assert.equal(liveOk.status, 200);
  assert.equal(liveOk.json().verified, true);
  assert.equal(liveOk.json().importedCount, 2);
  assert.deepEqual(liveOk.json().results, [
    {
      index: 0,
      did: aConfirmed.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 1,
      did: aUnconfirmed.did,
      outcome: "imported",
      emailConfirmed: false,
      browserBound: false,
      errorCode: null,
    },
  ]);

  // cancelPdsImport refused at >0 imported accounts
  const cancelRefused = await xrpcCall(
    bootstrapServer,
    "POST",
    "cancelPdsImport",
    {
      auth: basic,
      body: {
        hostId: "pds-a",
        importId: aImportId,
        commandKey: "cancel-a-gt0",
      },
    },
  );
  assert.deepEqual(
    [cancelRefused.status, cancelRefused.json().error],
    [409, "PdsImportCancelRefused"],
  );

  // --- PLC key rotation: the key is accepted, shown only as stored, and never echoed ---
  const logged = [];
  for (const level of ["log", "error", "warn"])
    t.mock.method(console, level, (...args) => logged.push(args.join(" ")));
  const pdsKey = await Secp256k1Keypair.create({ exportable: true });
  const pdsKeyHex = Buffer.from(await pdsKey.export()).toString("hex");
  const observed = [];
  const rotationCall = async (method, name, options) => {
    const response = await xrpcCall(bootstrapServer, method, name, options);
    observed.push(response.text, JSON.stringify(response.headers));
    return response;
  };
  const browser = {
    cookie: cookieHeader(bootstrapSession.jar),
    csrf: bootstrapSession.csrf,
  };
  for (const host of hosts) await provision(host, "primary", pdsKeyHex + "\n");
  const rotationBody = { hostId: "pds-a", keyRef: "primary" };

  // The import cannot complete without a stored rotation key.
  const needsKey = await rotationCall("POST", "completePdsImport", {
    auth: basic,
    body: { hostId: "pds-a", importId: aImportId, commandKey: "complete-a-0" },
  });
  assert.deepEqual(
    [needsKey.status, needsKey.json().error],
    [409, "PdsRotationKeyRequired"],
  );
  const pendingPage = (
    await requestHost(bootstrapServer, {
      path: "/admin/pds/pds-a",
      headers: { cookie: browser.cookie },
    })
  ).text;
  assert.match(pendingPage, /data-testid="import-needs-rotation-key"/);
  assert.equal(
    (
      await rotationCall("POST", "setPdsRotationKey", {
        ...browser,
        body: rotationBody,
      })
    ).status,
    200,
  );
  assert.doesNotMatch(
    (
      await requestHost(bootstrapServer, {
        path: "/admin/pds/pds-a",
        headers: { cookie: browser.cookie },
      })
    ).text,
    /import-needs-rotation-key/,
  );

  // completePdsImport succeeds and unlocks activateAuthority
  const aCompleted = await xrpcCall(
    bootstrapServer,
    "POST",
    "completePdsImport",
    {
      auth: basic,
      body: { hostId: "pds-a", importId: aImportId, commandKey: "complete-a" },
    },
  );
  assert.equal(aCompleted.status, 200);
  assert.equal(aCompleted.json().state, "completed");

  const aFinalStatus = await xrpcCall(bootstrapServer, "GET", "getPdsImport", {
    auth: basic,
    query: { hostId: "pds-a" },
  });
  assert.equal(aFinalStatus.status, 200);
  assert.deepEqual(aFinalStatus.json().counts, {
    imported: 2,
    confirmed: 1,
    unconfirmed: 1,
    bound: 1,
    unbound: 1,
  });

  // --- PLC key rotation: the key is accepted, shown only as stored, and never echoed ---
  assert.equal(
    (
      await rotationCall("GET", "getPdsKeyRotation", {
        query: { hostId: "pds-a" },
      })
    ).status,
    401,
  );
  for (const name of ["setPdsRotationKey", "discardPdsRotationKey"]) {
    assert.equal(
      (await rotationCall("POST", name, { body: rotationBody })).status,
      401,
      `${name} unauthenticated`,
    );
    assert.equal(
      (
        await rotationCall("POST", name, {
          cookie: browser.cookie,
          body: rotationBody,
        })
      ).status,
      403,
      `${name} missing csrf`,
    );
  }
  const unrotated = await rotationCall("GET", "getPdsKeyRotation", {
    auth: basic,
    query: { hostId: "pds-a" },
  });
  assert.equal(unrotated.status, 200);
  assert.deepEqual(
    [
      unrotated.json().rotation.state,
      unrotated.json().rotation.keyStored,
      unrotated.json().rotation.counts.pending,
    ],
    ["open", true, 2],
  );
  await provision("pds-a", "short", "not-hex");
  await provision("pds-a", "zero", "0".repeat(64));
  await provision("pds-a", "own", config.plcRotationKeyHex);
  await provision("pds-a", "public", pdsKeyHex);
  await chmod(keyPath("pds-a", "public"), 0o644);
  await provision("pds-b", "other", pdsKeyHex);
  await symlink(keyPath("pds-b", "other"), keyPath("pds-a", "linked"));
  for (const input of [
    { privateKeyHex: "0".repeat(64) },
    ...[
      "short",
      "zero",
      "own",
      "public",
      "other",
      "linked",
      "missing",
      "../primary",
      "a".repeat(33),
    ].map((keyRef) => ({ keyRef })),
  ]) {
    const refused = await rotationCall("POST", "setPdsRotationKey", {
      ...browser,
      body: { hostId: "pds-a", ...input },
    });
    assert.equal(refused.status, 400);
    assert.equal(refused.json().error, "InvalidRequest");
    assert.equal(
      /Entryway's own key/.test(refused.json().message),
      input.keyRef === "own",
    );
    assert.ok(!refused.text.includes(pdsRotationKeyDir));
  }
  const stored = await rotationCall("POST", "setPdsRotationKey", {
    ...browser,
    body: rotationBody,
  });
  assert.equal(stored.status, 200);
  assert.deepEqual(
    [stored.json().rotation.keyStored, stored.json().rotation.publicKey],
    [true, pdsKey.did()],
  );
  const rotationPage = async () =>
    requestHost(bootstrapServer, {
      path: "/admin/pds/pds-a",
      headers: { cookie: browser.cookie },
    });
  let card = sectionByTestId(
    (await rotationPage()).text,
    "pds-key-rotation-card",
  );
  assert.match(card, /Stored/);
  assert.ok(card.includes(pdsKey.did()));
  assert.match(card, /name="keyRef"/);

  // The same operations through the page's forms redirect without the key.
  const rotationForm = (path, fields) =>
    requestHost(bootstrapServer, {
      method: "POST",
      path,
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: browser.cookie,
      },
      body: new URLSearchParams({ csrf: browser.csrf, ...fields }).toString(),
    });
  const discarded = await rotationForm(
    "/admin/pds/pds-a/rotation-key-discard",
    {},
  );
  assert.equal(discarded.status, 303);
  observed.push(discarded.headers.location);
  assert.match(discarded.headers.location, /[?&]notice=/);
  card = sectionByTestId((await rotationPage()).text, "pds-key-rotation-card");
  assert.match(card, /Not stored/);
  assert.match(card, /discarded/);
  const refusedForm = await rotationForm("/admin/pds/pds-a/rotation-key", {
    keyRef: "missing",
  });
  observed.push(refusedForm.headers.location);
  assert.match(refusedForm.headers.location, /[?&]error=/);
  const storedForm = await rotationForm("/admin/pds/pds-a/rotation-key", {
    keyRef: "primary",
  });
  observed.push(storedForm.headers.location);
  assert.equal(storedForm.status, 303);
  assert.match(storedForm.headers.location, /[?&]notice=/);
  observed.push((await rotationPage()).text);
  assert.match(
    sectionByTestId(observed.at(-1), "pds-key-rotation-card"),
    /Stored/,
  );

  // The list of accounts without Entryway keys needs a session and has no cap.
  const csvPath = "/admin/pds/pds-a/key-rotation.csv";
  const anonymousCsv = await requestHost(bootstrapServer, { path: csvPath });
  assert.deepEqual(
    [anonymousCsv.status, anonymousCsv.headers.location],
    [303, "/admin/login"],
  );
  const csv = await requestHost(bootstrapServer, {
    path: csvPath,
    headers: { cookie: browser.cookie },
  });
  assert.equal(csv.status, 200);
  assert.equal(csv.headers["content-type"], "text/csv; charset=utf-8");
  assert.equal(csv.headers["cache-control"], "no-store");
  assert.equal(
    csv.headers["content-disposition"],
    'attachment; filename="pds-a-key-rotation.csv"',
  );
  assert.equal(
    csv.text,
    `did,state,reason,last_error\n${[aConfirmed.did, aUnconfirmed.did]
      .sort()
      .map((did) => `${did},pending,,\n`)
      .join("")}`,
  );
  assert.match(
    (await rotationPage()).text,
    /Download all accounts without Entryway keys \(CSV\)/,
  );
  assert.equal(
    (
      await requestHost(bootstrapServer, {
        path: "/admin/pds/unknown-host/key-rotation.csv",
        headers: { cookie: browser.cookie },
      })
    ).status,
    404,
  );

  // A host that was not imported has no rotation to take a key.
  const wrongMode = await rotationCall("POST", "setPdsRotationKey", {
    ...browser,
    body: { hostId: "pds-c", keyRef: "primary" },
  });
  assert.deepEqual(
    [wrongMode.status, wrongMode.json().error],
    [409, "PdsKeyRotationConflict"],
  );
  assert.ok(
    !observed.some((text) => text.includes(pdsKeyHex)) &&
      !logged.some((line) => line.includes(pdsKeyHex)),
    "the submitted key appears in no response, page, redirect or log",
  );

  // An imported account can be read before activation; the counts and attempts
  // need a node that serves accounts.
  const readImported = async (server) => {
    const response = await xrpcCall(server, "GET", "getAccount", {
      auth: basic,
      query: { did: aConfirmed.did },
    });
    assert.equal(response.status, 200);
    const { handle, credentials, attempts } = response.json();
    return { handle, credentials, attempts };
  };
  assert.deepEqual(await readImported(bootstrapServer), {
    handle: aConfirmed.handle,
    credentials: null,
    attempts: null,
  });

  const activated = await xrpcCall(
    bootstrapServer,
    "POST",
    "activateAuthority",
    {
      auth: basic,
      body: { expectedGeneration: 1, commandKey: "activate-ready" },
    },
  );
  assert.deepEqual(
    [activated.status, activated.json()],
    [200, { phase: "registry-serving", generation: 2 }],
  );

  // The bootstrap process runs on after activation, without account actions.
  const accountActionsOf = async (server, { jar }) => {
    const { status, text } = await requestHost(server, {
      path: accountPath(aConfirmed.did),
      headers: { cookie: cookieHeader(jar) },
    });
    assert.equal(status, 200);
    return {
      offered: /action="\/admin\/accounts\//.test(text),
      asksForRestart: text.includes("Restart Entryway to use takedowns"),
    };
  };
  assert.deepEqual(await accountActionsOf(bootstrapServer, bootstrapSession), {
    offered: false,
    asksForRestart: true,
  });
  assert.deepEqual(await invitesOf(bootstrapServer, bootstrapSession), {
    offered: false,
    asksForRestart: true,
    status: 503,
  });

  // --- Registry-Serving Mode ---
  const { app: servingExpress } = await createApp({
    config,
    db,
    mail: createMailFeature({
      outbox: createMailOutbox(db),
      transport: { send: async () => {} },
    }),
    lifecycle,
    registryKeyring: keyring,
    registryTargets: verifier,
    registryRuntime: runtime,
    adminOAuthAdapter,
    adminHandleResolver,
  });
  const servingServer = await listenServer(servingExpress);
  const servingSession = await loginOnServer(servingServer);
  assert.deepEqual(await invitesOf(servingServer, servingSession), {
    offered: true,
    asksForRestart: false,
    status: 200,
  });
  assert.deepEqual(await groupsOf(servingServer, servingSession, "Serving"), [
    "Bootstrap",
    "Serving",
  ]);

  // The application replaces the text of a server error, so only the code can
  // tell a script that the handle was not looked up.
  const handle = "down.example.test";
  const [{ id: groupId }] = await db.read("operator_groups");
  for (const server of [bootstrapServer, servingServer])
    for (const [method, name, request] of [
      ["GET", "resolveHandle", { query: { handle } }],
      ["POST", "addAdmin", { body: { handle } }],
      ["POST", "addOperatorGroupMember", { body: { groupId, handle } }],
    ]) {
      const response = await xrpcCall(server, method, name, {
        auth: basic,
        ...request,
      });
      assert.deepEqual(
        [response.status, response.json().error],
        [502, "HandleResolutionFailed"],
        name,
      );
    }

  assert.deepEqual(await accountActionsOf(servingServer, servingSession), {
    offered: true,
    asksForRestart: false,
  });

  // An imported account belongs to its PDS here from the import on. A node that
  // is not activated serves no authorization server, so nobody can sign in to
  // such an account there, and no other server may do it instead.
  const added = await xrpcCall(servingServer, "POST", "addAdmin", {
    auth: basic,
    body: { did: aConfirmed.did },
  });
  assert.equal(added.status, 200);
  for (const [server, metadata] of [
    [bootstrapServer, 404],
    [servingServer, 200],
  ]) {
    const { status } = await requestHost(server, {
      path: "/.well-known/oauth-authorization-server",
    });
    assert.equal(status, metadata);
    for (const [issuer, expected] of [
      ["https://rogue.example", 403],
      [config.issuer, 303],
    ]) {
      signsIn = {
        did: aConfirmed.did,
        issuer,
        pdsUrl: "https://pds-a.example/",
      };
      const { cb } = await callbackOnServer(server);
      assert.equal(cb.status, expected, issuer);
      assert.equal(cb.text.includes(SIGN_IN_ELSEWHERE), expected === 403);
    }
  }
  signsIn = { did: SEED_DID, ...OUTSIDE };
  await loginOnServer(servingServer);

  await assertBrandAssetsServed(servingServer);
  assert.deepEqual(await readImported(servingServer), {
    handle: aConfirmed.handle,
    credentials: {
      devices: 0,
      oauthSessions: 0,
      oauthGrants: 0,
      passwordSessions: 0,
      appPasswords: 0,
    },
    attempts: [],
  });

  const bConfirmed = makeImportAccount(3, {
    handle: "carol-import.example.test",
    email: "carol-import@example.test",
  });
  const bUnconfirmed = makeImportAccount(4, {
    handle: "dave-import.example.test",
    email: "dave-import@example.test",
    emailConfirmedAt: null,
  });
  const bAccounts = [bConfirmed, bUnconfirmed];
  const bDigest = manifestDigestFor(bAccounts);

  await enrollExistingStock(servingServer, "pds-b", 2, bDigest, 2, true);
  await verifyAuthAndCsrf(servingServer, servingSession, "pds-b");

  // PdsDetail SSR in registry-serving mode disables Enable placement while importState === "pending"
  const bDetailPending = await requestHost(servingServer, {
    path: "/admin/pds/pds-b",
    headers: { cookie: cookieHeader(servingSession.jar) },
  });
  assert.equal(bDetailPending.status, 200);
  const bCardPending = sectionByTestId(bDetailPending.text, "pds-import-card");
  assert.ok(bCardPending);
  assert.match(bCardPending, /Trusted/);
  assert.match(
    bDetailPending.text,
    /data-testid="enable-placement-blocked-reason"/,
  );
  assert.match(
    bDetailPending.text,
    /<button[^>]*\bdisabled\b[^>]*>\s*Enable placement\s*<\/button>/,
  );

  // startPdsImport -> cancel at 0 -> start again
  const bStart0 = await xrpcCall(servingServer, "POST", "startPdsImport", {
    cookie: cookieHeader(servingSession.jar),
    csrf: servingSession.csrf,
    body: {
      hostId: "pds-b",
      revision: 1,
      exportDigest: bDigest,
      expectedAccountCount: 2,
      trustUnconfirmedEmails: true,
      commandKey: "start-b-1",
    },
  });
  assert.equal(bStart0.status, 200);
  assert.equal(
    (
      await xrpcCall(servingServer, "POST", "cancelPdsImport", {
        auth: basic,
        body: {
          hostId: "pds-b",
          importId: bStart0.json().id,
          commandKey: "cancel-b-0",
        },
      })
    ).status,
    200,
  );
  const bSessionRes = await xrpcCall(servingServer, "POST", "startPdsImport", {
    auth: basic,
    body: {
      hostId: "pds-b",
      revision: 1,
      exportDigest: bDigest,
      expectedAccountCount: 2,
      trustUnconfirmedEmails: true,
      commandKey: "start-b-2",
    },
  });
  assert.equal(bSessionRes.status, 200);
  const bImportId = bSessionRes.json().id;

  // 409 PdsImportBatchConflict when live verification passes but handle conflicts with pds-a
  const conflictingAccount = makeImportAccount(5, {
    handle: aConfirmed.handle,
    email: "conflict-secret@example.test",
  });
  infosByInternalHost.set(
    "pds-b.internal.example",
    new Map([
      [
        conflictingAccount.did,
        {
          did: conflictingAccount.did,
          handle: conflictingAccount.handle,
          email: conflictingAccount.email,
          emailConfirmedAt: conflictingAccount.emailConfirmedAt,
          deactivatedAt: null,
        },
      ],
    ]),
  );
  const batchConflict = await xrpcCall(
    servingServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-b",
        importId: bImportId,
        dryRun: false,
        accounts: [conflictingAccount],
      },
    },
  );
  assert.equal(batchConflict.status, 409);
  assert.equal(batchConflict.json().error, "PdsImportBatchConflict");
  assert.deepEqual(batchConflict.json().conflicts, [
    { did: conflictingAccount.did, code: "HandleNotAvailable", index: 0 },
  ]);
  assert.equal(
    batchConflict.text.includes("conflict-secret@example.test"),
    false,
  );

  // Live commit on pds-b with trustUnconfirmedEmails: true binds BOTH confirmed & unconfirmed accounts
  infosByInternalHost.set(
    "pds-b.internal.example",
    new Map(
      bAccounts.map((acc) => [
        acc.did,
        {
          did: acc.did,
          handle: acc.handle,
          email: acc.email,
          emailConfirmedAt: acc.emailConfirmedAt,
          deactivatedAt: null,
        },
      ]),
    ),
  );
  const bBatchOk = await xrpcCall(
    servingServer,
    "POST",
    "importPdsAccountBatch",
    {
      auth: basic,
      body: {
        hostId: "pds-b",
        importId: bImportId,
        dryRun: false,
        accounts: bAccounts,
      },
    },
  );
  assert.equal(bBatchOk.status, 200);
  assert.equal(bBatchOk.json().importedCount, 2);
  assert.deepEqual(bBatchOk.json().results, [
    {
      index: 0,
      did: bConfirmed.did,
      outcome: "imported",
      emailConfirmed: true,
      browserBound: true,
      errorCode: null,
    },
    {
      index: 1,
      did: bUnconfirmed.did,
      outcome: "imported",
      emailConfirmed: false,
      browserBound: true,
      errorCode: null,
    },
  ]);

  assert.deepEqual(
    [
      (
        await xrpcCall(servingServer, "POST", "cancelPdsImport", {
          auth: basic,
          body: {
            hostId: "pds-b",
            importId: bImportId,
            commandKey: "cancel-b-gt0",
          },
        })
      ).status,
    ],
    [409],
  );

  const bNeedsKey = await xrpcCall(servingServer, "POST", "completePdsImport", {
    auth: basic,
    body: { hostId: "pds-b", importId: bImportId, commandKey: "complete-b-0" },
  });
  assert.deepEqual(
    [bNeedsKey.status, bNeedsKey.json().error],
    [409, "PdsRotationKeyRequired"],
  );
  assert.equal(
    (
      await xrpcCall(servingServer, "POST", "setPdsRotationKey", {
        auth: basic,
        body: { hostId: "pds-b", keyRef: "primary" },
      })
    ).status,
    200,
  );
  const bComplete = await xrpcCall(servingServer, "POST", "completePdsImport", {
    cookie: cookieHeader(servingSession.jar),
    csrf: servingSession.csrf,
    body: { hostId: "pds-b", importId: bImportId, commandKey: "complete-b" },
  });
  assert.equal(bComplete.status, 200);
  assert.equal(bComplete.json().state, "completed");

  const bStatus = await xrpcCall(servingServer, "GET", "getPdsImport", {
    auth: basic,
    query: { hostId: "pds-b" },
  });
  assert.equal(bStatus.status, 200);
  assert.deepEqual(bStatus.json().counts, {
    imported: 2,
    confirmed: 1,
    unconfirmed: 1,
    bound: 2,
    unbound: 0,
  });

  // PdsDetail SSR after completion shows counts and enables the Enable placement button
  const bDetailComplete = await requestHost(servingServer, {
    path: "/admin/pds/pds-b",
    headers: { cookie: cookieHeader(servingSession.jar) },
  });
  assert.equal(bDetailComplete.status, 200);
  const bCardComplete = sectionByTestId(
    bDetailComplete.text,
    "pds-import-card",
  );
  assert.ok(bCardComplete);
  assert.match(bCardComplete, /2 \/ 2 imported/);
  assert.match(
    bCardComplete,
    /Confirmed: 1 · Unconfirmed: 1 · Bound:\s*2 · Unbound: 0/,
  );
  assert.doesNotMatch(
    bDetailComplete.text,
    /data-testid="enable-placement-blocked-reason"/,
  );
  assert.doesNotMatch(
    bDetailComplete.text,
    /<button[^>]*\bdisabled\b[^>]*>\s*Enable placement\s*<\/button>/,
  );
});

test("administrator XRPC methods that need a host lifecycle, roster or keyring answer as their lexicons declare", async (t) => {
  // The file-level conformance hook checks every request and answer below.
  const { xrpc, stage, associate, retarget, health } =
    await createPolicyHarness(t);
  const host = async (hostId) =>
    (await xrpc("listPdsHosts")).hosts.find((entry) => entry.hostId === hostId);

  assert.equal((await xrpc("getKeyringStatus")).ready, true);
  assert.equal(
    (await xrpc("rewrapKeyring", { activeKeyId: "key-1" })).conflicts,
    0,
  );

  const added = await xrpc("addAdmin", { did: SECOND_DID });
  assert.equal(added.resolvedHandle, null);
  assert.equal(
    (await xrpc("resolveHandle?handle=bob.example.test")).did,
    SECOND_DID,
  );
  assert.equal((await xrpc("listAdmins")).admins.length, 2);
  assert.equal((await xrpc("removeAdmin", { did: SECOND_DID })).remaining, 1);

  await stage("pds-a");
  await associate("pds-a");
  await stage("pds-b");
  await associate("pds-b");
  await xrpc("activateAuthority", {
    expectedGeneration: 1,
    commandKey: "activate",
  });

  // A successor that declares a mode change: check, promote.
  const successor = (hostId, expectedRevision, extra) =>
    xrpc("stagePdsHost", {
      host: {
        hostId,
        serviceDid: `did:web:${hostId}.example`,
        publicUrl: `https://${hostId}.example`,
        internalUrl: `https://${hostId}.internal.example`,
        order: 10,
        ...extra,
      },
      credentials: {},
      expectedRevision,
      idempotencyKey: `successor-${hostId}-${expectedRevision}`,
    });
  await successor("pds-a", 1, { stagedIncomingMigration: true });
  const successorCheck = await xrpc("checkPdsHost", {
    hostId: "pds-a",
    expectedRevision: 2,
  });
  const promoted = await xrpc("promotePdsHost", {
    hostId: "pds-a",
    revision: 2,
    receiptId: successorCheck.outbound.last.receiptId,
    idempotencyKey: "promote-pds-a",
    configurationApplied: true,
    restartedBeforeCheck: true,
    modeDeclared: true,
  });
  assert.equal(promoted.previousRevision, 1);
  assert.equal((await host("pds-a")).activeRevision, 2);

  // A further successor is withdrawn.
  await successor("pds-a", 2, { stagedIncomingMigration: false });
  assert.equal(
    (
      await xrpc("withdrawPdsHost", {
        hostId: "pds-a",
        revision: 3,
        commandKey: "withdraw-pds-a",
      })
    ).stagedRevision,
    2,
  );

  // A changed verifier policy is advanced, checked and reauthorized.
  retarget("https://pds-a.example", ["192.0.2.99"]);
  const policy = await xrpc("getPdsPolicy?hostId=pds-a");
  const advanced = await xrpc("transitionPdsPolicy", {
    hostId: "pds-a",
    revision: 2,
    expectedGeneration: policy.current.generation,
    fingerprint: policy.intended.fingerprint,
  });
  const policyCheck = await xrpc("checkPdsHost", {
    hostId: "pds-a",
    expectedRevision: 2,
  });
  await xrpc("reauthorizePdsHost", {
    hostId: "pds-a",
    revision: 2,
    policyGeneration: advanced.policy.generation,
    receiptId: policyCheck.outbound.last.receiptId,
    idempotencyKey: "reauthorize-pds-a",
  });

  // Enable both hosts, drain pds-a toward pds-b, cancel the run, then retire
  // pds-a and release its retention.
  for (const hostId of ["pds-a", "pds-b"]) {
    const entry = await host(hostId);
    // Enabling needs fresh healthy samples of the serving revision.
    const { intended } = await xrpc(`getPdsPolicy?hostId=${hostId}`);
    for (let sample = 0; sample < 2; sample += 1)
      await health.complete(
        await health.claim(
          hostId,
          entry.activeRevision,
          30_000,
          0,
          intended.fingerprint,
        ),
        { publicOk: true, internalOk: true },
      );
    await xrpc("transitionPdsLifecycle", {
      hostId,
      command: "enable",
      revision: entry.activeRevision,
      expectedLifecycleVersion: entry.lifecycleVersion,
      commandKey: `enable-${hostId}`,
    });
  }
  const entry = await host("pds-a");
  const drain = await xrpc("startPdsDrain", {
    hostId: "pds-a",
    revision: entry.activeRevision,
    expectedLifecycleVersion: entry.lifecycleVersion,
    targetHostId: "pds-b",
    commandKey: "drain-pds-a",
  });
  assert.equal((await xrpc("getPdsDrain?hostId=pds-a")).drain.id, drain.id);
  assert.equal(
    (
      await xrpc("cancelPdsDrain", {
        hostId: "pds-a",
        drainId: drain.id,
        expectedVersion: drain.version,
      })
    ).state,
    "cancelled",
  );
  const retirement = await xrpc("getPdsRetirement?hostId=pds-a");
  assert.equal(retirement.report.deletedAccounts, 0);
  const draining = await host("pds-a");
  const release = await xrpc("releasePdsRetention", {
    hostId: "pds-a",
    expectedLifecycleVersion: draining.lifecycleVersion,
    expectedObligations: {
      retainedSources: 0,
      reservedKeys: 0,
      deletedAccounts: 0,
    },
    acknowledgements: {
      returnNoLongerPossible: true,
      operatorOwnsPdsDataAndBackups: true,
      spacesDataNotCarried: true,
    },
    commandKey: "release-pds-a",
  });
  assert.equal(release.releasedBy, "operator");
  const retiring = await host("pds-a");
  await xrpc("transitionPdsLifecycle", {
    hostId: "pds-a",
    command: "retire",
    revision: retiring.activeRevision,
    expectedLifecycleVersion: retiring.lifecycleVersion,
    commandKey: "retire-pds-a",
  });

  assert.equal(
    (await xrpc("revokePdsCallback", { hostId: "pds-b", revision: 1 })).revoked,
    true,
  );
});

// The markup inside the element with this test id; callers assert on substrings.
function innerOfTestId(html, testId) {
  const start = html.indexOf(`data-testid="${testId}"`);
  if (start === -1) return null;
  const open = html.indexOf(">", start) + 1;
  const tag = /<(dd|p)\b/.exec(html.slice(html.lastIndexOf("<", start)))?.[1];
  return html.slice(open, html.indexOf(`</${tag}>`, open));
}

// A stand-in for the takedown operation that stores the state a real one would.
function takedownStub() {
  const calls = [];
  return {
    calls,
    moveStatus: async () => null,
    moveDestinations: async () => [],
    pdsDown: false,
    db: null,
    async setTakedown({ actor }, did, { applied, ref }) {
      calls.push({ actor, did, applied, ref });
      const state = {
        did,
        applied,
        ref: applied ? (ref ?? "stamp") : null,
        confirmed: !this.pdsDown,
      };
      await this.db.update(
        "accounts",
        {
          takedown_ref: state.ref,
          takedown_sync_pending: !state.confirmed,
        },
        eq(this.db.tables.accounts.did, did),
      );
      return state;
    },
  };
}

const signedInActor = { did: SEED_DID, role: "fleet-admin" };
const passwordActor = { did: null, role: "fleet-admin" };

const accountPath = (did) => `/admin/accounts/${encodeURIComponent(did)}`;

const listedDids = (html) =>
  [...html.matchAll(/data-testid="account-row-([^"]+)"/g)].map(
    ([, did]) => did,
  );

/** Status and markup of a console page, read with the signed-in browser. */
async function readPage(h, path) {
  const response = await fetch(`${h.origin}${path}`, {
    headers: { cookie: cookieHeader(h.jar) },
    redirect: "manual",
  });
  return { status: response.status, html: await response.text() };
}

async function activate(h) {
  await h.xrpc("activateAuthority", {
    expectedGeneration: 1,
    commandKey: "activate",
  });
}

test("the accounts list needs a session, pages newest first, filters and searches", async (t) => {
  const h = await createPolicyHarness(t);
  const markup = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "<b>bold</b>.certified.test",
    pdsId: "pds-b",
    email: "<i>slanted</i>@example.test",
  });
  for (const path of ["/admin/accounts", accountPath(markup)]) {
    const response = await fetch(`${h.origin}${path}`, { redirect: "manual" });
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get("location"), "/admin/login");
  }

  const carol = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "carol.certified.test",
    email: "carol@example.test",
  });
  const everything = await h.page("/admin/accounts");
  assert.deepEqual(listedDids(everything), [carol, markup]);
  assert.match(everything, /href="\/admin\/pds\/pds-b"/);
  assert.ok(everything.includes(`href="${accountPath(carol)}"`));
  assert.doesNotMatch(everything, /<b>bold|<i>slanted/);
  assert.match(everything, /&lt;b>bold/);
  assert.match(everything, /&lt;i>slanted/);
  assert.doesNotMatch(everything, /data-testid="accounts-next"/);

  for (const q of [carol, "carol@example.test", "caro", "@caro"])
    assert.deepEqual(
      listedDids(await h.page(`/admin/accounts?${new URLSearchParams({ q })}`)),
      [carol],
      q,
    );

  // Several states of one account read as separate words.
  await h.db.update(
    "accounts",
    { takedown_ref: "case-1", takedown_sync_pending: true },
    eq(h.db.tables.accounts.did, carol),
  );
  const flagged = await h.page("/admin/accounts?attention=takenDown");
  const text = [...flagged.matchAll(/>([^<]*)/g)]
    .map(([, run]) => run)
    .join("");
  assert.match(text, /Taken down\s+Takedown not confirmed by the PDS/);

  const nothing = await readPage(h, "/admin/accounts?q=nobody");
  assert.equal(nothing.status, 200);
  assert.match(nothing.html, /data-testid="accounts-empty"/);

  // With carol, 51 accounts on pds-a: one more than a page holds.
  const newestFirst = [carol];
  for (let seed = 3; seed < 53; seed++)
    newestFirst.unshift(
      await insertAccountWithClaim(h.db, {
        seed,
        handle: `user${seed}.certified.test`,
      }),
    );
  const first = await h.page("/admin/accounts?hostId=pds-a");
  assert.deepEqual(listedDids(first), newestFirst.slice(0, 50));
  const link = /<a href="([^"]+)"[^>]*data-testid="accounts-next"/.exec(first);
  const next = new URL(link[1].replaceAll("&amp;", "&"), h.origin);
  assert.equal(next.searchParams.get("hostId"), "pds-a");
  assert.ok(next.searchParams.get("cursor"));
  const second = await h.page(`${next.pathname}${next.search}`);
  assert.deepEqual(listedDids(second), [carol]);
  assert.doesNotMatch(second, /data-testid="accounts-next"/);
});

test("the accounts list refuses malformed filters", async (t) => {
  const h = await createPolicyHarness(t);
  await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  for (const query of ["status=bogus", "cursor=abc", "q=a&q=b"]) {
    const { status, html } = await readPage(h, `/admin/accounts?${query}`);
    assert.equal(status, 400, query);
    assert.match(html, /role="alert" data-testid="accounts-error"/, query);
    assert.doesNotMatch(html, /data-testid="accounts-table"/, query);
  }
});

test("an account page shows its authority state, credential counts and uncertain attempts", async (t) => {
  const counted = [];
  const asked = [];
  const h = await createPolicyHarness(t, {
    accountCredentials: async (did) => {
      counted.push(did);
      return {
        devices: 11,
        oauthSessions: 12,
        oauthGrants: 13,
        passwordSessions: 14,
        appPasswords: 15,
      };
    },
    pendingExternalAttempt: async (resource) => {
      asked.push(resource);
      return resource.startsWith("arrival:") ? uncertainAttempt() : null;
    },
  });
  const email = "shared@example.test";
  const sibling = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "sibling.certified.test",
    pdsId: "pds-b",
    email,
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "carol.certified.test",
    status: "deactivated",
    email,
  });

  const html = await h.page(accountPath(did));
  const identity = sectionByTestId(html, "account-identity");
  assert.match(identity, /carol\.certified\.test/);
  assert.ok(identity.includes(did));
  assert.match(identity, /shared@example\.test/);
  assert.match(identity, /href="\/admin\/pds\/pds-a"/);
  assert.match(innerOfTestId(html, "account-status"), /deactivated/);
  const shared = sectionByTestId(html, "account-shared-email");
  assert.ok(shared.includes(`href="${accountPath(sibling)}"`));
  assert.ok(!shared.includes(did));

  assert.deepEqual(counted, [did]);
  assert.deepEqual(
    [
      ...sectionByTestId(html, "account-sessions").matchAll(
        /<dt>([^<]+)<\/dt>\s*<dd>(\d+)<\/dd>/g,
      ),
    ].map(([, label, count]) => [label, count]),
    [
      ["Remembered devices", "11"],
      ["OAuth sessions", "12"],
      ["OAuth grants", "13"],
      ["Password sessions", "14"],
      ["App passwords", "15"],
    ],
  );

  assert.deepEqual(asked, [did, `arrival:${did}`]);
  const operations = sectionByTestId(html, "account-operations");
  for (const shown of [
    "recovery-authorized",
    `arrival:${did}`,
    "incoming-activation",
    "com.atproto.server.activateAccount",
    "https://pds-a.example",
    "operation-1",
    "external-1",
    "execution-1",
  ])
    assert.ok(operations.includes(shown), shown);

  const unknown = await readPage(h, accountPath("did:plc:nobody"));
  assert.equal(unknown.status, 404);
  assert.match(unknown.html, /Account not found/);
  assert.equal((await readPage(h, "/admin/accounts/not-a-did")).status, 400);
});

test("an account page takes the account down and reverses it", async (t) => {
  const stub = takedownStub();
  const h = await createPolicyHarness(t, { accountActions: stub });
  stub.db = h.db;
  // Without a session the action sends the user to sign in.
  const anonymous = await fetch(`${h.origin}/admin/accounts/takedown`, {
    method: "POST",
    redirect: "manual",
  });
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get("location"), "/admin/login");

  await h.stage("pds-a");
  await h.associate("pds-a");
  await activate(h);
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const other = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "other.certified.test",
  });
  const path = accountPath(did);
  // What the form on the page posts once its box is checked.
  const formOf = (html) => {
    const names = ["csrf", "did", "applied", "target"];
    const fields = formFields(html, "/admin/accounts/takedown", names);
    assert.deepEqual([fields.did, fields.target], [did, did]);
    return fields;
  };
  const assertNeedsBox = async ({ target, ...fields }) => {
    const calls = stub.calls.length;
    for (const box of [{}, { target: other }, { target, did: other }]) {
      const refused = await h.post("/admin/accounts/takedown", {
        ...fields,
        ...box,
      });
      assert.equal(
        refused.searchParams.get("error"),
        "Check the box that names the account to confirm.",
      );
    }
    assert.equal(stub.calls.length, calls);
  };

  const before = await h.page(path);
  assert.ok(innerOfTestId(before, "account-takedown").includes("None"));
  assert.ok(!innerOfTestId(before, "account-takedown").includes("Taken down"));
  assert.match(before, /Take down account/);
  assert.doesNotMatch(before, /Reverse takedown/);

  const takeDown = formOf(before);
  assert.equal(takeDown.applied, "true");
  await assertNeedsBox(takeDown);
  const applied = await h.post("/admin/accounts/takedown", {
    ...takeDown,
    ref: "case-9",
  });
  assert.equal(applied.pathname, path);
  assert.equal(applied.searchParams.get("notice"), "Account taken down.");
  assert.deepEqual(stub.calls, [
    { actor: signedInActor, did, applied: true, ref: "case-9" },
  ]);
  const taken = await h.page(path);
  const takenText = innerOfTestId(taken, "account-takedown");
  assert.ok(takenText.includes("Taken down"));
  assert.ok(takenText.includes("case-9"));
  assert.match(taken, /Reverse takedown/);
  assert.doesNotMatch(taken, /Take down account/);
  assert.doesNotMatch(taken, /not confirmed/);

  const reverse = formOf(taken);
  assert.equal(reverse.applied, "false");
  await assertNeedsBox(reverse);
  // A PDS that cannot be reached still leaves the change in force.
  stub.pdsDown = true;
  const pending = await h.post("/admin/accounts/takedown", reverse);
  assert.equal(pending.pathname, path);
  assert.match(
    pending.searchParams.get("notice"),
    /in force at Entryway\. The PDS has not confirmed it yet; Entryway keeps trying\./,
  );
  assert.ok(
    innerOfTestId(await h.page(path), "account-takedown-pending").includes(
      "The PDS has not confirmed this yet.",
    ),
  );
  stub.pdsDown = false;
  const reversed = await h.post("/admin/accounts/takedown", reverse);
  assert.equal(reversed.pathname, path);
  assert.equal(reversed.searchParams.get("notice"), "Takedown reversed.");
  assert.ok(
    innerOfTestId(await h.page(path), "account-takedown").includes("None"),
  );

  // A form without the session's token changes nothing.
  const callsBefore = stub.calls.length;
  const refused = await h.post("/admin/accounts/takedown", {
    ...takeDown,
    csrf: "wrong",
  });
  assert.equal(refused.pathname, path);
  assert.ok(refused.searchParams.get("error"));
  assert.equal(stub.calls.length, callsBefore);

  // Only a DID is put into the redirect.
  const elsewhere = await h.post("/admin/accounts/takedown", {
    ...takeDown,
    did: "../clients",
    target: "../clients",
  });
  assert.equal(elsewhere.pathname, "/admin/accounts");
  assert.ok(elsewhere.searchParams.get("error"));
  assert.equal(stub.calls.length, callsBefore);
});

test("accounts can be read on a node that does not serve them, and not taken down", async (t) => {
  const h = await createPolicyHarness(t);
  await h.stage("pds-a");
  await h.associate("pds-a");
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const path = accountPath(did);

  assert.deepEqual(listedDids(await h.page("/admin/accounts")), [did]);
  const before = await readPage(h, path);
  assert.equal(before.status, 200);
  assert.doesNotMatch(before.html, /action="\/admin\/accounts\/takedown"/);
  assert.match(before.html, /data-testid="account-credentials-unavailable"/);
  const detail = await h.xrpc(`getAccount?did=${encodeURIComponent(did)}`);
  assert.equal(detail.credentials, null);
  assert.equal(detail.attempts, null);

  await activate(h);
  // The process still runs what it started with.
  const after = await h.page(path);
  assert.doesNotMatch(after, /action="\/admin\/accounts\//);
  const refused = await h.post("/admin/accounts/takedown", {
    csrf: extractHiddenInput(await h.page("/admin/clients"), "csrf"),
    did,
    target: did,
    applied: "true",
  });
  assert.equal(refused.pathname, path);
  assert.equal(
    refused.searchParams.get("error"),
    "Account actions are unavailable",
  );
  const unchanged = await h.xrpc(`getAccount?did=${encodeURIComponent(did)}`);
  assert.deepEqual(unchanged.takedown, detail.takedown);
});

// An uncertain attempt as the ownership store reports it.
function uncertainAttempt(overrides = {}) {
  return {
    id: "external-1",
    operationId: "operation-1",
    executionAttemptId: "execution-1",
    workerId: "worker-1",
    fence: 1,
    step: "incoming-activation",
    method: "com.atproto.server.activateAccount",
    target: "https://pds-a.example",
    state: "recovery-approved",
    result: null,
    recovery: {
      id: "authorization-1",
      version: 1,
      action: "observe",
      principal: "operator",
    },
    recoveryHistory: [],
    ...overrides,
  };
}

const TRANSFER = "11111111-1111-4111-8111-111111111111";
/** A move as the account actions report it. */
const moveOf = (did, overrides = {}) => ({
  transferId: TRANSFER,
  did,
  phase: "complete",
  sourceHostId: "pds-a",
  targetHostId: "pds-b",
  lastError: null,
  updatedAt: Date.UTC(2030, 0, 2, 3, 4, 5),
  abandoned: false,
  authorizedBy: "admin",
  ...overrides,
});

/** A console over a serving authority, with one account on pds-a. The account
 * actions are stand-ins that keep what they were asked. */
async function actionHarness(t, { serving = true } = {}) {
  const calls = [];
  const pending = new Map();
  const stub = {
    failure: null,
    sent: true,
    changed: true,
    cancelled: "abandoned",
    move: null,
    destinations: ["pds-a", "pds-b"],
  };
  const record =
    (name, answer = () => ({})) =>
    async ({ actor, ...scope }, ...given) => {
      // Nothing but the actor is there for a fleet administrator.
      assert.deepEqual(scope, {});
      const input = given.filter((value) => value !== undefined);
      calls.push({ name, actor, input });
      if (stub.failure) throw stub.failure;
      return answer(...input);
    };
  const accountActions = {
    setTakedown: record("setTakedown", (did, { applied, ref = null }) => ({
      did,
      applied,
      ref,
      confirmed: true,
    })),
    updateEmail: record("updateEmail"),
    updatePassword: record("updatePassword"),
    sendEmail: record("sendEmail", () => ({ sent: stub.sent })),
    setStatus: record("setStatus", () => ({ changed: stub.changed })),
    revokeSessions: record("revokeSessions"),
    deleteAccount: record("deleteAccount"),
    moveAccount: record("moveAccount", (did, { targetHostId, transferId }) =>
      moveOf(did, { targetHostId, transferId }),
    ),
    cancelMove: record("cancelMove", () => stub.cancelled),
    moveStatus: async () => stub.move,
    moveDestinations: async () => stub.destinations,
    approveRecovery: record("approveRecovery"),
  };
  const h = await createPolicyHarness(t, {
    ...(serving ? { accountActions } : {}),
    pendingExternalAttempt: async (resource) => pending.get(resource) ?? null,
  });
  await h.stage("pds-a");
  await h.associate("pds-a");
  if (serving) await activate(h);
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const csrf = extractHiddenInput(await h.page("/admin/clients"), "csrf");
  const basic = Buffer.from(`admin:${h.config.adminPassword}`).toString(
    "base64",
  );
  const call = async (name, body, headers) => {
    const response = await fetch(
      `${h.origin}/xrpc/org.hypercerts.entryway.admin.${name}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
    );
    return { status: response.status, body: await response.json() };
  };
  return {
    ...h,
    did,
    csrf,
    calls,
    pending,
    stub,
    call,
    asPassword: { authorization: `Basic ${basic}` },
    asSession: { cookie: cookieHeader(h.jar), "x-admin-csrf": csrf },
    /** The text shown after posting a form of the account page. */
    submitted: async (action, fields) => {
      const location = await h.post(`/admin/accounts/${action}`, {
        csrf,
        did,
        ...fields,
      });
      return {
        location,
        notice: location.searchParams.get("notice"),
        error: location.searchParams.get("error"),
      };
    },
  };
}

const awaitedAttempt = uncertainAttempt({
  state: "dispatched",
  recovery: null,
});
const recoveryRequest = (did, overrides = {}) => ({
  did,
  resource: did,
  operationId: awaitedAttempt.operationId,
  externalAttemptId: awaitedAttempt.id,
  executionAttemptId: awaitedAttempt.executionAttemptId,
  target: awaitedAttempt.target,
  dispatcherIsolationReference: "case-1/isolated",
  upstreamDrainReference: "case-1/drained",
  action: "observe",
  ...overrides,
});
/** The same from the form, where `target` is the account that the box names. */
const recoveryForm = (did) => {
  const { target: attemptTarget, ...request } = recoveryRequest(did);
  return { ...request, attemptTarget, target: did };
};
const accountProcedures = (did) => [
  ["setAccountTakedown", { did, applied: true, ref: "case-1" }],
  ["updateAccountEmail", { did, email: "new@example.test" }],
  ["updateAccountPassword", { did, password: "a long new password" }],
  ["sendAccountEmail", { did, subject: "Notice", content: "Text" }],
  ["setAccountStatus", { did, status: "deactivated" }],
  ["revokeAccountSessions", { did }],
  ["deleteAccount", { did }],
  ["moveAccount", { did, targetHostId: "pds-b", transferId: TRANSFER }],
  ["cancelAccountMove", { did, transferId: TRANSFER }],
  ["authorizeAccountRecovery", recoveryRequest(did)],
];
const handOver = (did) => {
  const { did: _did, resource, ...recovery } = recoveryRequest(did);
  return [
    ["setTakedown", did, { applied: true, ref: "case-1" }],
    ["updateEmail", did, "new@example.test"],
    ["updatePassword", did, "a long new password"],
    ["sendEmail", did, { subject: "Notice", content: "Text" }],
    ["setStatus", did, "deactivated"],
    ["revokeSessions", did],
    ["deleteAccount", did],
    ["moveAccount", did, { targetHostId: "pds-b", transferId: TRANSFER }],
    ["cancelMove", did, TRANSFER],
    ["approveRecovery", did, resource, recovery],
  ];
};

test("each account procedure names its caller, and a browser session needs its token", async (t) => {
  const h = await actionHarness(t);
  h.pending.set(h.did, awaitedAttempt);
  const { cookie } = h.asSession;
  for (const [credentials, actor] of [
    [h.asPassword, passwordActor],
    [h.asSession, signedInActor],
  ]) {
    h.calls.length = 0;
    for (const [name, body] of accountProcedures(h.did)) {
      const answer = await h.call(name, body, credentials);
      assert.equal(answer.status, 200, `${name}: ${answer.body.message}`);
    }
    assert.deepEqual(
      h.calls,
      handOver(h.did).map(([name, ...input]) => ({ name, actor, input })),
    );
  }

  h.calls.length = 0;
  for (const [name, body] of accountProcedures(h.did)) {
    for (const [headers, status, error] of [
      [{ cookie }, 403, "InvalidCsrf"],
      [{ cookie, "x-admin-csrf": "wrong" }, 403, "InvalidCsrf"],
      [{}, 401, "AuthRequired"],
    ]) {
      const refused = await h.call(name, body, headers);
      assert.equal(refused.status, status, name);
      assert.equal(refused.body.error, error, name);
    }
  }
  assert.deepEqual(h.calls, []);
});

test("account procedures refuse malformed input", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  h.pending.set(did, awaitedAttempt);
  for (const [name, body] of [
    ...accountProcedures("carol"),
    ["updateAccountEmail", { did, email: "a@" }],
    ["updateAccountEmail", { did, email: "a@example.test\r\nBcc: b" }],
    ["updateAccountEmail", { did, email: `${"a".repeat(320)}@b` }],
    ["updateAccountPassword", { did }],
    ["sendAccountEmail", { did }],
    ["sendAccountEmail", { did, content: "Text", subject: 1 }],
    ["moveAccount", { did, targetHostId: "pds-b" }],
    ["moveAccount", { did, targetHostId: "pds-b", transferId: "transfer-1" }],
    ["moveAccount", { did, transferId: TRANSFER }],
    ["moveAccount", { did, targetHostId: "../clients", transferId: TRANSFER }],
    ["cancelAccountMove", { did }],
    [
      "cancelAccountMove",
      { did, transferId: "AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA" },
    ],
    ["authorizeAccountRecovery", recoveryRequest(did, { action: "force" })],
    ["authorizeAccountRecovery", recoveryRequest(did, { target: "" })],
    [
      "authorizeAccountRecovery",
      recoveryRequest(did, { previousAuthorization: { id: "a", version: 0 } }),
    ],
  ]) {
    const refused = await h.call(name, body, h.asPassword);
    assert.equal(refused.status, 400, `${name} ${JSON.stringify(body)}`);
    assert.equal(refused.body.error, "InvalidRequest");
  }
  for (const status of [undefined, "departed", true]) {
    const refused = await h.call(
      "setAccountStatus",
      { did, status },
      h.asPassword,
    );
    assert.equal(refused.status, 400, String(status));
    assert.equal(refused.body.error, "InvalidStatus");
  }
  assert.deepEqual(h.calls, []);
});

test("the status and session forms need their box checked for the account of the page", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const other = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "other.certified.test",
  });
  const page = await h.page(accountPath(did));
  const forms = {
    status: {
      section: "account-status-change",
      call: { name: "setStatus", input: [did, "deactivated"] },
      notice: "Account deactivated. Its sessions were ended.",
    },
    sessions: {
      section: "account-sessions",
      call: { name: "revokeSessions", input: [did] },
      notice: "Sessions ended. The main password and app passwords still work.",
    },
  };
  for (const [action, { section, call, notice }] of Object.entries(forms)) {
    const shown = sectionByTestId(page, section);
    for (const named of [did, "carol.certified.test", "pds-a"])
      assert.ok(shown.includes(named), `${action} names ${named}`);
    if (action === "status")
      assert.match(
        shown,
        /use "Revoke all sessions" to end any\s+sign-in made/,
      );
    // Exactly what the page's own form posts once its box is checked.
    const { target, ...fields } = formFields(
      page,
      `/admin/accounts/${action}`,
      ["did", "target", ...(action === "status" ? ["status"] : [])],
    );
    assert.equal(target, did);

    h.calls.length = 0;
    for (const box of [{}, { target: other }, { target, did: other }]) {
      const refused = await h.submitted(action, { ...fields, ...box });
      assert.equal(
        refused.error,
        "Check the box that names the account to confirm.",
      );
    }
    const forged = await h.submitted(action, {
      ...fields,
      target,
      csrf: "wrong",
    });
    assert.ok(forged.error);
    assert.deepEqual(h.calls, [], action);

    const done = await h.submitted(action, { ...fields, target });
    assert.equal(done.notice, notice);
    assert.deepEqual(h.calls, [{ ...call, actor: signedInActor }]);
  }
});

test("a deactivated account offers reactivation, naming the deletion it cancels", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const update = (columns) =>
    h.db.update("accounts", columns, eq(h.db.tables.accounts.did, did));
  await update({ status: "deactivated" });
  const plain = await h.page(accountPath(did));
  assert.doesNotMatch(plain, /cancels the deletion/);
  assert.equal(
    formFields(plain, "/admin/accounts/status", ["status"]).status,
    "active",
  );
  await update({
    data: JSON.stringify({ deleteAfter: "2030-01-02T03:04:05.000Z" }),
  });
  assert.match(
    await h.page(accountPath(did)),
    /cancels the deletion scheduled for 2030-01-02T03:04:05\.000Z/,
  );

  const fields = { target: did, status: "active" };
  assert.equal(
    (await h.submitted("status", fields)).notice,
    "Account reactivated.",
  );
  h.stub.changed = false;
  assert.equal(
    (await h.submitted("status", fields)).notice,
    "The account was already active. Nothing was changed.",
  );
  assert.equal(
    (await h.submitted("status", { target: did, status: "deactivated" }))
      .notice,
    'The account was already deactivated. Nothing was changed. To end sign-ins made since, use "Revoke all sessions".',
  );

  // The takedown has to go first, so the page does not offer what is refused.
  await update({ takedown_ref: "case-1" });
  const taken = await h.page(accountPath(did));
  assert.doesNotMatch(taken, /action="\/admin\/accounts\/status"/);
  assert.match(taken, /Reverse the takedown before reactivating/);
  await update({ takedown_ref: null });
  await h.db.insert(
    "account_departure_holds",
    await departureHold(h.db, {
      did,
      source: "pds-a",
      now: await h.db.databaseTime(),
    }),
  );
  const held = await h.page(accountPath(did));
  assert.doesNotMatch(held, /action="\/admin\/accounts\/status"/);
  assert.match(held, /Resolve the hold before reactivating/);
});

test("changing the email or deleting needs the account's handle typed on the page", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const actions = {
    email: {
      fields: { email: "new@example.test" },
      call: { name: "updateEmail", input: [did, "new@example.test"] },
      notice: /^Email changed\. The address is unconfirmed/,
    },
    delete: {
      fields: {},
      call: { name: "deleteAccount", input: [did] },
      notice: /^Account deleted\.$/,
    },
  };
  const page = await h.page(accountPath(did));
  for (const [action, { fields, call, notice }] of Object.entries(actions)) {
    const section = sectionByTestId(page, `account-${action}`);
    for (const named of [did, "carol.certified.test", "pds-a"])
      assert.ok(section.includes(named), `${action} names ${named}`);
    assert.match(section, /Type the handle to confirm/);

    h.calls.length = 0;
    for (const typed of [
      {},
      { confirm: "" },
      { confirm: "carol" },
      { confirm: "sibling.certified.test" },
      { confirm: did },
    ]) {
      const refused = await h.submitted(action, { ...fields, ...typed });
      assert.equal(refused.location.pathname, accountPath(did));
      assert.equal(
        refused.error,
        "Type the account's handle exactly as shown to confirm.",
      );
    }
    assert.deepEqual(h.calls, [], action);

    const done = await h.submitted(action, {
      ...fields,
      confirm: "@Carol.Certified.Test",
    });
    assert.match(done.notice, notice);
    assert.deepEqual(h.calls, [{ ...call, actor: signedInActor }]);

    // The right handle does not replace the session's token.
    h.calls.length = 0;
    const forged = await h.submitted(action, {
      ...fields,
      confirm: "carol.certified.test",
      csrf: "wrong",
    });
    assert.ok(forged.error);
    assert.deepEqual(h.calls, []);
  }
});

test("the move form states what the move does, names only hosts that can take the account and needs the handle typed", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const page = await h.page(accountPath(did));
  const section = sectionByTestId(page, "account-move-form");
  const button = section.indexOf("Move account");
  for (const consequence of [
    /The owner is not asked/,
    /signs the change of the DID document with its own key/,
    /key is not one of the DID's rotation keys/,
    /<code>#atproto_kem<\/code>/,
    /Every session and every app password/,
    /for every account\s+of\s+this\s+sign-in identity/,
    /Spaces data is not copied/,
    /at most 1,000 blobs, and 256 MiB/,
    /unless this Entryway is configured otherwise/,
  ]) {
    const at = section.search(consequence);
    assert.ok(at > -1 && at < button, String(consequence));
  }
  for (const named of [did, "carol.certified.test", "pds-a"])
    assert.ok(section.includes(named), named);
  // The account's own host cannot take it.
  assert.deepEqual(
    [...section.matchAll(/<option value="([^"]+)"/g)].map(([, id]) => id),
    ["pds-b"],
  );

  const fields = {
    ...formFields(page, "/admin/accounts/move", ["did", "transferId"]),
    targetHostId: "pds-b",
  };
  assert.match(fields.transferId, /^[0-9a-f-]{36}$/);
  assert.notEqual(
    formFields(await h.page(accountPath(did)), "/admin/accounts/move", [
      "transferId",
    ]).transferId,
    fields.transferId,
  );
  for (const typed of [{}, { confirm: "carol" }, { confirm: did }]) {
    const refused = await h.submitted("move", { ...fields, ...typed });
    assert.equal(
      refused.error,
      "Type the account's handle exactly as shown to confirm.",
    );
  }
  const confirm = "carol.certified.test";
  assert.ok(
    (await h.submitted("move", { ...fields, confirm, csrf: "wrong" })).error,
  );
  assert.deepEqual(h.calls, []);

  const done = await h.submitted("move", { ...fields, confirm });
  assert.equal(done.location.pathname, accountPath(did));
  assert.equal(done.notice, "Account moved to pds-b.");
  assert.deepEqual(h.calls, [
    {
      name: "moveAccount",
      actor: signedInActor,
      input: [did, { targetHostId: "pds-b", transferId: fields.transferId }],
    },
  ]);
});

test("the move form is offered only to an account that can move, and only with a destination", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const offered = async () =>
    (await h.page(accountPath(did))).includes('action="/admin/accounts/move"');
  const { accounts } = h.db.tables;
  const update = (columns) =>
    h.db.update("accounts", columns, eq(accounts.did, did));
  assert.equal(await offered(), true);
  h.stub.destinations = ["pds-a"];
  assert.equal(await offered(), false, "no other host");
  h.stub.destinations = ["pds-b"];
  await update({ takedown_ref: "case-1" });
  assert.equal(await offered(), false, "taken down");
  await update({ takedown_ref: null });
  const transfers = createActiveDidTransferStore(h.db);
  const claim = { did, operationId: "move", transferKind: "managed" };
  await transfers.claim(claim);
  assert.equal(await offered(), false, "a move holds the account");
  await transfers.release(claim);
  assert.equal(await offered(), true);
  await h.db.insert(
    "account_departure_holds",
    await departureHold(h.db, {
      did,
      source: "pds-a",
      now: await h.db.databaseTime(),
    }),
  );
  assert.equal(await offered(), false, "departure hold");
});

test("the account page and the API show the latest move, and only an administrator's unfinished one can be cancelled", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const query = `did=${encodeURIComponent(did)}`;
  assert.deepEqual(await h.xrpc(`getAccountMove?${query}`), { move: null });
  assert.equal((await h.xrpc(`getAccount?${query}`)).move, null);
  assert.equal(
    sectionByTestId(await h.page(accountPath(did)), "account-move"),
    null,
  );

  const authorities = {
    admin: "An administrator",
    owner: "The owner",
    "host-drain": "A host drain",
  };
  for (const [authorizedBy, shownAuthority] of Object.entries(authorities))
    for (const [phase, unfinished] of [
      ["authorized", true],
      ["source-frozen", true],
      ["complete", false],
      ["refused", false],
    ]) {
      const move = moveOf(did, {
        phase,
        authorizedBy,
        lastError: "SourceChanged",
        abandoned: phase === "refused",
      });
      h.stub.move = move;
      assert.deepEqual(await h.xrpc(`getAccountMove?${query}`), { move });
      const detail = await h.xrpc(`getAccount?${query}`);
      assert.deepEqual(detail.move, move);
      assert.deepEqual(detail.moveDestinations, ["pds-b"]);
      const page = await h.page(accountPath(did));
      const shown = sectionByTestId(page, "account-move");
      for (const text of [
        phase,
        "pds-a",
        "pds-b",
        shownAuthority,
        "SourceChanged",
        "2030-01-02 03:04:05 UTC",
      ])
        assert.ok(shown.includes(text), `${authorizedBy} ${phase}: ${text}`);
      assert.equal(
        page.includes('action="/admin/accounts/move/cancel"'),
        unfinished && authorizedBy === "admin",
        `${authorizedBy} ${phase}`,
      );
    }

  const absent = await fetch(
    `${h.origin}/xrpc/org.hypercerts.entryway.admin.getAccountMove?did=did:plc:nobody`,
    { headers: h.asPassword },
  );
  assert.equal(absent.status, 404);
  assert.equal((await absent.json()).error, "AccountNotFound");
  for (const [name, body] of [
    ["moveAccount", { targetHostId: "pds-b" }],
    ["cancelAccountMove", {}],
  ]) {
    const refused = await h.call(
      name,
      { did: "did:plc:nobody", transferId: TRANSFER, ...body },
      h.asPassword,
    );
    assert.equal(refused.status, 404, name);
    assert.equal(refused.body.error, "AccountNotFound");
  }
  assert.deepEqual(h.calls, []);
});

test("the cancel form needs its box checked and says whether the move was cancelled", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  h.stub.move = moveOf(did, { phase: "authorized" });
  const { target, ...fields } = formFields(
    await h.page(accountPath(did)),
    "/admin/accounts/move/cancel",
    ["did", "transferId", "target"],
  );
  assert.equal(target, did);
  assert.equal(
    (await h.submitted("move/cancel", fields)).error,
    "Check the box that names the account to confirm.",
  );
  assert.deepEqual(h.calls, []);
  assert.equal(
    (await h.submitted("move/cancel", { ...fields, target })).notice,
    "Move cancelled.",
  );
  h.stub.cancelled = "kept";
  assert.match(
    (await h.submitted("move/cancel", { ...fields, target })).notice,
    /^The move was not cancelled\. .*, or the outcome of a request to the destination is unknown\. .*recovery of such a request\.$/,
  );
  assert.deepEqual(
    h.calls.map(({ name, actor, input }) => [name, actor, ...input]),
    Array(2).fill(["cancelMove", signedInActor, did, TRANSFER]),
  );
});

test("an account without a valid handle is confirmed by its DID", async (t) => {
  const h = await actionHarness(t);
  const did = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "handle.invalid",
  });
  assert.match(
    sectionByTestId(await h.page(accountPath(did)), "account-delete"),
    /Type the DID to confirm/,
  );
  const refused = await h.submitted("delete", {
    did,
    confirm: "handle.invalid",
  });
  assert.equal(
    refused.error,
    "Type the account's DID exactly as shown to confirm.",
  );
  assert.deepEqual(h.calls, []);
  assert.equal(
    (await h.submitted("delete", { did, confirm: did })).notice,
    "Account deleted.",
  );
  assert.deepEqual(
    h.calls.map(({ input }) => input),
    [[did]],
  );
});

test("the mail form needs its box checked and takes the longest content it offers", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const unchecked = await h.submitted("mail", { content: "Text" });
  assert.equal(
    unchecked.error,
    "Check the box that names the account to confirm.",
  );
  assert.deepEqual(h.calls, []);

  const longest = "語".repeat(16_000);
  assert.equal(
    (await h.submitted("mail", { target: did, content: longest })).notice,
    "Mail sent.",
  );
  h.stub.sent = false;
  assert.equal(
    (
      await h.submitted("mail", {
        target: did,
        subject: "Notice",
        content: "one\r\ntwo",
      })
    ).notice,
    "Delivery was not confirmed. Check the mail service before sending it again.",
  );
  assert.deepEqual(
    h.calls.map(({ input }) => input),
    [
      [did, { content: longest }],
      [did, { subject: "Notice", content: "one\ntwo" }],
    ],
  );

  // JSON writes this character as six bytes.
  const escaped = "\u0001".repeat(16_000);
  const { status } = await h.call(
    "sendAccountEmail",
    { did, content: escaped },
    h.asPassword,
  );
  assert.equal(status, 200);
  assert.equal(h.calls.at(-1).input[1].content, escaped);
});

test("the account page posts exactly the pending attempt and its earlier authorization", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const references = {
    dispatcherIsolationReference: "case-1/isolated",
    upstreamDrainReference: "case-1/drained",
  };
  const resource = `arrival:${did}`;
  const names = [
    "resource",
    "operationId",
    "externalAttemptId",
    "executionAttemptId",
    "attemptTarget",
    "target",
    "previousAuthorizationId",
    "previousAuthorizationVersion",
  ];
  const { did: _did, resource: _resource, ...observed } = recoveryRequest(did);
  for (const [attempt, action, expected] of [
    [awaitedAttempt, "observe", observed],
    [
      uncertainAttempt(),
      "retry-if-safe",
      {
        ...observed,
        action: "retry-if-safe",
        previousAuthorization: { id: "authorization-1", version: 1 },
      },
    ],
  ]) {
    h.pending.set(resource, attempt);
    h.calls.length = 0;
    const page = await h.page(accountPath(did));
    const { target, ...fields } = {
      ...formFields(page, "/admin/accounts/recovery", names),
      ...references,
      action,
    };
    assert.equal(target, did);
    for (const box of [{}, { target: fields.attemptTarget }]) {
      const refused = await h.submitted("recovery", { ...fields, ...box });
      assert.equal(
        refused.error,
        "Check the box that names the account to confirm.",
      );
    }
    assert.deepEqual(h.calls, []);
    const done = await h.submitted("recovery", { ...fields, target });
    assert.equal(
      done.notice,
      "Recovery authorized. Retry the saved operation.",
    );
    assert.deepEqual(h.calls, [
      {
        name: "approveRecovery",
        actor: signedInActor,
        input: [did, resource, expected],
      },
    ]);
  }
  // An attempt that may already be sent again has nothing left to authorize.
  h.pending.set(
    resource,
    uncertainAttempt({
      recovery: { id: "authorization-2", version: 2, action: "retry-if-safe" },
    }),
  );
  assert.doesNotMatch(
    await h.page(accountPath(did)),
    /action="\/admin\/accounts\/recovery"/,
  );
});

test("recovery is authorized only for the attempt that is pending on the named account", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  const other = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "other.certified.test",
  });
  h.pending.set(did, awaitedAttempt);
  h.pending.set(`arrival:${other}`, awaitedAttempt);
  const authorize = (body) =>
    h.call("authorizeAccountRecovery", body, h.asPassword);

  for (const changed of [
    { operationId: "operation-2" },
    { externalAttemptId: "external-2" },
    { executionAttemptId: "execution-2" },
    { target: "https://pds-b.example" },
    // Nothing is pending there.
    { resource: `arrival:${did}` },
    { did: other, resource: other },
  ]) {
    const refused = await authorize(recoveryRequest(did, changed));
    assert.equal(refused.status, 409, JSON.stringify(changed));
    assert.deepEqual(refused.body, {
      error: "OperationConflict",
      message: "The attempt changed. Reload the account page.",
    });
  }
  // The attempt of one account through the page of another.
  for (const resource of [`arrival:${other}`, other]) {
    const refused = await authorize(recoveryRequest(did, { resource }));
    assert.equal(refused.status, 400, resource);
  }
  const absent = await authorize(recoveryRequest("did:plc:nobody"));
  assert.equal(absent.status, 404);
  assert.equal(absent.body.error, "AccountNotFound");
  assert.deepEqual(h.calls, []);

  const arrival = recoveryRequest(other, { resource: `arrival:${other}` });
  assert.deepEqual((await authorize(arrival)).body, {
    status: "recovery-authorized",
  });
  assert.deepEqual(
    h.calls.map(({ input }) => input.slice(0, 2)),
    [[other, `arrival:${other}`]],
  );
});

test("a posted address, subject or content reaches no URL, page or log line", async (t) => {
  const h = await actionHarness(t);
  const { did } = h;
  h.pending.set(did, awaitedAttempt);
  const secrets = {
    email: "secret.address@example.test",
    subject: "secret subject",
    content: "secret content",
  };
  const forms = [
    [
      "email",
      { email: secrets.email, confirm: "carol.certified.test" },
      /^Email changed/,
    ],
    [
      "mail",
      { subject: secrets.subject, content: secrets.content, target: did },
      /^Mail sent/,
    ],
    ["delete", { confirm: "carol.certified.test" }, /^Account deleted/],
    ["recovery", recoveryForm(did), /^Recovery authorized/],
  ];
  const logged = [];
  t.mock.method(console, "error", (...line) => logged.push(line.join(" ")));
  const assertSilent = async (location) => {
    const next = await h.page(`${location.pathname}${location.search}`);
    for (const value of Object.values(secrets)) {
      assert.ok(!decodeURIComponent(location.search).includes(value));
      assert.ok(!next.includes(value));
      assert.ok(!logged.join("\n").includes(value));
    }
  };
  for (const [action, fields, notice] of forms) {
    const done = await h.submitted(action, fields);
    assert.match(done.notice, notice);
    await assertSilent(done.location);
  }
  // A database error repeats the values of its statement in its message.
  h.stub.failure = new Error(
    `Failed query: insert into t values (?) params: ${Object.values(secrets)}`,
  );
  for (const [action, fields] of forms) {
    const failed = await h.submitted(action, fields);
    assert.equal(failed.error, "The admin action could not be completed.");
    await assertSilent(failed.location);
  }
  assert.equal(logged.length, forms.length);
});

test("a refusal of the account operation keeps its status and code", async (t) => {
  const h = await actionHarness(t);
  h.stub.failure = new DomainError(
    "OperationPending",
    409,
    "Finish the pending account operation before requesting another",
  );
  const refused = await h.call(
    "updateAccountEmail",
    { did: h.did, email: "new@example.test" },
    h.asPassword,
  );
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "OperationPending");

  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(JSON.parse(line)));
  const form = await h.submitted("delete", { confirm: "carol.certified.test" });
  assert.equal(form.error, h.stub.failure.message);
  assert.deepEqual(
    logged.map(({ status, code }) => ({ status, code })),
    [{ status: 409, code: "OperationPending" }],
  );
});

test("a failure of the mail service keeps its status and says the mail may be lost", async (t) => {
  const h = await actionHarness(t);
  h.stub.failure = new MailDeliveryError();
  const logged = [];
  t.mock.method(console, "error", (line) => logged.push(JSON.parse(line)));
  const form = await h.submitted("mail", { target: h.did, content: "Text" });
  assert.equal(
    form.error,
    "The mail service failed, and the mail may not have been sent. Check it before sending the mail again.",
  );
  assert.deepEqual(
    logged.map(({ status, code }) => ({ status, code })),
    [{ status: 503, code: "MailDeliveryFailed" }],
  );
});

test("the account page offers only the actions its state allows, and never a password form", async (t) => {
  const h = await actionHarness(t);
  const offered = async (did) => {
    const page = await h.page(accountPath(did));
    assert.doesNotMatch(page, /type="password"|name="password"/);
    const actions = [
      ...page.matchAll(/action="\/admin\/accounts\/([a-z]+)"/g),
    ].map(([, action]) => action);
    // The takedown text points to the delete form only when there is one.
    assert.equal(
      page.includes("Delete an account below"),
      actions.includes("delete"),
    );
    return actions;
  };
  const everything = [
    "sessions",
    "status",
    "move",
    "email",
    "mail",
    "takedown",
    "delete",
  ];
  const expected = {
    active: everything,
    deactivated: everything.filter((action) => action !== "move"),
    provisioning: ["mail"],
    departed: [],
    deleted: [],
  };
  let seed = 10;
  for (const [status, actions] of Object.entries(expected)) {
    const did = await insertAccountWithClaim(h.db, {
      seed: (seed += 1),
      handle: `${status}.certified.test`,
      status,
    });
    assert.deepEqual(await offered(did), actions, status);
  }
});

test("a node that does not serve accounts offers no account action and refuses each one", async (t) => {
  const h = await actionHarness(t, { serving: false });
  const { did } = h;
  h.pending.set(did, awaitedAttempt);
  assert.doesNotMatch(
    await h.page(accountPath(did)),
    /action="\/admin\/accounts\//,
  );
  for (const [name, body] of accountProcedures(did)) {
    const refused = await h.call(name, body, h.asPassword);
    assert.equal(refused.status, 503, name);
    assert.equal(refused.body.message, "Account actions are unavailable");
  }
  const confirm = "carol.certified.test";
  for (const [action, fields] of [
    ["takedown", { applied: "true", target: did }],
    ["email", { email: "new@example.test", confirm }],
    ["mail", { content: "Text", target: did }],
    ["status", { status: "deactivated", target: did }],
    ["sessions", { target: did }],
    ["move", { targetHostId: "pds-b", transferId: TRANSFER, confirm }],
    ["move/cancel", { transferId: TRANSFER, target: did }],
    ["delete", { confirm }],
    ["recovery", recoveryForm(did)],
  ])
    assert.equal(
      (await h.submitted(action, fields)).error,
      "Account actions are unavailable",
      action,
    );
});

test("listAccounts and getAccount answer administrators only", async (t) => {
  const credentials = {
    devices: 1,
    oauthSessions: 2,
    oauthGrants: 3,
    passwordSessions: 4,
    appPasswords: 5,
  };
  const h = await createPolicyHarness(t, {
    accountCredentials: async () => credentials,
    pendingExternalAttempt: async (resource) =>
      resource.startsWith("arrival:")
        ? uncertainAttempt({
            id: "external-2",
            state: "dispatched",
            recovery: null,
          })
        : uncertainAttempt(),
  });
  await h.stage("pds-a");
  const newestFirst = [];
  for (let seed = 1; seed <= 5; seed++)
    newestFirst.unshift(
      await insertAccountWithClaim(h.db, {
        seed,
        handle: `user${seed}.certified.test`,
        email: "shared@example.test",
      }),
    );
  const [did] = newestFirst;
  await h.db.insert("active_did_transfers", {
    did,
    operation_id: "transfer-1",
    transfer_kind: "managed",
  });
  const now = await h.db.databaseTime();
  await h.db.insert(
    "account_departure_holds",
    await departureHold(h.db, { did, source: "pds-a", now }),
  );

  const pages = [];
  let cursor;
  do {
    const page = await h.xrpc(
      `listAccounts?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
    );
    pages.push(page.accounts.map((account) => account.did));
    cursor = page.cursor;
  } while (cursor && pages.length < 5);
  assert.deepEqual(pages, [
    newestFirst.slice(0, 2),
    newestFirst.slice(2, 4),
    newestFirst.slice(4),
  ]);
  const held = await h.xrpc("listAccounts?attention=departureHold");
  assert.deepEqual(held.accounts, [
    {
      did,
      handle: "user5.certified.test",
      email: "shared@example.test",
      emailConfirmed: true,
      hostId: "pds-a",
      status: "active",
      attention: ["departureHold", "transfer"],
    },
  ]);

  const detail = await h.xrpc(`getAccount?did=${encodeURIComponent(did)}`);
  assert.equal(detail.did, did);
  assert.deepEqual(detail.transfer, { kind: "managed" });
  assert.equal(detail.departureHold.createdAt, now);
  assert.equal(detail.sharedEmailAccounts.length, 4);
  assert.deepEqual(detail.credentials, credentials);
  assert.deepEqual(detail.attempts, [
    {
      resource: did,
      status: "recovery-authorized",
      operationId: "operation-1",
      externalAttemptId: "external-1",
      executionAttemptId: "execution-1",
      workerId: "worker-1",
      step: "incoming-activation",
      method: "com.atproto.server.activateAccount",
      target: "https://pds-a.example",
      authorization: { id: "authorization-1", version: 1, action: "observe" },
    },
    {
      resource: `arrival:${did}`,
      status: "recovery-required",
      operationId: "operation-1",
      externalAttemptId: "external-2",
      executionAttemptId: "execution-1",
      workerId: "worker-1",
      step: "incoming-activation",
      method: "com.atproto.server.activateAccount",
      target: "https://pds-a.example",
      authorization: null,
    },
  ]);

  const call = async (name, headers) => {
    const response = await fetch(
      `${h.origin}/xrpc/org.hypercerts.entryway.admin.${name}`,
      { headers },
    );
    return { status: response.status, body: await response.json() };
  };
  const basic = (password) => ({
    authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
  });
  for (const name of ["listAccounts", `getAccount?did=${did}`]) {
    const session = await call(name, { cookie: cookieHeader(h.jar) });
    assert.equal(session.status, 200, name);
    for (const headers of [{}, basic("wrong-password")]) {
      const refused = await call(name, headers);
      assert.equal(refused.status, 401, name);
      assert.equal(refused.body.error, "AuthRequired", name);
    }
  }
  const admin = basic(h.config.adminPassword);
  for (const name of [
    "listAccounts?status=bogus",
    "listAccounts?attention=bogus",
    "listAccounts?emailConfirmed=maybe",
    "listAccounts?limit=101",
    "listAccounts?limit=0",
    "listAccounts?hostId=a%20b",
    "listAccounts?q=a%00@b.co",
    "listAccounts?q=@@bad",
    "listAccounts?q=@",
    "getAccount",
    "getAccount?did=carol",
  ]) {
    const refused = await call(name, admin);
    assert.equal(refused.status, 400, name);
    assert.equal(refused.body.error, "InvalidRequest", name);
  }
  const unknown = await call("getAccount?did=did:plc:nobody", admin);
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error, "AccountNotFound");
});

test("an account search reads its term as a DID, an email address or a handle, whole or in part", async (t) => {
  const h = await createPolicyHarness(t);
  // Lookalikes that a wildcard, a wrong case or an exact match would confuse.
  const under = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "zulu.certified.test",
    email: "a_b@one.test",
  });
  const letter = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "a-b.certified.test",
    email: "axb@one.test",
  });
  const alice = await insertAccountWithClaim(h.db, {
    seed: 3,
    handle: "alice.certified.test",
    email: "carol@one.test",
  });
  const carol = await insertAccountWithClaim(h.db, {
    seed: 4,
    handle: "carol.certified.test",
    email: "alice@one.test.example",
  });
  await h.db.update(
    "accounts",
    { data: JSON.stringify({ emailVerified: false }) },
    eq(h.db.tables.accounts.did, carol),
  );
  const list = async (query) =>
    (await h.xrpc(`listAccounts?${new URLSearchParams(query)}`)).accounts.map(
      ({ did }) => did,
    );
  for (const [q, expected] of [
    [alice, [alice]],
    // One character short of a whole DID, and valid as a DID by itself.
    [
      alice.slice(0, -1),
      [carol, alice, letter, under].filter((did) =>
        did.startsWith(alice.slice(0, -1)),
      ),
    ],
    ["did:plc:aaaa", [carol, alice, letter, under]],
    ["did:plc:AAAA", []],
    ["did:plc:aaa", []],
    ["carol@one.test", [alice]],
    ["Carol@One.test", [alice]],
    ["alice@one", [carol]],
    ["alice@", [carol]],
    // What could be a whole address is not read as the start of a longer one.
    ["alice@one.test", []],
    ["a_b@", [under]],
    ["alice", [carol, alice]],
    ["@Alice", [carol, alice]],
    ["a-b", [letter]],
    ["a_", [under]],
    ["100%", []],
  ])
    assert.deepEqual(await list({ q }), expected, q);
  assert.deepEqual(await list({ emailConfirmed: "false" }), [carol]);
  assert.deepEqual(await list({ emailConfirmed: "true", q: "alice" }), [alice]);

  // The page offers the filter and carries it with the others.
  const page = await h.page(
    "/admin/accounts?hostId=pds-a&emailConfirmed=false",
  );
  assert.deepEqual(listedDids(page), [carol]);
  assert.match(page, /<option value="false" selected[^>]*>\s*Unconfirmed/);
});

test("a sign-in callback counts only in the browser that began it", async (t) => {
  const { origin, db } = await createAdminHarness(t);
  const begin = async () => {
    const page = await fetch(`${origin}/admin/login`);
    const jar = extractCookies(page);
    const response = await fetch(`${origin}/admin/login`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieHeader(jar),
      },
      body: new URLSearchParams({
        csrf: extractHiddenInput(await page.text(), "csrf"),
        handle: SEED_DID,
      }),
      redirect: "manual",
    });
    const { searchParams } = new URL(response.headers.get("location"));
    return { flow: extractCookies(response).entryway_admin_flow, searchParams };
  };
  const other = await begin();
  for (const [flow, state] of [
    [null, null],
    [other.flow, null],
    [null, "missing"],
  ]) {
    const { searchParams } = await begin();
    if (state === "missing") searchParams.delete("state");
    const response = await fetch(
      `${origin}/admin/oauth/callback?${searchParams}`,
      {
        headers: flow ? { cookie: `entryway_admin_flow=${flow}` } : {},
        redirect: "manual",
      },
    );
    assert.equal(response.status, 400);
    assert.equal(extractCookies(response).entryway_admin_session, undefined);
  }
  assert.deepEqual(await db.read("admin_sessions"), []);
});

test("a refused account search does not repeat the term", async (t) => {
  const { origin, config } = await createAdminHarness(t);
  const authorization = `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`;
  for (const query of [
    { q: "secret.marker@@bad" },
    { q: "did:secret.marker" },
    { q: "secret.marker x" },
    { q: "secret.marker @example.test" },
    { q: "secret.marker@example.test@" },
    { q: "did:plc:secret.marker/x" },
    { q: "secret.marker", emailConfirmed: "secret.marker" },
    { q: "secret.marker@example.test", cursor: "x" },
    { q: "secret.marker@example.test", status: "secret.marker" },
  ]) {
    const response = await fetch(
      `${origin}/xrpc/org.hypercerts.entryway.admin.listAccounts?${new URLSearchParams(query)}`,
      { headers: { authorization } },
    );
    const body = await response.text();
    assert.equal(response.status, 400, body);
    assert.equal(JSON.parse(body).error, "InvalidRequest");
    if (Object.keys(query).length === 1)
      assert.equal(
        JSON.parse(body).message,
        "Search by a DID, an email address, or the start of a DID, email address or handle",
      );
    assert.doesNotMatch(body, /secret\.marker/);
  }
});

test("a PDS page links to the accounts on that PDS", async (t) => {
  const h = await createPolicyHarness(t);
  await h.stage("pds-a");
  assert.ok(
    (await h.page("/admin/pds/pds-a")).includes(
      'href="/admin/accounts?hostId=pds-a"',
    ),
  );
});

test("account detail page keeps takedown controls when diagnostics fail and trims q for pagination", async (t) => {
  const h = await createPolicyHarness(t, {
    accountCredentials: async () => {
      throw new Error("credential store unavailable");
    },
    pendingExternalAttempt: async () => {
      throw new Error("ownership store unavailable");
    },
  });
  await h.stage("pds-a");
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "resilient.example.test",
    email: "resilient@example.test",
  });
  const html = await h.page(`/admin/accounts/${encodeURIComponent(did)}`);
  assert.match(html, /resilient\.example\.test/);
  assert.match(html, /Not available on this node|Unavailable/);
  // Leading spaces on q are normalized in filters and rejected when raw > 320 chars.
  const padded = await fetch(
    `${h.origin}/admin/accounts?q=${encodeURIComponent("   resilient")}`,
    { headers: { cookie: cookieHeader(h.jar) } },
  );
  assert.equal(padded.status, 200);
  const paddedHtml = await padded.text();
  assert.match(paddedHtml, /value="resilient"/);
  const tooLong = await fetch(
    `${h.origin}/xrpc/org.hypercerts.entryway.admin.listAccounts?q=${encodeURIComponent(`${" ".repeat(320)}resilient`)}`,
    {
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${h.config.adminPassword}`).toString("base64")}`,
      },
    },
  );
  assert.equal(tooLong.status, 400);
});

const inviteUrl = "/admin/invites";
const listedCodes = (html) =>
  [...html.matchAll(/data-testid="invite-row-([^"]+)"/g)].map(
    ([, code]) => code,
  );

/** Calls XRPC methods with the credentials each call names. */
async function xrpcCallers(h) {
  const csrf = extractHiddenInput(await h.page("/admin/clients"), "csrf");
  const call = async (name, body, headers) => {
    const response = await fetch(
      `${h.origin}/xrpc/org.hypercerts.entryway.admin.${name}`,
      {
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
        headers: { "content-type": "application/json", ...headers },
      },
    );
    return { status: response.status, body: await response.json() };
  };
  const basic = Buffer.from(`admin:${h.config.adminPassword}`).toString(
    "base64",
  );
  return {
    csrf,
    call,
    asPassword: { authorization: `Basic ${basic}` },
    asSession: { cookie: cookieHeader(h.jar), "x-admin-csrf": csrf },
  };
}

/** A console that serves invite codes, with an account on pds-a. pds-b is
 * staged only, so no code can be bound to it. */
async function inviteHarness(t, options) {
  const h = await createPolicyHarness(t, { servesInvites: true, ...options });
  await h.stage("pds-a");
  await h.associate("pds-a");
  await h.stage("pds-b");
  await activate(h);
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  return { ...h, did, ...(await xrpcCallers(h)) };
}

test("the invites page creates, filters, pages and disables codes, and puts none in a URL", async (t) => {
  const h = await inviteHarness(t, { inviteCodeRequired: true });
  const { csrf, did } = h;
  assert.match(await h.page(inviteUrl), /A new account needs an invite code/);
  assert.match(await h.page(inviteUrl), /data-testid="invites-empty"/);

  const locations = [];
  const post = async (action, fields) => {
    const location = await h.post(`${inviteUrl}/${action}`, {
      csrf,
      ...fields,
    });
    locations.push(location.href);
    return location;
  };
  const one = await post("create", {
    hostId: "pds-a",
    codeCount: "1",
    useCount: "2",
    forAccount: did,
  });
  assert.equal(one.pathname, inviteUrl);
  assert.equal(one.searchParams.get("notice"), "1 code created.");
  const [bound] = listedCodes(await h.page(inviteUrl));
  assert.deepEqual(
    (({ hostId, forAccount, createdByDid, available }) => ({
      hostId,
      forAccount,
      createdByDid,
      available,
    }))(await h.db.get("entryway:invites", bound)),
    { hostId: "pds-a", forAccount: did, createdByDid: SEED_DID, available: 2 },
  );
  for (let batch = 0; batch < 2; batch += 1)
    assert.equal(
      (
        await post("create", {
          hostId: "",
          codeCount: "60",
          useCount: "1",
          forAccount: "",
        })
      ).searchParams.get("notice"),
      "60 codes created.",
    );

  // 121 codes: a page of 100 and the rest.
  const first = await h.page(inviteUrl);
  const next = /href="([^"]+)" data-testid="invites-next"/
    .exec(first)[1]
    .replaceAll("&amp;", "&");
  locations.push(next);
  const second = await h.page(next);
  assert.doesNotMatch(second, /data-testid="invites-next"/);
  const all = [...listedCodes(first), ...listedCodes(second)];
  assert.equal(listedCodes(first).length, 100);
  assert.equal(new Set(all).size, 121);
  assert.equal(all.at(-1), bound);
  assert.deepEqual(listedCodes(await h.page(`${inviteUrl}?hostId=pds-a`)), [
    bound,
  ]);

  const disabled = await post("disable", { code: bound });
  assert.equal(
    disabled.searchParams.get("notice"),
    "The code can no longer start a sign-up. A sign-up that already started with it can still finish.",
  );
  assert.equal((await h.db.get("entryway:invites", bound)).disabled, true);
  const after = await h.page(`${inviteUrl}?hostId=pds-a`);
  assert.match(after, />disabled</);
  assert.doesNotMatch(after, /action="\/admin\/invites\/disable"/);

  // A refusal carries no code either.
  const logged = [];
  t.mock.method(console, "error", (...line) => logged.push(line.join(" ")));
  for (const [action, fields] of [
    ["create", { codeCount: "101", useCount: "1" }],
    ["create", { codeCount: "1", useCount: "1", hostId: "pds-b" }],
    ["create", { codeCount: "1", useCount: "1", forAccount: all[0] }],
    ["disable", { code: all[0], csrf: "wrong" }],
    ["create", { codeCount: "1", useCount: "1", csrf: "" }],
  ])
    assert.ok(
      (await post(action, fields)).searchParams.get("error"),
      JSON.stringify(fields),
    );
  assert.equal(logged.length, 5);
  assert.equal((await h.db.list("entryway:invites")).length, 121);
  assert.equal((await h.db.get("entryway:invites", all[0])).disabled, false);
  for (const code of all) {
    assert.ok(!locations.some((location) => location.includes(code)));
    assert.ok(!logged.join("\n").includes(code));
  }
});

test("the invites page says when no code is needed, and a PDS page links to its codes", async (t) => {
  const h = await inviteHarness(t);
  const page = await h.page(`${inviteUrl}?hostId=pds-a`);
  assert.match(page, /A new account does not need an invite code/);
  const createForm = page.slice(
    page.indexOf('data-testid="invites-create"'),
    page.indexOf('data-testid="invites-filter"'),
  );
  assert.match(createForm, /<option value="pds-a"/);
  assert.doesNotMatch(createForm, /<option value="pds-b"/);
  assert.ok(
    (await h.page("/admin/pds/pds-a")).includes(
      'href="/admin/invites?hostId=pds-a"',
    ),
  );
  const refused = await readPage(h, `${inviteUrl}?cursor=secret-code`);
  assert.equal(refused.status, 400);
  assert.doesNotMatch(refused.html, /secret-code/);
  const visitor = await fetch(`${h.origin}${inviteUrl}`, {
    redirect: "manual",
  });
  assert.equal(visitor.status, 303);
  assert.equal(visitor.headers.get("location"), "/admin/login");
});

test("the invite procedures name their caller, refuse unfit hosts and need a session token", async (t) => {
  const h = await inviteHarness(t);
  const { did } = h;
  for (const [credentials, actorDid] of [
    [h.asPassword, null],
    [h.asSession, SEED_DID],
  ]) {
    const created = await h.call(
      "createInviteCodes",
      {
        codeCount: 2,
        useCount: 1,
        forAccounts: ["admin", did],
        hostId: "pds-a",
      },
      credentials,
    );
    assert.equal(created.status, 200, created.body.message);
    assert.deepEqual(
      created.body.codes.map(({ account, codes }) => [account, codes.length]),
      [
        ["admin", 2],
        [did, 2],
      ],
    );
    const { codes } = created.body.codes[0];
    const listed = await h.call(
      "listInviteCodes?hostId=pds-a&limit=4",
      undefined,
      credentials,
    );
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.body.codes.map(({ createdByDid }) => createdByDid),
      Array(4).fill(actorDid),
    );
    const disabled = await h.call(
      "disableInviteCodes",
      { codes: [codes[0], "spike-unknown"], accounts: [did] },
      credentials,
    );
    assert.deepEqual(disabled, { status: 200, body: {} });
    const row = await h.db.get("entryway:invites", codes[0]);
    assert.deepEqual([row.disabled, row.disabledByDid], [true, actorDid]);
    assert.equal(
      (await h.db.get("entryway:invites", codes[1])).disabled,
      false,
    );
  }

  const before = await h.db.list("entryway:invites");
  const { cookie } = h.asSession;
  for (const [name, body] of [
    ["createInviteCodes", { useCount: 1 }],
    ["disableInviteCodes", { accounts: [did] }],
  ]) {
    assert.equal((await h.call(name, body, { cookie })).status, 403);
    assert.equal((await h.call(name, body, {})).status, 401);
  }
  assert.equal((await h.call("listInviteCodes", undefined, {})).status, 401);

  await h.db.update(
    "pds_hosts",
    { lifecycle: "retired" },
    eq(h.db.tables.pds_hosts.id, "pds-a"),
  );
  for (const [body, status, error] of [
    [{ useCount: 1, hostId: "pds-a" }, 404, "NotFound"],
    [{ useCount: 1, hostId: "pds-b" }, 404, "NotFound"],
    [{ useCount: 1, hostId: "pds-unknown" }, 404, "NotFound"],
    [{ useCount: 1, hostId: "../pds-a" }, 400, "InvalidRequest"],
    [{ useCount: 1, hostId: null }, 400, "InvalidRequest"],
    [{ useCount: 0 }, 400, "InvalidRequest"],
    [{ useCount: 1, pdsId: "pds-a" }, 400, "InvalidRequest"],
    [{ useCount: 1, forAccounts: ["carol"] }, 400, "InvalidRequest"],
    [{ useCount: 1, forAccounts: did }, 400, "InvalidRequest"],
    [{ useCount: 1, forAccounts: ["did:plc:unknown"] }, 400, "AccountNotFound"],
  ]) {
    const refused = await h.call("createInviteCodes", body, h.asPassword);
    assert.deepEqual(
      [refused.status, refused.body.error],
      [status, error],
      JSON.stringify(body),
    );
  }
  for (const body of [
    {},
    { codes: [] },
    { codes: "spike" },
    { codes: [1] },
    { accounts: ["admin"] },
    { accounts: [did], hostId: "pds-a" },
    { accounts: ["carol"] },
    { codes: Array(501).fill("spike") },
  ])
    assert.equal(
      (await h.call("disableInviteCodes", body, h.asPassword)).status,
      400,
      JSON.stringify(body),
    );
  for (const query of ["limit=0", "limit=501", "limit=1e2", "cursor=x"])
    assert.equal(
      (await h.call(`listInviteCodes?${query}`, undefined, h.asPassword))
        .status,
      400,
      query,
    );
  assert.deepEqual(await h.db.list("entryway:invites"), before);
});

test("a node that does not serve accounts has no invite codes to offer", async (t) => {
  const h = await createPolicyHarness(t);
  const page = await h.page(inviteUrl);
  assert.match(page, /Invite codes are available once the authority/);
  assert.doesNotMatch(page, /action="\/admin\/invites/);
  const csrf = extractHiddenInput(await h.page("/admin/clients"), "csrf");
  for (const [action, fields] of [
    ["create", { codeCount: "1", useCount: "1" }],
    ["disable", { code: "spike-unknown" }],
  ])
    assert.equal(
      (
        await h.post(`${inviteUrl}/${action}`, { csrf, ...fields })
      ).searchParams.get("error"),
      "Invite codes are unavailable until the authority is activated and Entryway is restarted",
    );
  const { config, origin } = h;
  const basic = Buffer.from(`admin:${config.adminPassword}`).toString("base64");
  const listed = await fetch(
    `${origin}/xrpc/org.hypercerts.entryway.admin.listInviteCodes`,
    { headers: { authorization: `Basic ${basic}` } },
  );
  assert.equal(listed.status, 503);
});

test("a reserved one-use invite can still be disabled from /admin/invites", async (t) => {
  const h = await inviteHarness(t);
  const created = await h.call(
    "createInviteCodes",
    { useCount: 1, codeCount: 1, hostId: "pds-a" },
    h.asSession,
  );
  assert.equal(created.status, 200);
  const [code] = created.body.codes[0].codes;
  // Simulate a failed/uncompleted sign-up that reserved the single use.
  const stored = await h.db.get("entryway:invites", code);
  await h.db.set("entryway:invites", code, { ...stored, remaining: 0 });
  const html = await h.page(inviteUrl);
  assert.doesNotMatch(html, /used up/);
  assert.match(html, new RegExp(`name="code" value="${code}"`));
  const disabled = await fetch(`${h.origin}/admin/invites/disable`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(h.jar),
    },
    body: new URLSearchParams({ csrf: h.csrf, code }),
    redirect: "manual",
  });
  assert.equal(disabled.status, 303);
  const after = await h.page(inviteUrl);
  assert.match(after, /disabled/);
});

const groupsUrl = "/admin/operators";

/** A console with two staged hosts and no group. */
async function groupHarness(t) {
  const h = await createPolicyHarness(t);
  await h.stage("pds-a");
  await h.stage("pds-b");
  return { ...h, ...(await xrpcCallers(h)) };
}

test("the operator group methods name their caller, need a credential and refuse malformed input", async (t) => {
  const h = await groupHarness(t);
  const groups = [];
  for (const [credentials, actorDid] of [
    [h.asPassword, null],
    [h.asSession, SEED_DID],
  ]) {
    const succeed = async (name, body) => {
      const answer = await h.call(name, body, credentials);
      assert.equal(answer.status, 200, `${name}: ${answer.body.message}`);
      return answer.body;
    };
    const { group } = await succeed("createOperatorGroup", {
      name: `  Ops ${groups.length} `,
      description: "One\r\ntwo",
    });
    groups.push(group.id);
    assert.deepEqual(
      [group.name, group.description, group.createdByDid],
      [`Ops ${groups.length - 1}`, "One\ntwo", actorDid],
    );
    const groupId = group.id;
    assert.deepEqual(
      await succeed("addOperatorGroupMember", {
        groupId,
        handle: "bob.example.test",
      }),
      { did: SECOND_DID, resolvedHandle: "bob.example.test" },
    );
    assert.deepEqual(
      await succeed("addOperatorGroupMember", { groupId, did: OUTSIDER_DID }),
      { did: OUTSIDER_DID, resolvedHandle: null },
    );
    assert.deepEqual(
      await succeed("grantOperatorGroupPds", { groupId, hostId: "pds-a" }),
      {},
    );
    const read = await succeed(`getOperatorGroup?groupId=${groupId}`);
    assert.deepEqual(
      new Map(read.group.members.map((member) => [member.did, member])),
      new Map(
        [SECOND_DID, OUTSIDER_DID].map((did) => [
          did,
          {
            did,
            addedByDid: actorDid,
            createdAt: read.group.members.find((member) => member.did === did)
              .createdAt,
          },
        ]),
      ),
    );
    assert.deepEqual(
      read.group.hosts.map(({ hostId, grantedByDid }) => [
        hostId,
        grantedByDid,
      ]),
      [["pds-a", actorDid]],
    );
    const listed = (await succeed("listOperatorGroups")).groups.find(
      ({ id }) => id === groupId,
    );
    assert.deepEqual([listed.members, listed.hosts], [2, 1]);

    assert.deepEqual(
      await succeed("removeOperatorGroupMember", {
        groupId,
        did: OUTSIDER_DID,
      }),
      {},
    );
    assert.deepEqual(
      await succeed("revokeOperatorGroupPds", { groupId, hostId: "pds-a" }),
      {},
    );
    // Without a description, the update removes the stored one.
    const updated = await succeed("updateOperatorGroup", {
      groupId,
      name: `Night ${groups.length}`,
    });
    assert.deepEqual(
      [updated.group.description, updated.group.members.length],
      [null, 1],
    );
    assert.deepEqual(updated.group.hosts, []);
  }

  const [groupId, otherId] = groups;
  const before = await h.db.read("operator_groups");
  const { cookie } = h.asSession;
  const requests = [
    ["createOperatorGroup", { name: "New" }],
    ["updateOperatorGroup", { groupId, name: "New" }],
    ["deleteOperatorGroup", { groupId }],
    ["addOperatorGroupMember", { groupId, did: OUTSIDER_DID }],
    ["removeOperatorGroupMember", { groupId, did: SECOND_DID }],
    ["grantOperatorGroupPds", { groupId, hostId: "pds-a" }],
    ["revokeOperatorGroupPds", { groupId, hostId: "pds-a" }],
  ];
  for (const [name, body] of requests) {
    const withoutToken = await h.call(name, body, { cookie });
    assert.deepEqual(
      [withoutToken.status, withoutToken.body.error],
      [403, "InvalidCsrf"],
      name,
    );
    assert.equal((await h.call(name, body, {})).status, 401, name);
    // An ignored key would hide that the request asked for something else.
    const unknownKey = await h.call(
      name,
      { ...body, scope: "all" },
      h.asPassword,
    );
    assert.equal(unknownKey.status, 400, name);
  }
  for (const name of [
    "listOperatorGroups",
    `getOperatorGroup?groupId=${groupId}`,
  ])
    assert.equal((await h.call(name, undefined, {})).status, 401, name);

  const unknown = "00000000-0000-4000-8000-000000000000";
  for (const [name, body, status, error] of [
    ["createOperatorGroup", {}, 400, "InvalidRequest"],
    ["createOperatorGroup", { name: " " }, 400, "InvalidRequest"],
    ["createOperatorGroup", { name: "x".repeat(65) }, 400, "InvalidRequest"],
    ["createOperatorGroup", { name: "a\nb" }, 400, "InvalidRequest"],
    ["createOperatorGroup", { name: ["ops"] }, 400, "InvalidRequest"],
    [
      "createOperatorGroup",
      { name: "New", description: "a\u0000b" },
      400,
      "InvalidRequest",
    ],
    [
      "createOperatorGroup",
      { name: "New", description: "x".repeat(513) },
      400,
      "InvalidRequest",
    ],
    ["createOperatorGroup", { name: "NIGHT 1" }, 409, "OperatorGroupNameTaken"],
    [
      "updateOperatorGroup",
      { groupId: otherId, name: "night 1" },
      409,
      "OperatorGroupNameTaken",
    ],
    ["updateOperatorGroup", { name: "New" }, 400, "InvalidRequest"],
    ["deleteOperatorGroup", { groupId: "../x" }, 400, "InvalidRequest"],
    ["deleteOperatorGroup", { groupId: unknown }, 404, "OperatorGroupNotFound"],
    ["addOperatorGroupMember", { groupId }, 400, "InvalidRequest"],
    ["addOperatorGroupMember", { groupId, did: "bob" }, 400, "InvalidRequest"],
    [
      "addOperatorGroupMember",
      { groupId, did: OUTSIDER_DID, handle: "bob.example.test" },
      400,
      "InvalidRequest",
    ],
    [
      "addOperatorGroupMember",
      { groupId, handle: "nobody.example.test" },
      404,
      "HandleNotFound",
    ],
    [
      "addOperatorGroupMember",
      { groupId, did: SECOND_DID },
      409,
      "OperatorGroupMemberExists",
    ],
    [
      "removeOperatorGroupMember",
      { groupId, did: OUTSIDER_DID },
      404,
      "OperatorGroupMemberNotFound",
    ],
    [
      "grantOperatorGroupPds",
      { groupId, hostId: "../pds-a" },
      400,
      "InvalidRequest",
    ],
    ["grantOperatorGroupPds", { groupId, hostId: "pds-z" }, 404, "NotFound"],
    [
      "revokeOperatorGroupPds",
      { groupId, hostId: "pds-a" },
      404,
      "OperatorGroupGrantNotFound",
    ],
  ]) {
    const refused = await h.call(name, body, h.asPassword);
    assert.deepEqual(
      [refused.status, refused.body.error],
      [status, error],
      `${name} ${JSON.stringify(body)}`,
    );
  }
  assert.deepEqual(await h.db.read("operator_groups"), before);

  await h.xrpc("grantOperatorGroupPds", { groupId, hostId: "pds-a" });
  const twice = await h.call(
    "grantOperatorGroupPds",
    { groupId, hostId: "pds-a" },
    h.asPassword,
  );
  assert.deepEqual(
    [twice.status, twice.body.error],
    [409, "OperatorGroupGrantExists"],
  );
  assert.deepEqual(await h.xrpc("deleteOperatorGroup", { groupId }), {});
  const gone = await h.call(
    `getOperatorGroup?groupId=${groupId}`,
    undefined,
    h.asPassword,
  );
  assert.deepEqual(
    [gone.status, gone.body.error],
    [404, "OperatorGroupNotFound"],
  );
});

test("the operator group pages create, change and delete a group, and put no name in a URL", async (t) => {
  const h = await groupHarness(t);
  const { csrf } = h;
  assert.match(await h.page(groupsUrl), /data-testid="operator-groups-empty"/);
  const created = await h.post(`${groupsUrl}/create`, {
    csrf,
    name: "<b>Night</b> shift",
    description: "One\r\ntwo",
  });
  assert.equal(created.searchParams.get("notice"), "Group created.");
  const groupUrl = created.pathname;
  const groupId = groupUrl.slice(`${groupsUrl}/`.length);
  const stored = async () =>
    (await h.xrpc(`getOperatorGroup?groupId=${groupId}`)).group;
  assert.equal((await stored()).createdByDid, SEED_DID);
  const page = await h.page(groupUrl);
  assert.match(page, /They\s+can also delete accounts/);
  assert.doesNotMatch(page, /<b>Night/);
  assert.match(page, /&lt;b>Night|&lt;b&gt;Night/);

  const post = async (action, fields) => {
    const location = await h.post(`${groupUrl}/${action}`, {
      csrf,
      ...fields,
    });
    assert.doesNotMatch(decodeURIComponent(location.href), /shift/);
    return (
      location.searchParams.get("notice") ??
      `refused: ${location.searchParams.get("error")}`
    );
  };
  assert.equal(
    await post("update", { name: "Day shift", description: "" }),
    "Group changed.",
  );
  assert.deepEqual(
    (({ name, description }) => [name, description])(await stored()),
    ["Day shift", null],
  );

  // A handle is looked up and a DID is not. Neither is added before it is
  // confirmed.
  const preview = async (identifier) => {
    const response = await fetch(`${h.origin}${groupUrl}/members/resolve`, {
      method: "POST",
      headers: { cookie: cookieHeader(h.jar) },
      body: new URLSearchParams({ csrf, identifier }),
      redirect: "manual",
    });
    if (response.status !== 200)
      return new URL(
        response.headers.get("location"),
        h.origin,
      ).searchParams.get("error");
    return formFields(await response.text(), `${groupUrl}/members/add`, ["did"])
      .did;
  };
  assert.equal(await preview("@bob.example.test"), SECOND_DID);
  assert.equal(await preview("did:plc:unresolvable"), "did:plc:unresolvable");
  assert.equal(await preview("did:nonsense"), "Provide a valid DID");
  assert.equal(
    await preview("nobody.example.test"),
    "No AT Protocol account was found for that handle",
  );
  assert.deepEqual((await stored()).members, []);
  assert.equal(await post("members/add", { did: SECOND_DID }), "Member added.");
  assert.equal(
    await post("members/add", { did: OUTSIDER_DID }),
    "Member added.",
  );
  assert.equal(
    await post("members/remove", { did: OUTSIDER_DID }),
    "Member removed.",
  );
  assert.equal(
    await post("grants/add", { hostId: "pds-a" }),
    "PDS granted to the group.",
  );
  const grantForm = (html) => sectionByTestId(html, "operator-grant-add") ?? "";
  const granted = grantForm(await h.page(groupUrl));
  assert.doesNotMatch(granted, /value="pds-a"/);
  assert.match(granted, /value="pds-b"/);
  assert.equal(
    await post("grants/add", { hostId: "pds-b" }),
    "PDS granted to the group.",
  );
  assert.equal(grantForm(await h.page(groupUrl)), "");
  assert.equal(
    await post("grants/remove", { hostId: "pds-b" }),
    "PDS grant revoked.",
  );

  const logged = [];
  t.mock.method(console, "error", (...line) => logged.push(line.join(" ")));
  const before = await stored();
  assert.deepEqual(
    [
      before.members.map(({ did }) => did),
      before.hosts.map(({ hostId }) => hostId),
    ],
    [[SECOND_DID], ["pds-a"]],
  );
  for (const [action, fields, refusal] of [
    [
      "update",
      { name: "a\tshift", description: "" },
      "Provide a group name of 1 to 64 characters without control characters",
    ],
    [
      "update",
      { name: "Night", description: "x".repeat(513) },
      "Provide a group description of at most 512 characters without control characters",
    ],
    ["members/add", { did: "shift" }, "Provide a valid DID"],
    [
      "members/add",
      { did: SECOND_DID },
      "That DID is already a member of the group",
    ],
    ["grants/add", { hostId: "../shift" }, "Provide a valid hostId"],
    ["grants/add", { hostId: "pds-z" }, "Unknown PDS host"],
    ["delete", {}, "Check the box that names the group to confirm."],
  ])
    assert.equal(await post(action, fields), `refused: ${refusal}`, action);
  assert.equal(logged.length, 7);
  for (const [action, fields] of [
    ["update", { name: "Changed" }],
    ["members/add", { did: OUTSIDER_DID }],
    ["members/remove", { did: SECOND_DID }],
    ["grants/add", { hostId: "pds-b" }],
    ["grants/remove", { hostId: "pds-a" }],
    ["delete", { target: groupId }],
  ])
    assert.match(
      await post(action, { ...fields, csrf: "wrong" }),
      /^refused: /,
      action,
    );
  assert.ok(
    (
      await h.post(`${groupsUrl}/create`, { csrf: "", name: "Forged" })
    ).searchParams.get("error"),
  );
  const forged = await fetch(`${h.origin}${groupUrl}/members/resolve`, {
    method: "POST",
    headers: { cookie: cookieHeader(h.jar) },
    body: new URLSearchParams({ identifier: SECOND_DID }),
  });
  assert.equal(forged.status, 403);
  assert.deepEqual(await stored(), before);
  assert.equal((await h.xrpc("listOperatorGroups")).groups.length, 1);
  assert.doesNotMatch(logged.join("\n"), /shift|did:plc/);

  for (const [path, status] of [
    [`${groupsUrl}/not-a-group`, 400],
    [`${groupsUrl}/00000000-0000-4000-8000-000000000000`, 404],
  ])
    assert.equal((await readPage(h, path)).status, status, path);
  for (const path of [groupsUrl, groupUrl]) {
    const visitor = await fetch(`${h.origin}${path}`, { redirect: "manual" });
    assert.equal(visitor.status, 303);
    assert.equal(visitor.headers.get("location"), "/admin/login");
  }

  const deleted = await h.post(`${groupUrl}/delete`, { csrf, target: groupId });
  assert.equal(deleted.pathname, groupsUrl);
  assert.equal(deleted.searchParams.get("notice"), "Group deleted.");
  assert.match(await h.page(groupsUrl), /data-testid="operator-groups-empty"/);
});

// The routes of the console and its API that a PDS operator may use. Every
// other one must answer 403, including one that is added later. What each
// change checks is in `admin-account-actions.test.mjs`.
const publicAdminRoutes = [
  "GET /admin/oauth/client-metadata.json",
  "GET /admin/login",
  "POST /admin/login",
  "GET /admin/oauth/callback",
  "POST /admin/logout",
];
const operatorRoutes = [
  "GET /admin",
  "GET /admin/pds/:hostId",
  "GET /admin/accounts",
  "GET /admin/accounts/:did",
  "GET /admin/invites",
  "GET /xrpc/org.hypercerts.entryway.admin.listAccounts",
  "GET /xrpc/org.hypercerts.entryway.admin.getAccount",
  "GET /xrpc/org.hypercerts.entryway.admin.getAccountMove",
  "GET /xrpc/org.hypercerts.entryway.admin.listPdsHostStatuses",
  "GET /xrpc/org.hypercerts.entryway.admin.getPdsHostStatus",
  "GET /xrpc/org.hypercerts.entryway.admin.listInviteCodes",
  "GET /xrpc/org.hypercerts.entryway.admin.listAdminKeys",
  "GET /xrpc/org.hypercerts.entryway.admin.getAdminKeyService",
];
const operatorChanges = [
  "POST /admin/accounts/takedown",
  "POST /admin/accounts/status",
  "POST /admin/accounts/sessions",
  "POST /admin/accounts/email",
  "POST /admin/accounts/mail",
  "POST /admin/accounts/delete",
  "POST /admin/accounts/move",
  "POST /admin/accounts/move/cancel",
  "POST /admin/accounts/recovery",
  "POST /admin/invites/create",
  "POST /admin/invites/disable",
  "POST /admin/pds/:hostId/keys/create",
  "POST /admin/pds/:hostId/keys/revoke",
  "POST /xrpc/org.hypercerts.entryway.admin.setAccountTakedown",
  "POST /xrpc/org.hypercerts.entryway.admin.updateAccountEmail",
  "POST /xrpc/org.hypercerts.entryway.admin.updateAccountPassword",
  "POST /xrpc/org.hypercerts.entryway.admin.sendAccountEmail",
  "POST /xrpc/org.hypercerts.entryway.admin.setAccountStatus",
  "POST /xrpc/org.hypercerts.entryway.admin.revokeAccountSessions",
  "POST /xrpc/org.hypercerts.entryway.admin.deleteAccount",
  "POST /xrpc/org.hypercerts.entryway.admin.moveAccount",
  "POST /xrpc/org.hypercerts.entryway.admin.cancelAccountMove",
  "POST /xrpc/org.hypercerts.entryway.admin.authorizeAccountRecovery",
  "POST /xrpc/org.hypercerts.entryway.admin.createInviteCodes",
  "POST /xrpc/org.hypercerts.entryway.admin.disableInviteCodes",
  "POST /xrpc/org.hypercerts.entryway.admin.createAdminKey",
  "POST /xrpc/org.hypercerts.entryway.admin.revokeAdminKey",
];

/** Every route that is mounted, as `GET /path`. */
const mountedRoutes = ({ app }) =>
  app._router.stack.flatMap(({ route }) =>
    route
      ? Object.keys(route.methods).map(
          (method) => `${method.toUpperCase()} ${route.path}`,
        )
      : [],
  );

const refusedAsForbidden = async (response) => {
  assert.equal(response.status, 403);
  return (await response.json()).message;
};

/** A console with pds-a and pds-b, and Bob signed in as an operator of pds-a. */
async function operatorHarness(t, options) {
  const h = await createPolicyHarness(t, options);
  for (const hostId of ["pds-a", "pds-b"]) {
    await h.stage(hostId);
    await h.associate(hostId);
  }
  const { group } = await h.xrpc("createOperatorGroup", { name: "Ops" });
  const groupId = group.id;
  await h.xrpc("addOperatorGroupMember", { groupId, did: SECOND_DID });
  await h.xrpc("grantOperatorGroupPds", { groupId, hostId: "pds-a" });
  const { callbackResponse, jar } = await h.loginAs("bob.example.test");
  assert.equal(callbackResponse.status, 303);
  assert.equal(callbackResponse.headers.get("location"), "/admin");
  const open = (path, init = {}) =>
    fetch(`${h.origin}${path}`, {
      redirect: "manual",
      ...init,
      headers: { cookie: cookieHeader(jar), ...init.headers },
    });
  const read = async (path) => {
    const response = await open(path);
    return { status: response.status, html: await response.text() };
  };
  const { html } = await read("/admin");
  const csrf = extractHiddenInput(html, "csrf");
  assert.ok(csrf);
  return {
    ...h,
    groupId,
    operator: {
      jar,
      csrf,
      open,
      read,
      /** An XRPC query, or a procedure when it has a body. */
      call: async (name, body) => {
        const response = await open(
          `/xrpc/org.hypercerts.entryway.admin.${name}`,
          body === undefined
            ? {}
            : {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-admin-csrf": csrf,
                },
                body: JSON.stringify(body),
              },
        );
        return { status: response.status, body: await response.json() };
      },
    },
  };
}

test("an operator is refused on every mounted route that is not opened to operators", async (t) => {
  const h = await operatorHarness(t, { servesInvites: true });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const routes = mountedRoutes(h);
  const opened = [...operatorRoutes, ...operatorChanges];
  for (const route of [...publicAdminRoutes, ...opened])
    assert.ok(routes.includes(route), `${route} is not mounted`);
  // Only Express's own two and the harness's error handler are not routes, so
  // no part of the console answers outside the walk below.
  assert.equal(h.app._router.stack.length, routes.length + 3);

  // A granted host and its account, so that only the role can refuse.
  const pathOf = (pattern) =>
    pattern
      .replace(":hostId", "pds-a")
      .replace(":did", encodeURIComponent(did))
      .replace(":groupId", h.groupId);
  const before = await h.xrpc(`getOperatorGroup?groupId=${h.groupId}`);
  let refused = 0;
  const visit = (route) => {
    const [method, pattern] = route.split(" ");
    return h.operator.open(pathOf(pattern), {
      method,
      ...(method === "POST"
        ? {
            headers: { "x-admin-csrf": h.operator.csrf },
            body: new URLSearchParams({ csrf: h.operator.csrf }),
          }
        : {}),
    });
  };
  for (const route of routes) {
    if (publicAdminRoutes.includes(route) || opened.includes(route)) continue;
    const response = await visit(route);
    const text = await response.text();
    assert.equal(response.status, 403, `${route}: ${text}`);
    if (route.includes(" /xrpc/"))
      assert.deepEqual(
        JSON.parse(text),
        {
          error: "Forbidden",
          message: "This method is for fleet administrators",
        },
        route,
      );
    else assert.match(text, /This section is for fleet administrators/, route);
    refused += 1;
  }
  assert.ok(refused > 0);
  assert.deepEqual(
    await h.xrpc(`getOperatorGroup?groupId=${h.groupId}`),
    before,
  );

  // The opened ones answer.
  const query = {
    getAccount: `?did=${did}`,
    getPdsHostStatus: "?hostId=pds-a",
    listAdminKeys: "?hostId=pds-a",
  };
  for (const route of operatorRoutes) {
    const pattern = route.split(" ")[1];
    const name = pattern.split(".").at(-1);
    // Moves need a node that serves accounts; another test reads one.
    if (name === "getAccountMove") continue;
    const response = await h.operator.open(
      `${pathOf(pattern)}${query[name] ?? ""}`,
    );
    assert.equal(response.status, 200, route);
  }
  for (const route of operatorChanges)
    assert.doesNotMatch(
      await (await visit(route)).text(),
      /for fleet administrators/,
      route,
    );

  const signedOut = await h.operator.open("/admin/logout", {
    method: "POST",
    body: new URLSearchParams({ csrf: h.operator.csrf }),
  });
  assert.equal(signedOut.headers.get("location"), "/admin/login");
  assert.equal((await h.operator.call("listAccounts")).status, 401);
});

test("an operator finds only the accounts of the granted PDS, whatever is asked", async (t) => {
  const h = await operatorHarness(t);
  const email = "shared@example.test";
  const flags = { takedown_ref: "case-1", takedown_sync_pending: true };
  const add = async (seed, account, columns) => {
    const did = await insertAccountWithClaim(h.db, { seed, ...account });
    if (columns)
      await h.db.update("accounts", columns, eq(h.db.tables.accounts.did, did));
    return did;
  };
  const inside = await add(1, { handle: "carol.certified.test", email }, flags);
  const outside = await add(
    2,
    { handle: "carlos.certified.test", pdsId: "pds-b", email },
    flags,
  );
  const alone = await add(3, {
    handle: "dora.certified.test",
    pdsId: "pds-b",
    email: "dora@example.test",
  });
  const pending = await add(
    4,
    { handle: "cara.certified.test", status: "deactivated" },
    { data: JSON.stringify({ emailVerified: false }) },
  );
  const hidden = /pds-b|carlos|dora/;
  const seen = async (query) => {
    const { status, body } = await h.operator.call(
      `listAccounts?${new URLSearchParams(query)}`,
    );
    assert.equal(status, 200, JSON.stringify(query));
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, hidden, JSON.stringify(query));
    assert.ok(!text.includes(outside) && !text.includes(alone));
    return body;
  };
  const dids = async (query) =>
    (await seen(query)).accounts.map((account) => account.did);
  assert.deepEqual(await dids({}), [pending, inside]);
  for (const [query, expected] of [
    [{ hostId: "pds-a" }, [pending, inside]],
    [{ status: "active" }, [inside]],
    [{ status: "deactivated" }, [pending]],
    [{ attention: "takenDown" }, [inside]],
    [{ attention: "takedownPending" }, [inside]],
    [{ attention: "transfer" }, []],
    [{ emailConfirmed: "true" }, [inside]],
    [{ emailConfirmed: "false" }, [pending]],
    [{ q: email }, [inside]],
    [{ q: "shared@" }, [inside]],
    [{ q: "car" }, [pending, inside]],
    [{ q: "did:plc:aaaa" }, [pending, inside]],
    [{ q: inside }, [inside]],
  ])
    assert.deepEqual(await dids(query), expected, JSON.stringify(query));

  // A search for an account elsewhere answers like one for no account.
  const nothing = await seen({ q: "nobody@example.test" });
  for (const q of [outside, alone, "dora@example.test", "dora", "dora@"])
    assert.deepEqual(await seen({ q }), nothing, q);

  // The cursor names an account that was shown, never a fleet-wide position.
  const first = await seen({ limit: 1 });
  assert.deepEqual([first.accounts[0].did, first.cursor], [pending, pending]);
  const last = await seen({ limit: 1, cursor: first.cursor });
  assert.deepEqual(
    [last.accounts.map(({ did }) => did), last.cursor],
    [[inside], undefined],
  );
  const refusedCursors = await Promise.all(
    [outside, "did:plc:nobody"].map((cursor) =>
      h.operator.call(`listAccounts?cursor=${cursor}`),
    ),
  );
  assert.equal(refusedCursors[0].status, 400);
  assert.deepEqual(refusedCursors[0], refusedCursors[1]);
  const position = (await h.xrpc("listAccounts?limit=1")).cursor;
  assert.match(position, /^\d+$/);
  assert.equal(
    (await h.operator.call(`listAccounts?cursor=${position}`)).status,
    400,
  );

  // The same refusal for a PDS that exists and one that does not.
  for (const name of ["listAccounts", "getPdsHostStatus"]) {
    const [other, unknown] = await Promise.all(
      ["pds-b", "pds-z"].map((hostId) =>
        h.operator.call(`${name}?hostId=${hostId}`),
      ),
    );
    assert.deepEqual(other, {
      status: 403,
      body: {
        error: "Forbidden",
        message: "That PDS is not one you administer",
      },
    });
    assert.deepEqual(unknown, other);
  }
  const { status, body: detail } = await h.operator.call(
    `getAccount?did=${inside}`,
  );
  assert.equal(status, 200);
  assert.deepEqual(
    [detail.sharedEmailAccounts, detail.sharedEmailMore],
    [[], false],
  );
  assert.doesNotMatch(JSON.stringify(detail), hidden);
  const fleetDetail = await h.xrpc(`getAccount?did=${inside}`);
  assert.deepEqual(
    fleetDetail.sharedEmailAccounts.map(({ did }) => did),
    [outside],
  );

  for (const path of [
    "/admin",
    "/admin/pds/pds-a",
    "/admin/accounts",
    "/admin/accounts?hostId=pds-a&q=car",
    accountPath(inside),
  ]) {
    const page = await h.operator.read(path);
    assert.equal(page.status, 200, path);
    assert.doesNotMatch(page.html, hidden, path);
    assert.ok(!page.html.includes(outside), path);
  }
  for (const path of [
    "/admin/accounts?hostId=pds-b",
    "/admin/accounts?hostId=pds-b&status=bogus",
    "/admin/pds/pds-b",
  ]) {
    const page = await h.operator.read(path);
    assert.equal(page.status, 403, path);
    assert.doesNotMatch(page.html, hidden, path);
    assert.ok(!page.html.includes(outside), path);
  }
});

test("an operator gets one answer for every account that is not on the granted PDS", async (t) => {
  const h = await operatorHarness(t, {
    accountActions: {
      moveStatus: async () => null,
      moveDestinations: async () => [],
    },
  });
  const elsewhere = [];
  for (const status of ["active", "provisioning", "departed", "deleted"])
    elsewhere.push(
      await insertAccountWithClaim(h.db, {
        seed: elsewhere.length + 1,
        handle: `${status}.certified.test`,
        pdsId: "pds-b",
        status,
      }),
    );
  const unknown = importDid(99);
  const answer = async (path) => {
    const response = await h.operator.open(path);
    const headers = Object.fromEntries(response.headers);
    // They count and date the requests, whatever was asked.
    for (const name of ["date", "ratelimit", "ratelimit-policy"])
      delete headers[name];
    return { status: response.status, headers, text: await response.text() };
  };
  for (const pathOf of [
    (did) => `/xrpc/org.hypercerts.entryway.admin.getAccount?did=${did}`,
    (did) => `/xrpc/org.hypercerts.entryway.admin.getAccountMove?did=${did}`,
    accountPath,
  ]) {
    const expected = await answer(pathOf(unknown));
    assert.equal(expected.status, 403);
    assert.match(expected.text, /This account is not on a PDS you administer/);
    for (const did of elsewhere)
      assert.deepEqual(await answer(pathOf(did)), expected);
  }
  assert.equal(
    (
      await answer(
        `/xrpc/org.hypercerts.entryway.admin.getAccount?did=${unknown}`,
      )
    ).text,
    JSON.stringify({
      error: "Forbidden",
      message: "This account is not on a PDS you administer",
    }),
  );

  // A fleet administrator still learns that there is no such account.
  const { call, asPassword } = await xrpcCallers(h);
  for (const name of ["getAccount", "getAccountMove"]) {
    const absent = await call(`${name}?did=${unknown}`, undefined, asPassword);
    assert.deepEqual(
      [absent.status, absent.body.error],
      [404, "AccountNotFound"],
    );
  }
  assert.equal((await readPage(h, accountPath(unknown))).status, 404);
});

test("the accounts pages of an operator turn without a number of the fleet", async (t) => {
  const h = await operatorHarness(t);
  const newestFirst = [];
  for (let seed = 1; seed <= 51; seed++) {
    newestFirst.unshift(
      await insertAccountWithClaim(h.db, {
        seed,
        handle: `user${seed}.certified.test`,
      }),
    );
    await insertAccountWithClaim(h.db, {
      seed: 100 + seed,
      handle: `elsewhere${seed}.certified.test`,
      pdsId: "pds-b",
    });
  }
  const first = await h.operator.read("/admin/accounts?status=active");
  assert.deepEqual(listedDids(first.html), newestFirst.slice(0, 50));
  const link = /<a href="([^"]+)"[^>]*data-testid="accounts-next"/.exec(
    first.html,
  );
  const next = new URL(link[1].replaceAll("&amp;", "&"), h.origin);
  assert.deepEqual(
    [...next.searchParams],
    [
      ["status", "active"],
      ["cursor", newestFirst[49]],
    ],
  );
  const second = await h.operator.read(`${next.pathname}${next.search}`);
  assert.deepEqual(listedDids(second.html), newestFirst.slice(50));
  assert.doesNotMatch(second.html, /data-testid="accounts-next"/);
});

test("a revoked grant and a removed member stop at the next request of the same session", async (t) => {
  const h = await operatorHarness(t);
  const { groupId, operator } = h;
  const onA = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const onB = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "dave.certified.test",
    pdsId: "pds-b",
  });
  const listed = async () => {
    const { status, body } = await operator.call("listAccounts");
    assert.equal(status, 200);
    return body.accounts.map(({ did }) => did);
  };
  assert.deepEqual(await listed(), [onA]);
  await h.xrpc("grantOperatorGroupPds", { groupId, hostId: "pds-b" });
  assert.deepEqual(await listed(), [onB, onA]);

  await h.xrpc("revokeOperatorGroupPds", { groupId, hostId: "pds-a" });
  assert.deepEqual(await listed(), [onB]);
  assert.equal((await operator.call(`getAccount?did=${onA}`)).status, 403);
  assert.equal((await operator.read("/admin/pds/pds-a")).status, 403);

  await h.xrpc("removeOperatorGroupMember", { groupId, did: SECOND_DID });
  const ended = await operator.call("listAccounts");
  assert.deepEqual(
    [ended.status, ended.body],
    [
      403,
      {
        error: "Forbidden",
        message: "This account no longer has administrator access",
      },
    ],
  );
  assert.equal((await operator.call("listAccounts")).status, 401);

  // On a page, the first answer says why and takes the cookie back.
  await h.xrpc("addOperatorGroupMember", { groupId, did: SECOND_DID });
  const { jar } = await h.loginAs("bob.example.test");
  await h.xrpc("deleteOperatorGroup", { groupId });
  const visit = () =>
    fetch(`${h.origin}/admin/accounts`, {
      headers: { cookie: cookieHeader(jar) },
      redirect: "manual",
    });
  const page = await visit();
  assert.equal(page.status, 403);
  assert.match(
    page.headers.get("set-cookie"),
    /^entryway_admin_session=;.*Expires=Thu, 01 Jan 1970/,
  );
  const html = await page.text();
  assert.match(html, /This account no longer has administrator access\./);
  assert.match(html, /href="\/admin\/login"/);
  assert.equal((await visit()).headers.get("location"), "/admin/login");
});

test("an operator signs in, and a removed administrator who is an operator stays as one", async (t) => {
  const h = await operatorHarness(t);
  assert.ok(h.operator.jar.entryway_admin_session);

  // A member of a group without a PDS has no role.
  const { group } = await h.xrpc("createOperatorGroup", { name: "Empty" });
  await h.xrpc("addOperatorGroupMember", {
    groupId: group.id,
    did: OUTSIDER_DID,
  });
  const refused = await h.loginAs("mallory.example.test");
  assert.equal(refused.callbackResponse.status, 403);
  assert.equal(refused.jar.entryway_admin_session, undefined);

  await h.xrpc("addAdmin", { did: SECOND_DID });
  const { jar } = await h.loginAs("bob.example.test");
  const call = async (name) =>
    fetch(`${h.origin}/xrpc/org.hypercerts.entryway.admin.${name}`, {
      headers: { cookie: cookieHeader(jar) },
    });
  assert.equal((await call("listPdsHosts")).status, 200);
  await h.xrpc("removeAdmin", { did: SECOND_DID });
  assert.equal(
    await refusedAsForbidden(await call("listPdsHosts")),
    "This method is for fleet administrators",
  );
  const statuses = await call("listPdsHostStatuses");
  assert.deepEqual(
    (await statuses.json()).hosts.map(({ hostId }) => hostId),
    ["pds-a"],
  );
});

test("an operator's pages offer no form and no link that would be refused, and never a password field", async (t) => {
  const h = await operatorHarness(t, {
    recordsIncidents: true,
    servesInvites: true,
    accountActions: {
      moveStatus: async () => null,
      moveDestinations: async () => ["pds-a", "pds-b"],
    },
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  await activate(h);
  const { operator } = h;
  // One sample that reached the PDS at its public address only.
  const { intended } = await h.xrpc("getPdsPolicy?hostId=pds-a");
  const sample = await h.health.complete(
    await h.health.claim("pds-a", 1, 30_000, 0, intended.fingerprint),
    { publicOk: true, internalOk: false },
  );
  const [incident] = await h.db.read("pds_health_incidents");
  const [reads, changes] = [operatorRoutes, operatorChanges].map((routes) =>
    routes.map((route) => route.split(" ")[1].replace(":hostId", "pds-a")),
  );
  const offered = new Set();
  const visited = new Set();
  const waiting = ["/admin"];
  while (waiting.length) {
    const path = waiting.pop();
    if (visited.has(path)) continue;
    visited.add(path);
    const { status, html } = await operator.read(path);
    assert.equal(status, 200, path);
    assert.doesNotMatch(html, /type="password"|name="password"/, path);
    for (const [, action] of html.matchAll(/<form[^>]*action="([^"]+)"/g)) {
      assert.ok(
        [...reads, ...changes, "/admin/logout"].includes(action),
        `${path} has a form for ${action}`,
      );
      offered.add(action);
    }
    for (const [, href] of html.matchAll(/href="(\/admin[^"]*)"/g))
      waiting.push(href.replaceAll("&amp;", "&"));
  }
  for (const path of [
    "/admin/pds/pds-a",
    "/admin/accounts?hostId=pds-a",
    "/admin/invites",
    accountPath(did),
  ])
    assert.ok(visited.has(path), path);
  // A move needs a second PDS, and the other missing ones an operation.
  for (const action of ["takedown", "status", "sessions", "email", "mail"])
    assert.ok(offered.has(`/admin/accounts/${action}`), action);
  assert.ok(offered.has("/admin/accounts/delete"));
  assert.ok(offered.has("/admin/invites/create"));
  assert.ok(offered.has("/admin/pds/pds-a/keys/create"));
  assert.ok(!offered.has("/admin/accounts/move"));

  const page = (await operator.read("/admin/pds/pds-a")).html;
  const utc = (ms) =>
    `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;
  const textOf = (heading) => {
    const start = page.indexOf(`aria-labelledby="${heading}"`);
    assert.notEqual(start, -1, heading);
    // Each part but the first begins with a tag or a comment. A tag separates
    // words, and a comment does not.
    const [before, ...parts] = page
      .slice(page.indexOf(">", start) + 1, page.indexOf("</section>", start))
      .split("<");
    const texts = parts.map(
      (part) =>
        (part.startsWith("!--") ? "" : " ") + part.slice(part.indexOf(">") + 1),
    );
    return [before, ...texts]
      .join("")
      .replaceAll(/\s+/g, " ")
      .replaceAll(/ ([,:])/g, "$1")
      .trim();
  };
  assert.equal(
    textOf("pds-status-heading"),
    "Status Service DID did:web:pds-a.example Public URL https://pds-a.example/ Association associated Lifecycle disabled View accounts on this PDS",
  );
  assert.equal(
    textOf("pds-health-heading"),
    `Health Split probe Public address Passed Internal address Failed Last check ${utc(sample.observedAt)} Open incident: probe-failed, since ${utc(incident.opened_at)}`,
  );

  const { body } = await operator.call("getPdsHostStatus?hostId=pds-a");
  const hostNotice = { phase: "open", role: "host", state: "missing-contact" };
  assert.deepEqual(body, {
    host: {
      hostId: "pds-a",
      serviceDid: "did:web:pds-a.example",
      publicUrl: "https://pds-a.example/",
      association: "associated",
      lifecycle: "disabled",
      health: {
        revision: 1,
        state: "unknown",
        fresh: true,
        split: true,
        publicOk: true,
        internalOk: false,
        failures: 1,
        successes: 0,
        observedAt: sample.observedAt,
        completedAt: sample.completedAt,
      },
      incident: {
        id: incident.id,
        state: "open",
        cause: "probe-failed",
        openedAt: incident.opened_at,
        closedAt: null,
        notices: [hostNotice],
      },
    },
  });
  assert.deepEqual((await operator.call("listPdsHostStatuses")).body, {
    hosts: [body.host],
  });
  // A fleet administrator reads every host, and the notices to the fleet too.
  const fleet = await h.xrpc("listPdsHostStatuses");
  assert.deepEqual(
    fleet.hosts.map(({ hostId }) => hostId),
    ["pds-a", "pds-b"],
  );
  const { host } = await h.xrpc("getPdsHostStatus?hostId=pds-a");
  assert.deepEqual(host.incident.notices.map(({ role }) => role).sort(), [
    "fleet",
    "host",
  ]);
  assert.deepEqual(
    { ...host, incident: { ...host.incident, notices: [hostNotice] } },
    body.host,
  );
  // What ends, and nothing of other accounts.
  const account = (await operator.read(accountPath(did))).html.replaceAll(
    /\s+/g,
    " ",
  );
  assert.match(account, /data-testid="account-sessions"/);
  assert.match(
    account,
    /password sessions of this account, so every browser and app has to sign in to it again\. The browser sign-in at Entryway itself does not end\./,
  );
  assert.doesNotMatch(account, /Browser sessions|every account|other account/i);
  const full = await h.page(accountPath(did));
  assert.match(
    full,
    /Browser sessions<\/dt>\s*<dd>\s*0\. Shared by every account/,
  );
  assert.match(
    full,
    /browser sign-in at Entryway, which is shared\s+by every account of this sign-in identity/,
  );
  // The number is left out of every account, so its absence tells nothing.
  const detail = await operator.call(`getAccount?did=${did}`);
  assert.equal(detail.status, 200);
  assert.ok(!("browserSessions" in detail.body));
  assert.equal((await h.xrpc(`getAccount?did=${did}`)).browserSessions, 0);
});

test("an operator's page of an account with a role in the console says why it has no form that would be refused", async (t) => {
  const h = await operatorHarness(t, {
    accountActions: {
      moveStatus: async () => null,
      moveDestinations: async () => ["pds-a", "pds-b"],
    },
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  await activate(h);
  await h.xrpc("grantOperatorGroupPds", {
    groupId: h.groupId,
    hostId: "pds-b",
  });
  const reason =
    "This account has a role in the admin console, so this needs a fleet administrator.";
  const formsOf = (html) =>
    [...html.matchAll(/<form[^>]*action="\/admin\/accounts\/([^"]+)"/g)]
      .map(([, form]) => form)
      .sort();
  const all = [
    "delete",
    "email",
    "mail",
    "move",
    "sessions",
    "status",
    "takedown",
  ];
  const assertOffers = (html, forms) => {
    assert.deepEqual(formsOf(html), forms);
    for (const section of ["account-email", "account-delete"])
      assert.equal(
        sectionByTestId(html, section).includes(reason),
        forms !== all,
        section,
      );
    assert.equal(html.includes("Delete an account below"), forms === all);
  };
  const seen = async () => (await h.operator.read(accountPath(did))).html;

  assertOffers(await seen(), all);
  const rest = all.filter((form) => !["email", "delete"].includes(form));
  await h.xrpc("addAdmin", { did });
  assertOffers(await seen(), rest);
  assertOffers(await h.page(accountPath(did)), all);
  await h.xrpc("removeAdmin", { did });
  assertOffers(await seen(), all);
  // A group without a PDS gives no access yet.
  const { group } = await h.xrpc("createOperatorGroup", { name: "Later" });
  await h.xrpc("addOperatorGroupMember", { groupId: group.id, did });
  assertOffers(await seen(), rest);
  await h.xrpc("removeOperatorGroupMember", { groupId: group.id, did });
  assertOffers(await seen(), all);
  // The same PDSes as the reader's own.
  await h.xrpc("addOperatorGroupMember", { groupId: h.groupId, did });
  assertOffers(await seen(), rest);
});

test("on a node that does not serve accounts, an account that the operator does not administer is refused as elsewhere", async (t) => {
  const h = await operatorHarness(t);
  const [own, foreign] = await Promise.all(
    ["pds-a", "pds-b"].map((pdsId, seed) =>
      insertAccountWithClaim(h.db, {
        seed: seed + 1,
        handle: `${pdsId}.certified.test`,
        pdsId,
      }),
    ),
  );
  const requests = {
    getAccountMove: null,
    setAccountTakedown: { applied: true },
    updateAccountEmail: { email: "new@example.test" },
    updateAccountPassword: { password: "a new password" },
    sendAccountEmail: { content: "Text" },
    setAccountStatus: { status: "deactivated" },
    revokeAccountSessions: {},
    deleteAccount: {},
    moveAccount: { targetHostId: "pds-a", transferId: TRANSFER },
    cancelAccountMove: { transferId: TRANSFER },
    authorizeAccountRecovery: {
      operationId: "operation-1",
      externalAttemptId: "external-1",
      executionAttemptId: "execution-1",
      target: "https://pds-a.example",
      dispatcherIsolationReference: "test/isolated",
      upstreamDrainReference: "test/drained",
      action: "observe",
    },
  };
  for (const [name, input] of Object.entries(requests)) {
    const ask = (did) =>
      input === null
        ? h.operator.call(`${name}?did=${did}`)
        : h.operator.call(name, {
            did,
            ...input,
            ...(input.action && { resource: did }),
          });
    for (const did of [foreign, "did:plc:nobodynobodynobodynobody"])
      assert.deepEqual(
        await ask(did),
        {
          status: 403,
          body: {
            error: "Forbidden",
            message: "This account is not on a PDS you administer",
          },
        },
        name,
      );
    assert.equal((await ask(own)).status, 503, name);
  }

  const createCode = async (hostId) => {
    const { status, body } = await h.operator.call("createInviteCodes", {
      useCount: 1,
      ...(hostId && { hostId }),
    });
    return [status, body.message];
  };
  for (const hostId of ["pds-b", "pds-z"])
    assert.deepEqual(await createCode(hostId), [
      403,
      "That PDS is not one you administer",
    ]);
  assert.equal((await createCode())[0], 403);
  assert.equal((await createCode("pds-a"))[0], 503);

  // Such a page asks for the restart, also about an account with a role.
  await activate(h);
  await h.xrpc("addAdmin", { did: own });
  const { status, html } = await h.operator.read(accountPath(own));
  assert.equal(status, 200);
  assert.doesNotMatch(html, /action="\/admin\/accounts\//);
  assert.match(
    sectionByTestId(html, "account-actions-unavailable"),
    /Restart Entryway to use takedowns/,
  );
  assert.doesNotMatch(html, /this needs a fleet administrator/);
});

test("an operator sees a move and an attempt without the other PDS", async (t) => {
  const pending = new Map();
  let move = null;
  const h = await operatorHarness(t, {
    accountActions: {
      moveStatus: async () => move,
      moveDestinations: async () => ["pds-a", "pds-b"],
    },
    pendingExternalAttempt: async (resource) => pending.get(resource) ?? null,
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  move = moveOf(did, { phase: "source-frozen" });
  const { operator } = h;
  const view = async () => {
    const { status, body } = await operator.call(`getAccount?did=${did}`);
    assert.equal(status, 200);
    assert.doesNotMatch(JSON.stringify(body), /pds-b/);
    const page = await operator.read(accountPath(did));
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.html, /pds-b/);
    return { ...body, html: page.html };
  };

  const outgoing = { ...move, targetHostId: null, otherPds: true };
  const shown = await view();
  assert.deepEqual(shown.move, outgoing);
  assert.deepEqual(shown.moveDestinations, []);
  assert.match(
    sectionByTestId(shown.html, "account-operations"),
    /another PDS/,
  );
  assert.deepEqual((await operator.call(`getAccountMove?did=${did}`)).body, {
    move: outgoing,
  });
  const fleet = await h.xrpc(`getAccount?did=${did}`);
  assert.deepEqual([fleet.move, fleet.moveDestinations], [move, ["pds-b"]]);
  move = moveOf(did, { sourceHostId: "pds-b", targetHostId: "pds-a" });
  assert.deepEqual((await view()).move, {
    ...move,
    sourceHostId: null,
    otherPds: true,
  });

  // A move between two other hosts, from before the account came to pds-a.
  move = moveOf(did, {
    sourceHostId: "pds-b",
    targetHostId: "pds-c",
    authorizedBy: "host-drain",
  });
  const earlier = await view();
  assert.equal(earlier.move, null);
  assert.doesNotMatch(earlier.html, /data-testid="account-move"|host drain/);
  assert.deepEqual((await operator.call(`getAccountMove?did=${did}`)).body, {
    move: null,
  });
  assert.deepEqual((await h.xrpc(`getAccountMove?did=${did}`)).move, move);

  const attempt = (id, target) => uncertainAttempt({ id, target });
  const hiddenNote = /data-testid="account-attempts-hidden"/;
  // Another PDS, and a service that is no PDS.
  for (const target of ["https://pds-b.example", "https://plc.example"]) {
    pending.set(did, attempt("external-far", target));
    const { attempts, attemptsHidden, html } = await view();
    assert.deepEqual([attempts, attemptsHidden], [[], true], target);
    assert.match(html, hiddenNote);
    assert.ok(!html.includes(target) && !html.includes("external-far"));
  }
  pending.set(
    `arrival:${did}`,
    attempt("external-near", "https://pds-a.internal.example/"),
  );
  const mixed = await view();
  assert.deepEqual(
    mixed.attempts.map(({ externalAttemptId }) => externalAttemptId),
    ["external-near"],
  );
  assert.equal(mixed.attemptsHidden, true);
  pending.set(did, attempt("external-own", "https://pds-a.example"));
  const own = await view();
  assert.equal(own.attempts.length, 2);
  assert.ok(!("attemptsHidden" in own));
  assert.doesNotMatch(own.html, hiddenNote);
});

test("an operator authorizes the recovery of an attempt at the granted PDS only", async (t) => {
  const pending = new Map();
  const calls = [];
  const h = await operatorHarness(t, {
    accountActions: {
      approveRecovery: async ({ actor }, ...input) => {
        calls.push({ actor, input });
      },
    },
    pendingExternalAttempt: async (resource) => pending.get(resource) ?? null,
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const authorize = (target, overrides) => {
    pending.set(did, { ...awaitedAttempt, target });
    return h.operator.call(
      "authorizeAccountRecovery",
      recoveryRequest(did, { target, ...overrides }),
    );
  };
  // Another PDS, and a service that is no PDS; right identifiers or wrong ones.
  for (const target of ["https://pds-b.example", "https://plc.example"])
    for (const overrides of [{}, { operationId: "operation-2" }])
      assert.deepEqual(await authorize(target, overrides), {
        status: 403,
        body: {
          error: "Forbidden",
          message: "This request was not sent to a PDS you administer",
        },
      });
  assert.deepEqual(calls, []);
  const target = "https://pds-a.internal.example/";
  assert.deepEqual(await authorize(target), {
    status: 200,
    body: { status: "recovery-authorized" },
  });
  const [{ actor, input }, ...more] = calls;
  assert.deepEqual(more, []);
  assert.deepEqual(actor, { did: SECOND_DID, role: "pds-operator" });
  assert.deepEqual([input[0], input.at(-1)], [did, "pds-a"]);
});

test("an operator works with the invite codes of the granted PDS and learns of no other", async (t) => {
  const h = await operatorHarness(t, { servesInvites: true });
  const add = (seed, pdsId) =>
    insertAccountWithClaim(h.db, {
      seed,
      handle: `user${seed}.certified.test`,
      pdsId,
    });
  const [onA, onB] = [await add(1, "pds-a"), await add(2, "pds-b")];
  const createAsFleet = async (input) =>
    (await h.xrpc("createInviteCodes", { useCount: 1, ...input })).codes[0]
      .codes[0];
  const onOther = await createAsFleet({ hostId: "pds-b" });
  const unbound = await createAsFleet({});
  const ownedOnOther = await createAsFleet({
    hostId: "pds-b",
    forAccounts: [onB],
  });
  const { operator } = h;
  const before = await h.db.list("entryway:invites");

  const create = (input) =>
    operator.call("createInviteCodes", { useCount: 1, ...input });
  const [foreign, unknown] = [
    await create({ hostId: "pds-b" }),
    await create({ hostId: "pds-z" }),
  ];
  assert.deepEqual(foreign, {
    status: 403,
    body: { error: "Forbidden", message: "That PDS is not one you administer" },
  });
  assert.deepEqual(unknown, foreign);
  const anywhere = await create({});
  assert.deepEqual([anywhere.status, anywhere.body.error], [403, "Forbidden"]);
  assert.match(anywhere.body.message, /^Name one of your PDSes\./);
  // The same answer for an account of another PDS and for none.
  const elsewhere = await create({ hostId: "pds-a", forAccounts: [onB] });
  assert.equal(elsewhere.body.error, "AccountNotFound");
  assert.deepEqual(
    await create({ hostId: "pds-a", forAccounts: [importDid(99)] }),
    elsewhere,
  );
  assert.deepEqual(await h.db.list("entryway:invites"), before);

  const created = await create({ hostId: "pds-a", forAccounts: [onA] });
  assert.equal(created.status, 200, created.body.message);
  const [own] = created.body.codes[0].codes;
  assert.deepEqual(
    (({ hostId, createdByDid, createdByRole }) => [
      hostId,
      createdByDid,
      createdByRole,
    ])(await h.db.get("entryway:invites", own)),
    ["pds-a", SECOND_DID, "pds-operator"],
  );
  const codesOf = async (query = "") => {
    const { status, body } = await operator.call(`listInviteCodes${query}`);
    assert.equal(status, 200);
    return body.codes.map(({ code }) => code);
  };
  assert.deepEqual(await codesOf(), [own]);
  assert.deepEqual(await codesOf("?hostId=pds-a"), [own]);
  // A fleet administrator's code for the PDS is listed, but not who made it.
  const { asSession, call } = await xrpcCallers(h);
  const byAdministrator = (
    await call("createInviteCodes", { useCount: 1, hostId: "pds-a" }, asSession)
  ).body.codes[0].codes[0];
  // The key that made a code is named to whoever may list the code.
  await h.db.set("entryway:invites", byAdministrator, {
    ...(await h.db.get("entryway:invites", byAdministrator)),
    createdByKeyId: "a-key-id",
  });
  const [listedCode] = (
    await operator.call("listInviteCodes")
  ).body.codes.filter(({ code }) => code === byAdministrator);
  assert.deepEqual(
    [listedCode.createdByDid, listedCode.createdByKeyId],
    [null, "a-key-id"],
  );
  const invitesPage = (await operator.read("/admin/invites")).html;
  assert.equal(
    invitesPage.match(/with the admin key <code>a-key-id<\/code>/g).length,
    1,
  );
  const creators = ({ codes }) =>
    Object.fromEntries(
      codes.map(({ code, createdByDid }) => [code, createdByDid]),
    );
  const listedAs = async (credentials) =>
    creators((await call("listInviteCodes", undefined, credentials)).body);
  assert.equal((await listedAs(asSession))[byAdministrator], SEED_DID);
  assert.deepEqual(creators((await operator.call("listInviteCodes")).body), {
    [own]: SECOND_DID,
    [byAdministrator]: null,
  });
  const page = await operator.read(inviteUrl);
  assert.ok(page.html.includes(SECOND_DID));
  assert.ok(!page.html.includes(SEED_DID));
  assert.equal(
    (await operator.call("disableInviteCodes", { codes: [byAdministrator] }))
      .status,
    200,
  );
  await h.db.delete("entryway:invites", byAdministrator);
  assert.deepEqual(
    await operator.call("listInviteCodes?hostId=pds-b"),
    await operator.call("listInviteCodes?hostId=pds-z"),
  );
  assert.equal(
    (await operator.call("listInviteCodes?hostId=pds-b")).status,
    403,
  );

  // Passed over without a word, like a code that does not exist.
  assert.deepEqual(
    await operator.call("disableInviteCodes", {
      codes: [onOther, unbound, "spike-unknown"],
      accounts: [onB],
    }),
    { status: 200, body: {} },
  );
  for (const code of [onOther, unbound, ownedOnOther])
    assert.equal((await h.db.get("entryway:invites", code)).disabled, false);

  const { html } = await operator.read(inviteUrl);
  assert.deepEqual(listedCodes(html), [own]);
  assert.doesNotMatch(html, /Any PDS|any PDS<|pds-b/);
  assert.equal((await operator.read(`${inviteUrl}?hostId=pds-b`)).status, 403);
  const disable = async (code) => {
    const response = await operator.open(`${inviteUrl}/disable`, {
      method: "POST",
      body: new URLSearchParams({ csrf: operator.csrf, code }),
    });
    return new URL(response.headers.get("location"), h.origin).searchParams.get(
      "notice",
    );
  };
  const notice = await disable(own);
  assert.match(notice, /^A code for one of your PDSes can no longer start/);
  assert.equal((await h.db.get("entryway:invites", own)).disabled, true);
  assert.equal(await disable(onOther), notice);
  assert.equal((await h.db.get("entryway:invites", onOther)).disabled, false);
});

test("every change and every refused one writes one line that names who acted and nothing that was sent", async (t) => {
  const h = await operatorHarness(t, {
    operationIds: true,
    accountActions: {
      updateEmail: async () => ({}),
      revokeSessions: async () => ({}),
      deleteAccount: async () => ({}),
    },
  });
  const did = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "carol.certified.test",
  });
  const elsewhere = await insertAccountWithClaim(h.db, {
    seed: 2,
    handle: "dave.certified.test",
    pdsId: "pds-b",
  });
  const { asPassword, csrf } = await xrpcCallers(h);
  const lines = [];
  for (const level of ["info", "error"])
    t.mock.method(console, level, (line) => lines.push(line));
  const marker = "marker.person@example.test";
  const fields = {
    csrf,
    did,
    email: marker,
    confirm: "carol.certified.test",
    target: marker,
    name: marker,
    ref: marker,
    content: marker,
    hostId: marker,
    code: marker,
    domains: marker,
    clientId: marker,
  };
  const pathOf = (pattern) =>
    pattern.replace(":hostId", "pds-a").replace(":groupId", h.groupId);
  /** Sends one change and returns what was logged about it. */
  const logged = async (path, headers, body) => {
    lines.length = 0;
    const response = await fetch(`${h.origin}${path}`, {
      method: "POST",
      redirect: "manual",
      headers,
      body,
    });
    await response.arrayBuffer();
    const text = lines.join("\n");
    assert.doesNotMatch(text, /marker|person|example\.test/, path);
    assert.ok(!text.includes(did), path);
    const actions = lines
      .map((line) => JSON.parse(line))
      .filter(({ event }) => event === "admin.action");
    assert.equal(actions.length, 1, path);
    assert.ok(actions[0].operationId);
    assert.equal(
      actions[0].operationId,
      response.headers.get("x-request-id"),
      path,
    );
    const { event: _event, operationId: _id, ...action } = actions[0];
    return action;
  };

  const session = { cookie: cookieHeader(h.jar) };
  const operator = { cookie: cookieHeader(h.operator.jar) };
  // The two look a member up and change nothing.
  const lookups = [
    "POST /admin/admins/resolve",
    "POST /admin/operators/:groupId/members/resolve",
  ];
  const posts = mountedRoutes(h).filter(
    (route) =>
      route.startsWith("POST ") &&
      !publicAdminRoutes.includes(route) &&
      !lookups.includes(route),
  );
  assert.ok(posts.includes("POST /admin/authority/activate"));
  for (const route of posts) {
    const pattern = route.slice("POST ".length);
    const isXrpc = pattern.startsWith("/xrpc/");
    const action = isXrpc ? pattern.split(".").at(-1) : pattern;
    const [type, body] = isXrpc
      ? ["application/json", JSON.stringify({ did, email: marker })]
      : ["application/x-www-form-urlencoded", new URLSearchParams(fields)];
    const line = await logged(
      pathOf(pattern),
      { ...session, "content-type": type, "x-admin-csrf": csrf },
      body,
    );
    assert.deepEqual(
      [line.action, line.actorDid, line.actorRole],
      [action, SEED_DID, "fleet-admin"],
    );
    assert.match(line.outcome, /^(ok|[A-Z][A-Za-z]+)$/);
  }

  const change = "/xrpc/org.hypercerts.entryway.admin.updateAccountEmail";
  const json = { "content-type": "application/json" };
  const body = JSON.stringify({ did, email: marker });
  assert.deepEqual(await logged(change, { ...json, ...asPassword }, body), {
    action: "updateAccountEmail",
    actorDid: null,
    actorRole: "fleet-admin",
    outcome: "ok",
  });
  assert.deepEqual(
    await logged("/admin/accounts/email", session, new URLSearchParams(fields)),
    {
      action: "/admin/accounts/email",
      actorDid: SEED_DID,
      actorRole: "fleet-admin",
      outcome: "ok",
    },
  );
  // A session without its token: who tried is known, so it is logged.
  for (const token of [{}, { "x-admin-csrf": "wrong" }])
    assert.deepEqual(
      await logged(change, { ...json, ...session, ...token }, body),
      {
        action: "updateAccountEmail",
        actorDid: SEED_DID,
        actorRole: "fleet-admin",
        outcome: "InvalidCsrf",
      },
    );
  const byOperator = { actorDid: SECOND_DID, actorRole: "pds-operator" };
  for (const [named, outcome] of [
    [did, "ok"],
    [elsewhere, "Forbidden"],
  ]) {
    assert.deepEqual(
      await logged(
        change,
        { ...json, ...operator, "x-admin-csrf": h.operator.csrf },
        JSON.stringify({ did: named, email: marker }),
      ),
      { action: "updateAccountEmail", ...byOperator, outcome },
    );
    assert.deepEqual(
      await logged(
        "/admin/accounts/email",
        operator,
        new URLSearchParams({ ...fields, csrf: h.operator.csrf, did: named }),
      ),
      { action: "/admin/accounts/email", ...byOperator, outcome },
    );
  }
});

test("a PDS operator cannot reset credentials of a fleet admin or another operator on their PDS", async (t) => {
  const updated = [];
  const h = await operatorHarness(t, {
    accountActions: {
      updateEmail: async (authority, did, email) => {
        await authority.authorizeChange?.("admin-email-change", did, "pds-a");
        updated.push(["email", did, email]);
      },
      updatePassword: async (authority, did) => {
        await authority.authorizeChange?.("admin-password-set", did, "pds-a");
        updated.push(["password", did]);
      },
    },
  });
  await activate(h);
  // Seed a fleet admin, a broader operator, and a peer operator on pds-a.
  const broaderDid = "did:plc:broaderoperator000000001";
  const peerDid = "did:plc:peeroperator000000000001";
  const ordinaryDid = await insertAccountWithClaim(h.db, {
    seed: 1,
    handle: "ordinary.certified.test",
    pdsId: "pds-a",
  });
  await insertAccountWithClaim(h.db, {
    seed: 2,
    did: SEED_DID,
    handle: "fleetadmin.certified.test",
    pdsId: "pds-a",
  });
  await insertAccountWithClaim(h.db, {
    seed: 3,
    did: broaderDid,
    handle: "broader.certified.test",
    pdsId: "pds-a",
  });
  await insertAccountWithClaim(h.db, {
    seed: 4,
    did: peerDid,
    handle: "peer.certified.test",
    pdsId: "pds-a",
  });
  const { group: broaderGroup } = await h.xrpc("createOperatorGroup", {
    name: "Broader Ops",
  });
  await h.xrpc("addOperatorGroupMember", {
    groupId: broaderGroup.id,
    did: broaderDid,
  });
  await h.xrpc("grantOperatorGroupPds", {
    groupId: broaderGroup.id,
    hostId: "pds-a",
  });
  await h.xrpc("grantOperatorGroupPds", {
    groupId: broaderGroup.id,
    hostId: "pds-b",
  });
  await h.xrpc("addOperatorGroupMember", {
    groupId: h.groupId,
    did: peerDid,
  });

  const postXrpc = async (method, body) => {
    const res = await fetch(
      `${h.origin}/xrpc/org.hypercerts.entryway.admin.${method}`,
      {
        method: "POST",
        headers: {
          cookie: cookieHeader(h.operator.jar),
          "content-type": "application/json",
          "x-admin-csrf": h.operator.csrf,
        },
        body: JSON.stringify(body),
      },
    );
    return { status: res.status, body: await res.json() };
  };

  for (const targetDid of [SEED_DID, broaderDid, peerDid]) {
    const pw = await postXrpc("updateAccountPassword", {
      did: targetDid,
      password: "new-password-1234",
    });
    assert.deepEqual([pw.status, pw.body.error], [403, "Forbidden"], targetDid);
    const em = await postXrpc("updateAccountEmail", {
      did: targetDid,
      email: "takeover@example.test",
    });
    assert.deepEqual([em.status, em.body.error], [403, "Forbidden"], targetDid);
  }
  // Browser form POST /admin/accounts/email also refuses another console operator.
  const formRefused = await fetch(`${h.origin}/admin/accounts/email`, {
    method: "POST",
    headers: {
      cookie: cookieHeader(h.operator.jar),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      csrf: h.operator.csrf,
      did: peerDid,
      email: "takeover@example.test",
      confirm: "peer.certified.test",
    }),
    redirect: "manual",
  });
  assert.equal(formRefused.status, 403);
  assert.deepEqual(updated, []);

  // An ordinary account on pds-a still succeeds.
  const ok = await postXrpc("updateAccountPassword", {
    did: ordinaryDid,
    password: "new-password-1234",
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(updated, [["password", ordinaryDid]]);
});

test("a PDS operator with no bindable PDS sees no invite create form", async (t) => {
  const h = await operatorHarness(t, { servesInvites: true });
  await activate(h);
  await h.db.update(
    "pds_hosts",
    { lifecycle: "retired" },
    eq(h.db.tables.pds_hosts.id, "pds-a"),
  );
  const { status, html } = await h.operator.read("/admin/invites");
  assert.equal(status, 200);
  assert.match(html, /data-testid="invites-no-bindable-pds"/);
  assert.doesNotMatch(html, /data-testid="invites-create"/);
});

const adminUcanSigner = await UcanRootSigner.fromHex(
  randomBytes(32).toString("hex"),
);
const KEY_TEXT = /ewk1\.[\w-]{22}\.[\w-]{43}/g;
const inAnHour = () => Date.now() + 60 * 60_000;

test("an admin key is given once, by its creation, and never listed", async (t) => {
  const h = await operatorHarness(t);
  const { asPassword, asSession, call } = await xrpcCallers(h);
  const asOperator = {
    cookie: cookieHeader(h.operator.jar),
    "x-admin-csrf": h.operator.csrf,
  };
  const digests = async () =>
    (await h.db.read("delegated_admin_keys")).map((row) => row.secret_hash);
  const made = [];
  for (const [credentials, createdByDid, groupId] of [
    [asPassword, null, null],
    [asSession, SEED_DID, null],
    [asOperator, SECOND_DID, h.groupId],
  ]) {
    const request = {
      hostId: "pds-a",
      label: `  Tool ${made.length} `,
      expiresAt: inAnHour(),
      ...(made.length
        ? { preset: "moderation" }
        : { capabilities: ["/atproto/admin/read", "/atproto/admin/read"] }),
    };
    const response = await fetch(
      `${h.origin}/xrpc/org.hypercerts.entryway.admin.createAdminKey`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...credentials },
        body: JSON.stringify(request),
      },
    );
    const { key, secret } = await response.json();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(secret.match(KEY_TEXT)[0], secret);
    assert.equal(secret.split(".")[1], key.id);
    assert.deepEqual(key, {
      id: key.id,
      label: `Tool ${made.length}`,
      hostId: "pds-a",
      groupId,
      createdByDid,
      audienceDid: null,
      capabilities: made.length
        ? [
            "/atproto/admin/moderation",
            "/atproto/admin/read/get-subject-status",
          ]
        : ["/atproto/admin/read"],
      createdAt: key.createdAt,
      expiresAt: request.expiresAt,
      lastUsedAt: null,
      revokedAt: null,
      revokedByDid: null,
    });
    made.push({ key, secret });
  }
  const secrets = [
    ...made.map(({ secret }) => secret.split(".")[2]),
    ...(await digests()),
  ];
  const assertNoSecret = (text) => {
    for (const secret of secrets) assert.ok(!text.includes(secret));
  };
  for (const [credentials, isOperator] of [
    [asPassword, false],
    [asSession, false],
    [asOperator, true],
  ]) {
    const { status, body } = await call(
      "listAdminKeys?hostId=pds-a",
      undefined,
      credentials,
    );
    assert.equal(status, 200);
    assertNoSecret(JSON.stringify(body));
    const expected = made.map(({ key }) =>
      isOperator && key.createdByDid !== SECOND_DID
        ? { ...key, createdByDid: null }
        : key,
    );
    assert.deepEqual(
      new Map(body.keys.map((key) => [key.id, key])),
      new Map(expected.map((key) => [key.id, key])),
    );
  }
  assertNoSecret(await h.page("/admin/pds/pds-a"));
  const { html } = await h.operator.read("/admin/pds/pds-a");
  assertNoSecret(html);
  assert.ok(!html.includes(SEED_DID));
  assert.match(html, /Tool 0/);

  // The operator ends a key of an administrator, who is told by whom.
  const [{ key: first }, { key: second }] = made;
  const ended = await call("revokeAdminKey", { keyId: first.id }, asOperator);
  assert.equal(ended.body.key.revokedByDid, SECOND_DID);
  const byAdmin = await call("revokeAdminKey", { keyId: second.id }, asSession);
  assert.equal(byAdmin.body.key.revokedByDid, SEED_DID);
  const { body: seen } = await h.operator.call("listAdminKeys?hostId=pds-a");
  const revokers = new Map(
    seen.keys.map(({ id, revokedByDid }) => [id, revokedByDid]),
  );
  assert.deepEqual(
    [revokers.get(first.id), revokers.get(second.id)],
    [SECOND_DID, null],
  );
});

test("an operator makes, sees and ends keys of the granted PDS only, and learns of no other", async (t) => {
  const h = await operatorHarness(t);
  const request = { label: "Tool", preset: "read", expiresAt: inAnHour() };
  const { key } = await h.xrpc("createAdminKey", {
    ...request,
    hostId: "pds-b",
  });
  const stored = () => h.db.read("delegated_admin_keys");
  const before = await stored();
  const refusal = {
    status: 403,
    body: {
      error: "Forbidden",
      message: "That PDS is not one you administer",
    },
  };
  for (const hostId of ["pds-b", "pds-z"]) {
    assert.deepEqual(
      await h.operator.call("createAdminKey", { ...request, hostId }),
      refusal,
    );
    assert.deepEqual(
      await h.operator.call(`listAdminKeys?hostId=${hostId}`),
      refusal,
    );
  }
  for (const keyId of [key.id, "A".repeat(22)]) {
    assert.deepEqual(
      await h.operator.call("revokeAdminKey", { keyId }),
      refusal,
    );
    const page = await h.operator.open("/admin/pds/pds-a/keys/revoke", {
      method: "POST",
      body: new URLSearchParams({ csrf: h.operator.csrf, keyId }),
    });
    assert.equal(page.status, 403);
  }
  assert.deepEqual(await stored(), before);
});

test("the admin key methods need a credential and refuse malformed input", async (t) => {
  const h = await operatorHarness(t);
  const { asPassword, asSession, call } = await xrpcCallers(h);
  await h.stage("pds-c");
  const valid = {
    hostId: "pds-a",
    label: "Tool",
    preset: "read",
    expiresAt: inAnHour(),
  };
  const { did: delegate } = await newDelegate();
  const { body: made } = await call("createAdminKey", valid, asPassword);
  const before = await h.db.read("delegated_admin_keys");
  for (const [name, body] of [
    ["createAdminKey", valid],
    ["revokeAdminKey", { keyId: made.key.id }],
  ]) {
    const { cookie } = asSession;
    const withoutToken = await call(name, body, { cookie });
    assert.equal(withoutToken.body.error, "InvalidCsrf", name);
    assert.equal((await call(name, body, {})).status, 401, name);
  }
  assert.equal(
    (await call("listAdminKeys?hostId=pds-a", undefined, {})).status,
    401,
  );
  const { preset: _preset, ...withoutPreset } = valid;
  const day = 24 * 60 * 60_000;
  for (const [name, body, status = 400, error = "InvalidRequest"] of [
    ["createAdminKey", withoutPreset],
    ["createAdminKey", { ...valid, scope: "all" }],
    ["createAdminKey", { ...valid, capabilities: ["/atproto/admin/read"] }],
    ["createAdminKey", { ...valid, preset: "toString" }],
    ["createAdminKey", { ...valid, label: " " }],
    ["createAdminKey", { ...valid, label: "a\nb" }],
    ["createAdminKey", { ...valid, label: "x".repeat(129) }],
    ["createAdminKey", { ...valid, expiresAt: Date.now() - 1 }],
    ["createAdminKey", { ...valid, expiresAt: Date.now() + 367 * day }],
    ["createAdminKey", { ...valid, expiresAt: "tomorrow" }],
    ...[
      "",
      null,
      "did:plc:delegate",
      "did:web:example.com",
      `${delegate}#${delegate.slice("did:key:".length)}`,
      `${delegate} `,
      [delegate],
    ].map((audienceDid) => ["createAdminKey", { ...valid, audienceDid }]),
    [
      "createAdminKey",
      { ...valid, hostId: "pds-c", audienceDid: delegate },
      409,
      "OperationConflict",
    ],
    ["revokeAdminKey", { keyId: `bafyrei${"a".repeat(51)}` }],
    ["revokeAdminKey", { keyId: `bafyrei${"a".repeat(52)}` }, 404, "NotFound"],
    ...[
      [],
      "/atproto/admin/read",
      ["/"],
      ["/atproto"],
      ["/atproto/admin/"],
      ["/atproto/admin/rea"],
      ["/atproto/admin/read", "/other"],
      Array(21).fill("/atproto/admin/read"),
    ].map((capabilities) => [
      "createAdminKey",
      { ...withoutPreset, capabilities },
    ]),
    ["createAdminKey", { ...valid, hostId: "pds-z" }, 404, "NotFound"],
    // It is staged only.
    ["createAdminKey", { ...valid, hostId: "pds-c" }, 409, "OperationConflict"],
    ["listAdminKeys?hostId=pds-z", undefined, 404, "NotFound"],
    ["listAdminKeys?hostId=../x", undefined],
    ["revokeAdminKey", {}],
    ["revokeAdminKey", { keyId: made.secret }],
    ["revokeAdminKey", { keyId: "A".repeat(22) }, 404, "NotFound"],
  ]) {
    const refused = await call(name, body, asPassword);
    assert.deepEqual(
      [refused.status, refused.body.error],
      [status, error],
      `${name} ${JSON.stringify(body)}`,
    );
    assert.ok(!refused.body.message.includes(made.secret));
  }
  assert.deepEqual(await h.db.read("delegated_admin_keys"), before);
});

test("the PDS page shows a new key once, in the answer to its form, and ends keys", async (t) => {
  const h = await operatorHarness(t);
  const pdsUrl = "/admin/pds/pds-a";
  const expiresOn = new Date(Date.now() + 48 * 60 * 60_000)
    .toISOString()
    .slice(0, 10);
  const { csrf } = await xrpcCallers(h);
  const asAdministrator = (path, init = {}) =>
    fetch(`${h.origin}${path}`, {
      redirect: "manual",
      ...init,
      headers: { cookie: cookieHeader(h.jar) },
    });
  for (const [open, token, did] of [
    [asAdministrator, csrf, SEED_DID],
    [h.operator.open, h.operator.csrf, SECOND_DID],
  ]) {
    const post = (action, fields) =>
      open(`${pdsUrl}/keys/${action}`, {
        method: "POST",
        body: new URLSearchParams({ csrf: token, ...fields }),
      });
    const label = `Tool of ${did}`;
    const created = await post("create", {
      label,
      preset: "invite",
      expiresOn,
    });
    const html = await created.text();
    assert.equal(created.status, 200);
    assert.equal(created.headers.get("location"), null);
    assert.equal(created.headers.get("cache-control"), "no-store");
    const shown = html.match(KEY_TEXT);
    assert.equal(shown.length, 1);
    assert.match(html, /Copy it now; it is not shown again\./);
    const id = shown[0].split(".")[1];
    const [row] = (await h.db.read("delegated_admin_keys")).filter(
      (key) => key.id === id,
    );
    assert.deepEqual(
      [row.label, row.created_by_did, row.expires_at, row.capabilities],
      [label, did, Date.parse(expiresOn), '["/atproto/admin/invite"]'],
    );

    const again = await (await open(pdsUrl)).text();
    assert.doesNotMatch(again, KEY_TEXT);
    assert.doesNotMatch(again, /not shown again/);
    assert.ok(!again.includes(shown[0].split(".")[2]));
    const rowOf = (page) =>
      page.split(`data-testid="admin-key-${id}"`)[1].split("</tr>")[0];
    assert.match(rowOf(again), /keys\/revoke/);

    const refused = await post("create", {
      label: "Another",
      preset: "invite",
      expiresOn: "2001-01-01",
    });
    const { searchParams } = new URL(refused.headers.get("location"), h.origin);
    assert.match(searchParams.get("error"), /^Provide when the key expires/);

    const revoked = await post("revoke", { keyId: id });
    assert.equal(revoked.status, 303);
    assert.doesNotMatch(revoked.headers.get("location"), KEY_TEXT);
    const after = rowOf(await (await open(pdsUrl)).text());
    assert.match(after, /revoked/);
    assert.doesNotMatch(after, /<form/);
  }
});

test("a key for a did:key is given once as delegations, by the method and the form, and listed with its delegate", async (t) => {
  const h = await operatorHarness(t);
  const { asPassword, call } = await xrpcCallers(h);
  const service = await call("getAdminKeyService", undefined, asPassword);
  assert.equal(service.body.did, adminUcanSigner.did());
  assert.deepEqual(
    (await h.operator.call("getAdminKeyService")).body,
    service.body,
  );

  const delegate = await newDelegate();
  const { status, body } = await h.operator.call("createAdminKey", {
    hostId: "pds-a",
    label: "Signer",
    preset: "moderation",
    expiresAt: inAnHour(),
    audienceDid: delegate.did,
  });
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body), ["keys", "delegations"]);
  // Another program reads them, and names them as Entryway does.
  await openGrant(delegate, body);
  const rows = await h.db.read("delegated_admin_keys");
  assert.deepEqual(
    rows.map((row) => [row.id, row.audience_did, row.secret_hash]).sort(),
    body.keys.map(({ id }) => [id, delegate.did, null]).sort(),
  );
  assert.ok(!JSON.stringify(rows).includes(body.delegations));

  const pdsUrl = "/admin/pds/pds-a";
  const create = (audienceDid) =>
    h.operator.open(`${pdsUrl}/keys/create`, {
      method: "POST",
      body: new URLSearchParams({
        csrf: h.operator.csrf,
        label: "From the form",
        preset: "read",
        expiresOn: new Date(Date.now() + 48 * 60 * 60_000)
          .toISOString()
          .slice(0, 10),
        audienceDid,
      }),
    });
  const response = await create(` ${delegate.did} `);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(html, KEY_TEXT);
  assert.match(html, /Copy them now; they are not shown again\./);
  const [, delegations] = html.match(/value="(C[\w-]{100,})"/);
  await openGrant(delegate, { keys: [{ hostId: "pds-a" }], delegations });

  const again = await (await h.operator.open(pdsUrl)).text();
  assert.ok(!again.includes(delegations));
  assert.doesNotMatch(again, /not shown again/);
  assert.equal(again.split(`for <code>${delegate.did}</code>`).length, 4);

  const refused = await create("did:plc:delegate");
  const { searchParams } = new URL(refused.headers.get("location"), h.origin);
  assert.match(
    searchParams.get("error"),
    /^Provide the delegate as the did:key/,
  );
  assert.equal((await h.db.read("delegated_admin_keys")).length, 3);
});

test("the form makes a key for single methods, under the rules of the method", async (t) => {
  const h = await operatorHarness(t);
  const pdsUrl = "/admin/pds/pds-a";
  const html = await (await h.operator.open(pdsUrl)).text();
  const offered = [
    ...html.matchAll(/name="capabilities" value="([^"]+)"/g),
  ].map(([, command]) => command);
  const { body: service } = await h.operator.call("getAdminKeyService");
  assert.deepEqual(offered, service.commands);
  const create = async (preset, capabilities) => {
    const body = new URLSearchParams({
      csrf: h.operator.csrf,
      label: "Chosen",
      preset,
      expiresOn: new Date(Date.now() + 48 * 60 * 60_000)
        .toISOString()
        .slice(0, 10),
    });
    for (const command of capabilities) body.append("capabilities", command);
    return h.operator.open(`${pdsUrl}/keys/create`, { method: "POST", body });
  };
  const stored = async () =>
    (await h.db.read("delegated_admin_keys")).map(({ capabilities }) =>
      JSON.parse(capabilities),
    );
  for (const [preset, capabilities] of [
    ["", []],
    ["read", offered.slice(0, 1)],
    ["", ["/atproto"]],
    ["", [offered[0], "/other"]],
    ["", offered.slice(0, 21)],
  ]) {
    const refused = await create(preset, capabilities);
    const { searchParams } = new URL(refused.headers.get("location"), h.origin);
    assert.match(
      searchParams.get("error"),
      /^Provide either a preset, or capabilities/,
    );
  }
  assert.deepEqual(await stored(), []);
  for (const chosen of [offered.slice(0, 1), offered.slice(0, 20)]) {
    const created = await create("", chosen);
    assert.equal(created.status, 200);
    assert.equal((await created.text()).match(KEY_TEXT).length, 1);
    const longest = (await stored()).sort((a, b) => a.length - b.length).at(-1);
    assert.deepEqual(longest, chosen);
  }
});

test("a PDS that can have no more keys, or none, says why", async (t) => {
  const h = await operatorHarness(t);
  const { asPassword, csrf, call } = await xrpcCallers(h);
  const request = {
    hostId: "pds-a",
    label: "Tool",
    preset: "read",
    expiresAt: inAnHour(),
  };
  await h.db.insert(
    "delegated_admin_keys",
    Array.from({ length: 100 }, (_, index) => ({
      id: `key-${index}`,
      label: "a tool",
      host_id: "pds-a",
      capabilities: "[]",
      secret_hash: "digest",
      created_at: 1,
      expires_at: request.expiresAt,
    })),
  );
  const full = {
    status: 409,
    body: {
      error: "OperationConflict",
      message:
        "This PDS has 100 usable admin keys, the most it can have. Revoke one that is not needed, then create the key",
    },
  };
  assert.deepEqual(await call("createAdminKey", request, asPassword), full);
  assert.deepEqual(await h.operator.call("createAdminKey", request), full);
  const form = await h.post("/admin/pds/pds-a/keys/create", {
    csrf,
    label: "Tool",
    preset: "read",
    expiresOn: new Date(Date.now() + 48 * 60 * 60_000)
      .toISOString()
      .slice(0, 10),
  });
  assert.equal(form.searchParams.get("error"), full.body.message);

  await h.stage("pds-c");
  await h.xrpc("grantOperatorGroupPds", {
    groupId: h.groupId,
    hostId: "pds-c",
  });
  const staged = { ...request, hostId: "pds-c" };
  const unfit = {
    status: 409,
    body: {
      error: "OperationConflict",
      message: "Admin keys need a PDS that is associated and not retired",
    },
  };
  assert.deepEqual(await call("createAdminKey", staged, asPassword), unfit);
  assert.deepEqual(await h.operator.call("createAdminKey", staged), unfit);
  assert.equal((await h.db.read("delegated_admin_keys")).length, 100);
});

test("a key whose page cannot be shown is reported as created, without its secret", async (t) => {
  const h = await operatorHarness(t, { operationIds: true });
  const { csrf } = await xrpcCallers(h);
  const { read } = h.db;
  h.db.read = (table, ...rest) => {
    // The page lists the keys; the creation reads none.
    if (table === "delegated_admin_keys")
      throw Object.assign(new Error("busy"), {
        status: 503,
        error: "AuthorityBusy",
      });
    return read.call(h.db, table, ...rest);
  };
  t.after(() => {
    h.db.read = read;
  });
  const lines = [];
  for (const level of ["info", "error"])
    t.mock.method(console, level, (line) => lines.push(JSON.parse(line)));
  const response = await fetch(`${h.origin}/admin/pds/pds-a/keys/create`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie: cookieHeader(h.jar) },
    body: new URLSearchParams({
      csrf,
      label: "Tool",
      preset: "read",
      expiresOn: new Date(Date.now() + 48 * 60 * 60_000)
        .toISOString()
        .slice(0, 10),
    }),
  });
  const html = await response.text();
  h.db.read = read;
  assert.equal(response.status, 200, html);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const [stored, ...more] = await h.db.read("delegated_admin_keys");
  assert.deepEqual(more, []);
  assert.equal(stored.revoked_at, null);
  assert.ok(html.includes(stored.id));
  assert.match(html, /was created, but Entryway could not show it/);
  assert.match(html, /Its secret cannot be shown again\. Revoke this key/);
  assert.match(html, /href="\/admin\/pds\/pds-a"/);
  assert.doesNotMatch(html, KEY_TEXT);
  const [action] = lines.filter(({ event }) => event === "admin.action");
  assert.equal(action.outcome, "ok");
  assert.ok(lines.some(({ code }) => code === "AuthorityBusy"));
});

test("admin XRPC and pages project per-host Spaces migration health across active, failing, converged, complete, and absent states", async (t) => {
  const h = await operatorHarness(t);
  const recordSample = async (hostId, spacesMigration) => {
    const { intended } = await h.xrpc(`getPdsPolicy?hostId=${hostId}`);
    const claim = await h.health.claim(
      hostId,
      1,
      30_000,
      0,
      intended.fingerprint,
    );
    await h.health.complete(claim, {
      publicOk: true,
      internalOk: true,
      ...(spacesMigration === undefined ? {} : { spacesMigration }),
    });
  };
  await recordSample("pds-b");

  const cases = [
    {
      sample: {
        publisher: "entryway",
        total: 10,
        storesMigrated: 8,
        keysPublished: 5,
        unpublishable: 1,
        deactivated: 1,
        failing: 0,
        sweepFailing: 0,
      },
      badge: "Spaces: 3 unpublished",
      detailPatterns: [
        /Unpublished:\s*3/,
        /Keys published:\s*5 \/ 10/,
        /Stores migrated:\s*8 \/ 10/,
        /Unpublishable:\s*1.*Deactivated:\s*1/,
        /Failing:\s*0.*Sweep failing:\s*0/,
      ],
      complete: false,
    },
    {
      sample: {
        publisher: "entryway",
        total: 10,
        storesMigrated: 9,
        keysPublished: 7,
        unpublishable: 0,
        deactivated: 0,
        failing: 2,
        sweepFailing: 1,
      },
      badge: "Spaces: 3 unpublished (failing)",
      detailPatterns: [/Failing:\s*2.*Sweep failing:\s*1/],
      complete: false,
    },
    {
      sample: {
        publisher: "entryway",
        total: 10,
        storesMigrated: 10,
        keysPublished: 8,
        unpublishable: 1,
        deactivated: 1,
        failing: 0,
        sweepFailing: 0,
      },
      badge: "Spaces: Ready for complete",
      detailPatterns: [/Unpublished:\s*0/, /Keys published:\s*8 \/ 10/],
      complete: false,
    },
    {
      sample: { publisher: "entryway" },
      badge: "Spaces: Complete",
      detailPatterns: [/data-testid="pds-spaces-complete"[^>]*>Complete</],
      complete: true,
    },
  ];

  for (const { sample, badge, detailPatterns, complete } of cases) {
    await recordSample("pds-a", sample);

    const detail = await h.xrpc("getPdsHost?hostId=pds-a");
    assert.deepEqual(detail.health.spacesMigration, sample);
    const listed = await h.xrpc("listPdsHosts");
    const listedA = listed.hosts.find(({ hostId }) => hostId === "pds-a");
    const listedB = listed.hosts.find(({ hostId }) => hostId === "pds-b");
    assert.deepEqual(listedA.health.spacesMigration, sample);
    assert.equal(Object.hasOwn(listedB.health, "spacesMigration"), false);

    const opStatus = await h.operator.call("getPdsHostStatus?hostId=pds-a");
    assert.equal(opStatus.status, 200);
    assert.deepEqual(opStatus.body.host.health.spacesMigration, sample);
    const opList = await h.operator.call("listPdsHostStatuses");
    assert.equal(opList.status, 200);
    assert.deepEqual(opList.body.hosts[0].health.spacesMigration, sample);

    const fleetHtml = await h.page("/admin");
    assert.match(
      fleetHtml,
      new RegExp(
        `data-testid="pds-spaces-badge-pds-a"[^>]*>\\s*${badge.replace(/[()]/g, "\\$&")}\\s*<`,
      ),
    );
    assert.doesNotMatch(fleetHtml, /data-testid="pds-spaces-badge-pds-b"/);

    const detailHtml = (await h.page("/admin/pds/pds-a")).replaceAll(
      /\s+/g,
      " ",
    );
    assert.match(detailHtml, /data-testid="pds-spaces-migration"/);
    assert.match(detailHtml, /<code>entryway<\/code>/);
    for (const pattern of detailPatterns) assert.match(detailHtml, pattern);
    if (!complete)
      assert.doesNotMatch(detailHtml, /data-testid="pds-spaces-complete"/);

    const detailB = await h.page("/admin/pds/pds-b");
    assert.doesNotMatch(detailB, /data-testid="pds-spaces-migration"/);

    const opHtml = (await h.operator.read("/admin/pds/pds-a")).html.replaceAll(
      /\s+/g,
      " ",
    );
    assert.match(opHtml, /data-testid="pds-operator-spaces-migration"/);
    assert.ok(opHtml.includes(badge), `operator page missing ${badge}`);
  }
});

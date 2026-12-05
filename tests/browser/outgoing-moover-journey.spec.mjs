import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import {
  call,
  errorName,
  snapshotPublicRepo,
} from "../support/helpers/incoming-journey.mjs";
import {
  waitForMailpitCode,
  waitForMailpitSubject,
} from "../support/helpers/mailpit.mjs";
import {
  managedSourceForDid,
  outwardSandbox,
} from "../support/helpers/outward-sandbox.mjs";
import {
  assertSuccessor,
  checkPausedImport,
  isAuthRefusal,
  matchDepartureAttempts,
  moveSettings,
  observePartial,
  plcReader,
  sessionObservation,
  sourceHead,
  strictGet,
  verifiedRepo,
} from "../support/helpers/outgoing-moover.mjs";
import {
  login,
  post,
  recordReceipt,
  repoStatus,
  responseBody,
  seedOutwardSource,
  signupOutwardSource,
  write,
} from "../support/helpers/outgoing-source.mjs";
import {
  clientMetadata,
  forkOrigin,
  routes,
} from "../support/outgoing-moover-gate.mjs";
import { consumeRunnerDeparture } from "../support/run-outgoing-moover.mjs";

const xrpc = (name) => `/xrpc/com.atproto.${name}`;
const note = (message) => console.log(`outgoing-moover ${message}`);
const heading = (page, name) =>
  page.getByRole("heading", { name, exact: true });
const setField = (field, value) =>
  field.evaluate((input, text) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);

// No routing, no request or browser console dumps. Selected responses are used
// in memory for origin, principal and stage checks; credentials never leave it.
function browserTraffic(page, access, source) {
  const allowed = new Set([
    forkOrigin,
    access.entrywayUrl,
    source,
    access.plcUrl,
    access.sourceUrl,
  ]);
  const attempts = new Map();
  const operationRequests = [];
  let foreignResponse = false;
  let signingStarted = false;
  let statsRequests = 0;
  page.on("request", (request) => {
    const { origin, pathname } = new URL(request.url());
    const method = request.method();
    const attempt = { origin, pathname, method };
    attempts.set(request, attempt);
    if (["GET", "HEAD", "OPTIONS"].includes(method)) return;
    // The reviewed UI always attempts a fire-and-forget completion count.
    // Its exact target is a non-resolving .invalid name, never a live service.
    if (
      signingStarted &&
      method === "POST" &&
      origin === "https://xrpc.invalid" &&
      pathname === "/xrpc/com.pdsmoover.backup.recordMigration" &&
      ++statsRequests === 1
    )
      return;
    if (
      method === "POST" &&
      [source, access.sourceUrl].includes(origin) &&
      [xrpc("server.createSession"), xrpc("server.refreshSession")].includes(
        pathname,
      )
    )
      return;
    if (
      pathname.startsWith("/xrpc/") ||
      !allowed.has(origin) ||
      origin === access.plcUrl
    )
      operationRequests.push(attempt);
  });
  page.on("response", (response) => {
    const { origin, protocol } = new URL(response.url());
    if (protocol === "data:" || protocol === "blob:") return;
    if (!allowed.has(origin)) {
      foreignResponse = true;
      return;
    }
    const attempt = attempts.get(response.request());
    if (attempt) attempt.response = response;
  });
  const matchingAttempts = (origin, pathname, method) =>
    [...attempts.values()].filter(
      (attempt) =>
        attempt.origin === origin &&
        attempt.pathname === pathname &&
        attempt.method === method,
    );
  const describe = async (attempt) => {
    const { response } = attempt;
    if (!response) return attempt;
    const status = response.status();
    if (![400, 401, 403].includes(status))
      return { ...attempt, result: { status } };
    const [nonce, wwwAuthenticate, body] = await Promise.all([
      response.headerValue("dpop-nonce"),
      response.headerValue("www-authenticate"),
      response.json().catch(() => null),
    ]);
    return {
      ...attempt,
      result: {
        status,
        nonce: Boolean(nonce),
        wwwAuthenticate,
        error: body?.error,
      },
    };
  };
  return {
    matching(origin, pathname, method) {
      return matchingAttempts(origin, pathname, method)
        .map(({ response }) => response)
        .filter(Boolean);
    },
    beginSigning() {
      signingStarted = true;
    },
    async onlyOperations(expected) {
      const length = operationRequests.length;
      const observed = await Promise.all(operationRequests.map(describe));
      assert.equal(foreignResponse, false);
      assert.equal(operationRequests.length, length);
      matchDepartureAttempts(
        observed,
        expected.map(([origin, name, outcome = 200]) => ({
          origin,
          pathname: xrpc(name),
          method: "POST",
          outcome,
        })),
      );
    },
    async one(origin, pathname, method, outcome = 200) {
      const observed = await Promise.all(
        matchingAttempts(origin, pathname, method).map(describe),
      );
      const [terminal] = matchDepartureAttempts(observed, [
        { origin, pathname, method, outcome },
      ]);
      return terminal.response;
    },
  };
}

async function oauthSignIn(page, traffic, access, source, identity) {
  const issuer = access.entrywayUrl;
  const { enterSignInCode } =
    await import("../support/helpers/browser-oauth.mjs");
  assert.equal((await page.goto(`${forkOrigin}/moover`)).status(), 200);
  const submit = page.locator(
    "main form:has(#sign-in-handle) #sign-in:enabled",
  );
  await submit.waitFor({ state: "visible" });
  await page.locator("#sign-in-handle").fill(identity.handle);
  const since = Date.now();
  await submit.click();
  await page.waitForURL((url) => url.origin === issuer, { timeout: 45_000 });
  const email = page
    .locator('form[action="/auth/email"]')
    .filter({ has: page.locator("input#email") });
  const otp = page.locator('form[action="/auth/verify"]');
  await email.or(otp).filter({ visible: true }).waitFor();
  if (await email.isVisible()) {
    assert.equal(new URL(page.url()).origin, issuer);
    await setField(email.getByLabel("Email address"), identity.email);
    await email
      .getByRole("button", { name: "Send sign-in code", exact: true })
      .click();
  }
  await otp.waitFor();
  assert.equal(new URL(page.url()).origin, issuer);
  const message = await waitForMailpitCode({
    recipient: identity.email,
    since,
    baseUrl: access.mailpitUrl,
  });
  await enterSignInCode(page, message.code);
  await otp.getByRole("button", { name: "Verify code", exact: true }).click();
  const consent = page.locator('form[action="/auth/consent"]');
  await consent.waitFor();
  assert.equal(new URL(page.url()).origin, issuer);
  assert.equal(
    await consent.locator('input[name="did"]').inputValue(),
    identity.did,
  );
  await page.getByText("PDS MOOver", { exact: true }).first().waitFor();
  await consent
    .getByRole("button", { name: "Allow access", exact: true })
    .click();
  await page.waitForURL(
    (url) => url.origin === forkOrigin && url.pathname === "/moover",
  );
  await heading(page, "Choose your new server").waitFor();
  await page
    .locator('button[aria-controls="account-menu"]')
    .getByText(`@${identity.handle}`, { exact: true })
    .waitFor();
  const par = await traffic.one(issuer, "/oauth/par", "POST", 201);
  assert.ok(await par.request().headerValue("dpop"));
  await traffic.one(issuer, "/auth/verify", "POST");
  await traffic.one(issuer, "/auth/consent", "POST", 303);
  const callback = await traffic.one(forkOrigin, "/oauth/callback", "GET");
  const query = new URL(callback.url()).searchParams;
  assert.ok(query.get("code") && query.get("state") && !query.has("error"));
  const token = await traffic.one(issuer, "/oauth/token", "POST");
  assert.equal(
    new URLSearchParams(token.request().postData()).get("grant_type"),
    "authorization_code",
  );
  assert.ok(await token.request().headerValue("dpop"));
  const body = await token.json();
  assert.equal(body.sub, identity.did);
  assert.equal(body.token_type?.toLowerCase(), "dpop");
  const sessions = traffic
    .matching(source, xrpc("server.getSession"), "GET")
    .filter((response) => response.ok());
  assert.ok(sessions.length > 0);
  for (const response of sessions) {
    assert.ok(await response.request().headerValue("dpop"));
    const session = await response.json();
    assert.equal(session.did, identity.did);
    assert.equal(session.handle, identity.handle);
  }
  await traffic.onlyOperations([]);
  return message.messageId;
}

async function fillWizard(page, destination, identity) {
  await page.locator("#new-pds").fill(destination);
  await page.locator("#step-2-next").click();
  await page
    .getByRole("heading", { name: /^Create your new account/ })
    .waitFor();
  await setField(page.locator("#new-email"), identity.email);
  await page.locator("#new-handle").fill(identity.handle);
  await setField(page.locator("#new-password"), identity.password);
  await setField(page.locator("#confirm-new-password"), identity.password);
  await page.locator("#step-3-next").click();
  const review = page.locator("#moover-form");
  await review
    .getByRole("heading", { name: "Sign the papers", exact: true })
    .waitFor();
  await review.locator("#confirmation").check();
  const policies = review.locator("#accept-policies");
  // The disposable stock profile declares neither terms nor privacy links.
  assert.equal(await policies.count(), 0);
  return review.getByRole("button", {
    name: `MOOve to ${new URL(destination).hostname}`,
    exact: true,
  });
}

function assertSession(session, identity, active) {
  assert.equal(session.did, identity.did);
  assert.equal(session.handle, identity.handle);
  assert.equal(session.email, identity.email);
  assert.equal(session.active, active);
  assert.ok(
    typeof session.accessJwt === "string" && session.accessJwt.length > 0,
  );
}

async function assertActiveDestination(
  destination,
  identity,
  inventory,
  repoKey,
) {
  const session = responseBody(
    await login(destination, identity.did, identity.password),
  );
  assertSession(session, identity, true);
  assert.equal(await repoStatus(destination, identity.did), "active");
  assert.deepEqual(
    await snapshotPublicRepo(destination, identity.did),
    inventory,
  );
  const value = post("Fresh write authenticated on destination");
  const rkey = "3mznesxxhic2f";
  const record = recordReceipt(
    identity.did,
    rkey,
    value,
    await write(destination, identity.did, session.accessJwt, rkey, value),
  );
  const updated = {
    records: [...inventory.records, record],
    blobs: inventory.blobs,
  };
  assert.deepEqual(
    await snapshotPublicRepo(destination, identity.did),
    updated,
  );
  await verifiedRepo(destination, identity.did, updated, repoKey);
  assert.equal(
    (
      await strictGet(
        destination,
        `${xrpc("identity.resolveHandle")}?handle=${identity.handle}`,
      )
    ).did,
    identity.did,
  );
}

test("pinned fork UI moves a populated managed account to the independent PDS", async () => {
  let stage = "one-shot-guard";
  let browser;
  let identity;
  let source;
  let destination;
  let read;
  let initial;
  try {
    const { access, destinationRotationKey } = consumeRunnerDeparture();
    const config = JSON.parse(
      readFileSync(process.env.SERVICE_CONFIG_PATH, "utf8"),
    );
    const roles = outwardSandbox(access, config, {
      project: access.project,
      mailpitUrl: process.env.MAILPIT_URL,
    });
    stage = "strict-local-services";
    destination = roles.independentDestination.origin;
    assert.equal(access.entrywayUrl, routes.entrywayUrl);
    assert.equal(destination, routes.sourceUrl);
    const metadata = await strictGet(forkOrigin, "/oauth-client-metadata.json");
    assert.equal(metadata.client_id, clientMetadata);
    assert.deepEqual(metadata.redirect_uris, [`${forkOrigin}/oauth/callback`]);
    assert.equal(metadata.token_endpoint_auth_method, "none");
    assert.equal(metadata.dpop_bound_access_tokens, true);
    const issuer = await strictGet(
      access.entrywayUrl,
      "/.well-known/oauth-authorization-server",
    );
    assert.equal(issuer.issuer, access.entrywayUrl);
    for (const [property, path] of [
      ["authorization_endpoint", "/oauth/authorize"],
      ["pushed_authorization_request_endpoint", "/oauth/par"],
      ["token_endpoint", "/oauth/token"],
    ])
      assert.equal(issuer[property], `${access.entrywayUrl}${path}`);
    const described = await strictGet(
      destination,
      xrpc("server.describeServer"),
    );
    assert.equal(described.did, roles.independentDestination.did);
    assert.notEqual(described.inviteCodeRequired, true);
    assert.deepEqual(described.availableUserDomains, [
      `.${new URL(destination).hostname}`,
    ]);
    assert.ok(
      !described.links?.privacyPolicy && !described.links?.termsOfService,
    );
    await strictGet(access.mailpitUrl, "/api/v1/info");
    note("stage=strict-local-services status=passed");

    stage = "fresh-source-and-baseline";
    const sourcePassword = `Outward-source-${randomUUID()}!`;
    identity = await signupOutwardSource(access.entrywayUrl, sourcePassword);
    const { did, handle, email } = identity;
    read = plcReader(access.plcUrl, did);
    source = managedSourceForDid(roles.managed, await read(), did).origin;
    assert.equal(source, roles.managed[0].origin);
    const resource = await strictGet(
      source,
      "/.well-known/oauth-protected-resource",
    );
    assert.deepEqual(resource.authorization_servers, [access.entrywayUrl]);
    const resolved = await strictGet(
      access.entrywayUrl,
      `${xrpc("identity.resolveHandle")}?handle=${handle}`,
    );
    assert.equal(resolved.did, did);
    const { sourceSession, inventory } = await seedOutwardSource({
      source,
      did,
      sourcePassword,
      sourceEmail: email,
    });
    assertSession(sourceSession, identity, true);
    initial = await sourceHead(read, { did, handle, source, config });
    const sourceKey = initial.operation.verificationMethods.atproto;
    const initialCommit = await verifiedRepo(source, did, inventory, sourceKey);
    assert.equal(await repoStatus(destination, did), "not-found");
    note("stage=fresh-source-and-baseline status=passed records=2 blobs=1");

    stage = "fork-otp-consent-callback";
    browser = await chromium.launch();
    const page = await browser.newPage({ ignoreHTTPSErrors: false });
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(25_000);
    const traffic = browserTraffic(page, access, source);
    const oauthMail = await oauthSignIn(
      page,
      traffic,
      access,
      source,
      identity,
    );
    note("stage=fork-otp-consent-callback status=passed");

    stage = "normal-fork-data-transfer";
    const destIdentity = {
      did,
      handle: `out-${randomUUID().replaceAll("-", "").slice(0, 14)}${described.availableUserDomains[0]}`,
      email: `out-destination-${randomUUID()}@example.test`,
      password: `Outward-destination-${randomUUID()}!`,
    };
    assert.ok(
      email !== destIdentity.email &&
        sourcePassword !== destIdentity.password &&
        handle !== destIdentity.handle,
    );
    const transfer = await fillWizard(page, destination, destIdentity);
    assert.equal(new URL(page.url()).origin, forkOrigin);
    assert.equal(await repoStatus(destination, did), "not-found");
    await traffic.onlyOperations([]);
    const since = Date.now();
    await transfer.click();
    const signing = page
      .locator("form")
      .filter({ has: page.locator("#plc-token") });
    await signing
      .getByRole("heading", {
        name: `MOOving to ${new URL(destination).hostname}`,
        exact: true,
      })
      .waitFor({ timeout: 90_000 });
    const transferOperations = [
      [destination, "server.createAccount"],
      [destination, "repo.importRepo"],
      [destination, "repo.uploadBlob"],
      [source, "identity.requestPlcOperationSignature"],
    ];
    await traffic.onlyOperations(transferOperations);
    const created = await (
      await traffic.one(destination, xrpc("server.createAccount"), "POST")
    ).json();
    assert.equal(created.did, did);
    assert.equal(created.handle, destIdentity.handle);
    await traffic.one(destination, xrpc("repo.importRepo"), "POST");
    await traffic.one(destination, xrpc("repo.uploadBlob"), "POST");
    await traffic.one(
      source,
      xrpc("identity.requestPlcOperationSignature"),
      "POST",
    );
    const pausedLogin = await (
      await traffic.one(destination, xrpc("server.createSession"), "POST")
    ).json();
    assertSession(pausedLogin, destIdentity, false);
    note(
      "stage=normal-fork-data-transfer status=passed preferences=unknown-no-appview",
    );

    stage = "before-signing-independent-integrity-and-custody";
    const advanced = signing.getByRole("tab", {
      name: "Advanced",
      exact: true,
    });
    await advanced.waitFor();
    if ((await advanced.getAttribute("aria-selected")) !== "true")
      await advanced.click();
    const keyRows = signing
      .locator("ol > li")
      .filter({ has: page.locator("code") });
    await keyRows.first().waitFor();
    const selected = await keyRows.evaluateAll((rows) =>
      rows
        .filter(
          (row) =>
            ![...row.querySelectorAll("button")].some(
              (button) => button.textContent.trim() === "Undo",
            ),
        )
        .map((row) => row.querySelector("code").textContent.trim()),
    );
    assert.equal(await signing.locator("#backups-signup").isChecked(), false);
    const recommend = (origin, token) =>
      call(origin, "com.atproto.identity.getRecommendedDidCredentials", {
        token,
      }).then(responseBody);
    const [newCredentials, oldCredentials] = await Promise.all([
      recommend(destination, pausedLogin.accessJwt),
      recommend(source, sourceSession.accessJwt),
    ]);
    assert.deepEqual(oldCredentials.rotationKeys, [
      initial.operation.rotationKeys[1],
    ]);
    assert.equal(oldCredentials.verificationMethods.atproto, sourceKey);
    const expected = moveSettings(initial, newCredentials, {
      destination,
      handle: destIdentity.handle,
      destinationRotationKey,
      selected,
    });
    await checkPausedImport(
      destination,
      did,
      inventory,
      pausedLogin.accessJwt,
      initialCommit,
      sourceKey,
    );
    assert.equal(await repoStatus(source, did), "active");
    assert.equal(
      await verifiedRepo(source, did, inventory, sourceKey),
      initialCommit,
    );
    const message = await waitForMailpitSubject({
      recipient: email,
      since,
      subject: "Your Entryway verification code",
    });
    assert.notEqual(message.ID, oauthMail);
    const proof = /^Use (\d{8}) to continue with your Entryway account\./.exec(
      message.Text,
    )?.[1];
    assert.ok(proof);
    assert.deepEqual(
      await sourceHead(read, { did, handle, source, config }),
      initial,
    );
    await traffic.onlyOperations(transferOperations);
    assert.equal(new URL(page.url()).origin, forkOrigin);
    note(
      "stage=before-signing-independent-integrity-and-custody status=passed",
    );

    stage = "single-fork-plc-submit-and-cutover";
    await setField(signing.locator("#plc-token"), proof);
    traffic.beginSigning();
    await signing
      .getByRole("button", { name: "Sign the papers", exact: true })
      .click();
    await page
      .getByText("Congratulations! You have MOOved", { exact: false })
      .waitFor({ timeout: 45_000 });
    const verifyMove = async () => {
      const [operation, audit, document] = await Promise.all([
        read("/log/last"),
        read("/log/audit"),
        read(),
      ]);
      await assertSuccessor({
        initial,
        expected,
        operation,
        audit,
        document,
        did,
      });
      return operation;
    };
    const cutover = await verifyMove();
    const signed = await (
      await traffic.one(source, xrpc("identity.signPlcOperation"), "POST")
    ).json();
    assert.deepEqual(signed.operation, cutover);
    await traffic.one(destination, xrpc("identity.submitPlcOperation"), "POST");
    await traffic.one(destination, xrpc("server.activateAccount"), "POST");
    const cutoverOperations = [
      ...transferOperations,
      [source, "identity.signPlcOperation"],
      [destination, "identity.submitPlcOperation"],
      [destination, "server.activateAccount"],
    ];
    const outcome = page.locator("#deactivate-old");
    await outcome.waitFor({ timeout: 30_000 });
    const fallback = outcome.locator("#turn-off-form");
    const usedPasswordFallback = await fallback.isVisible();
    if (usedPasswordFallback) {
      cutoverOperations.push([
        source,
        "server.deactivateAccount",
        "auth-refusal",
      ]);
      assert.equal(await repoStatus(source, did), "active");
      assert.equal(await repoStatus(destination, did), "active");
      await verifyMove();
      assert.equal(
        await fallback.locator("#turn-off-handle").inputValue(),
        did,
      );
      await setField(fallback.locator("#turn-off-password"), sourcePassword);
      await traffic.onlyOperations(cutoverOperations);
      await fallback
        .getByRole("button", { name: "Turn off my old account", exact: true })
        .click();
    }
    cutoverOperations.push([source, "server.deactivateAccount"]);
    await outcome.getByText("is now deactivated", { exact: false }).waitFor();
    await traffic.onlyOperations(cutoverOperations);
    assert.equal(await repoStatus(source, did), "deactivated");
    note(
      `stage=single-fork-plc-submit-and-cutover status=passed source-deactivation=${usedPasswordFallback ? "ui-password" : "ui-oauth"}`,
    );

    stage = "destination-access-and-source-observation";
    await assertActiveDestination(
      destination,
      destIdentity,
      inventory,
      expected.verificationMethods.atproto,
    );
    const retainedTokens = [sourceSession.accessJwt];
    for (const [kind, attempt] of [
      [
        "existing-access",
        () =>
          call(source, "com.atproto.server.getSession", {
            token: sourceSession.accessJwt,
          }),
      ],
      [
        "existing-refresh",
        () =>
          call(source, "com.atproto.server.refreshSession", {
            token: sourceSession.refreshJwt,
          }),
      ],
      ["fresh-password", () => login(source, did, sourcePassword)],
    ]) {
      const observation = sessionObservation(
        await attempt(),
        identity,
        kind !== "existing-access",
      );
      if (observation.access) retainedTokens.push(observation.access);
      note(`source-credential=${kind} state=${observation.state}`);
    }
    const retained = await call(source, "com.atproto.sync.getRepo", {
      params: { did },
    });
    assert.equal(retained.status, 400);
    assert.equal(errorName(retained), "RepoDeactivated");
    let retainedVerified = false;
    for (const token of retainedTokens) {
      const exported = await call(source, "com.atproto.sync.getRepo", {
        token,
        params: { did },
      });
      if (exported.status === 200) {
        assert.equal(
          await verifiedRepo(source, did, inventory, sourceKey, token),
          initialCommit,
        );
        for (const { cid, bytes } of inventory.blobs) {
          const served = await call(source, "com.atproto.sync.getBlob", {
            token,
            params: { did, cid },
          });
          assert.equal(served.status, 200);
          assert.deepEqual(served.content, bytes);
        }
        retainedVerified = true;
        break;
      }
      assert.ok(
        isAuthRefusal(exported.status, errorName(exported)) ||
          (exported.status === 400 &&
            errorName(exported) === "RepoDeactivated"),
      );
    }
    note(
      `source-repo=deactivated public-export=denied retained-inventory=${retainedVerified ? "verified" : "unavailable"}`,
    );
    await verifyMove();
    await traffic.onlyOperations(cutoverOperations);
    await browser.close();
    browser = undefined;
    note("stage=destination-access-and-source-observation status=passed");
  } catch {
    // Stop browser-driven activity before bounded, passive reads. Do not turn
    // any observed partial state into success, recovery or a second attempt.
    await browser?.close().catch(() => {});
    if (identity && read && destination) {
      const [head, host, old, next] = await observePartial({
        read,
        initial,
        source,
        destination,
        did: identity.did,
      });
      note(
        `partial-head=${head} did-host=${host} source=${old} destination=${next}`,
      );
    }
    throw new Error(`outgoing-moover stage=${stage} status=failed no-replay`);
  }
});

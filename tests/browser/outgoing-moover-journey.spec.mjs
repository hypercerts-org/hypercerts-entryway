import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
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
import {
  signInThroughFork,
  stageWizardToReview,
} from "../support/outgoing-moover-drivers.mjs";
import { forkSurface } from "../support/outgoing-moover-fork-surface.mjs";
import {
  sessionsLeg,
  terminalOauthLeg,
  zeroMoveLeg,
} from "../support/outgoing-moover-legs.mjs";
import { recordTraffic } from "../support/outgoing-moover-traffic.mjs";
import { consumeRunnerDeparture } from "../support/run-outgoing-moover.mjs";

const xrpc = (name) => `/xrpc/com.atproto.${name}`;
const note = (message) => console.log(`outgoing-moover ${message}`);
const setField = (field, value) =>
  field.evaluate((input, text) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);

// The shared drivers take a step reporter; the departure reports stages only.
const noStep = () => {};

// No routing, no request or browser console dumps. Selected responses are used
// in memory for origin, principal and stage checks; credentials never leave it.
// The shared recorder reads every response's rejection facts when it arrives;
// the operation matcher below takes them from there, never from a later read.
function browserTraffic(page, access, source, did) {
  const runtime = {
    issuer: access.entrywayUrl,
    managed: source,
    target: access.sourceUrl,
    plc: access.plcUrl,
    did,
  };
  const recorder = recordTraffic(page, runtime);
  const ordinals = new Map();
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
    // The n-th request of one method and URL here is the n-th the recorder saw.
    const key = `${method} ${origin}${pathname}`;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    const attempt = { origin, pathname, method, ordinal };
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
  const describe = (attempt, records) => {
    const { response } = attempt;
    if (!response) return attempt;
    const status = response.status();
    if (![400, 401, 403].includes(status))
      return { ...attempt, result: { status } };
    const { rejection } = records.filter(
      (record) =>
        record.origin === attempt.origin &&
        record.pathname === attempt.pathname &&
        record.method === attempt.method,
    )[attempt.ordinal].facts;
    return {
      ...attempt,
      result: {
        status,
        nonce: rejection.nonce,
        wwwAuthenticate: rejection.wwwAuthenticate,
        error: rejection.error,
      },
    };
  };
  return {
    runtime,
    snapshot: () => recorder.snapshot(),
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
      const records = await recorder.snapshot();
      // A write the recorder classes as unexpected (a non-XRPC POST to an
      // allowed origin that is not an issuer allowlist write) is no operation
      // the spec may list, so it ends the run.
      assert.equal(
        records.filter(({ kind }) => kind === "write-unexpected").length,
        0,
      );
      const observed = operationRequests.map((attempt) =>
        describe(attempt, records),
      );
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
      const records = await recorder.snapshot();
      const observed = matchingAttempts(origin, pathname, method).map(
        (attempt) => describe(attempt, records),
      );
      const [terminal] = matchDepartureAttempts(observed, [
        { origin, pathname, method, outcome },
      ]);
      return terminal.response;
    },
  };
}

// Signs in through the fork's own UI with the shared driver, then judges the
// sign-in's traffic with the shared legs (PAR, callback, code exchange,
// sessions, zero move). Returns the id of the issuer's sign-in mail.
async function oauthSignIn(page, traffic, access, identity) {
  const { since } = await signInThroughFork(page, {
    access,
    identity,
    step: noStep,
  });
  const records = await traffic.snapshot();
  for (const leg of [
    terminalOauthLeg(records, traffic.runtime),
    sessionsLeg(records, identity),
    zeroMoveLeg(records),
  ])
    assert.ok(leg.ok);
  const { messageId } = await waitForMailpitCode({
    recipient: identity.email,
    since,
    baseUrl: access.mailpitUrl,
  });
  return messageId;
}

// Stages the wizard to the review step with the destination account through
// the shared driver, confirms the review, and returns the move control.
async function fillWizard(page, destination, destIdentity) {
  const { wizard } = forkSurface.ui;
  await stageWizardToReview(page, {
    moveTargetOrigin: destination,
    step: noStep,
    account: {
      email: destIdentity.email,
      handle: destIdentity.handle,
      password: destIdentity.password,
    },
  });
  const review = page.locator(wizard.reviewForm.selector);
  await review.locator(wizard.confirmation.selector).check();
  // The platform renders the Spaces warning at this step and the move submit
  // does nothing until its box is ticked. A missing warning is drift: wait,
  // do not branch.
  await page.locator(wizard.spacesLeftBehind.selector).waitFor();
  await page.locator(wizard.acceptSpacesLeftBehind.selector).check();
  return review.getByRole(wizard.moveSubmit.role, {
    name: `${wizard.moveSubmit.namePrefix}${new URL(destination).hostname}`,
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
    const config = await readSandboxConfig();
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
    const traffic = browserTraffic(page, access, source, did);
    const oauthMail = await oauthSignIn(page, traffic, access, identity);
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
    assert.ok(destIdentity.handle.endsWith(described.availableUserDomains[0]));
    const transfer = await fillWizard(page, destination, destIdentity);
    assert.equal(new URL(page.url()).origin, forkOrigin);
    assert.equal(await repoStatus(destination, did), "not-found");
    assert.ok(zeroMoveLeg(await traffic.snapshot()).ok);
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
    // Nothing may have been sent while the browser shut down either.
    await traffic.onlyOperations(cutoverOperations);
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

import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readSandboxConfig } from "./sandbox-hosts.mjs";
import {
  managedSourceForDid,
  outwardSandbox,
} from "./helpers/outward-sandbox.mjs";
import {
  plcReader,
  sourceHead,
  strictGet,
} from "./helpers/outgoing-moover.mjs";
import { repoStatus } from "./helpers/outgoing-source.mjs";
import { clientMetadata, forkOrigin } from "./outgoing-moover-gate.mjs";
import { runStage } from "./outgoing-moover-drivers.mjs";
import { consumeRunnerPreflight } from "./outgoing-moover-preflight.mjs";
import { recordTraffic } from "./outgoing-moover-traffic.mjs";

// The setup both no-move preflight specs (main and no-fallback control) run
// before they observe anything: strict local services, a public fixture
// signup, the public identity baseline, and the observed fork page. The specs
// keep their own observation stages and judgement; only this common ground
// lives here, so the two runs cannot drift apart. Every await still sits
// behind a static step token.

// Runs the three setup stages, hands the established runtime to `observe`
// together with `openObservedPage`, and always closes the observed browser.
// The receipt lines are printed whatever happened, then the first failure is
// rethrown.
export async function runPreflightSuite(ledger, observe) {
  let failure = null;
  let browser;
  try {
    const world = await establishRuntime(ledger);
    await observe(world, async (step) => {
      step("await-browser-launch");
      browser = await chromium.launch();
      step("await-page-open");
      const page = await browser.newPage({ ignoreHTTPSErrors: false });
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(25_000);
      return { page, traffic: recordTraffic(page, world.runtime) };
    });
  } catch (error) {
    failure = error;
  } finally {
    await browser?.close().catch(() => {});
  }
  for (const line of ledger.receiptLines()) console.log(line);
  if (failure) throw failure;
}

// Re-reads the managed and move-target repository status and the canonical
// head outside the browser, for the baseline and for the unchanged check.
export async function readPublicState(world, step) {
  const { config, identity, managedOrigin, moveTargetOrigin, read } = world;
  step("await-managed-repo-status");
  const managedStatus = await repoStatus(managedOrigin, identity.did);
  step("await-move-target-repo-status");
  const targetStatus = await repoStatus(moveTargetOrigin, identity.did);
  step("await-canonical-head-read");
  const head = await sourceHead(read, {
    did: identity.did,
    handle: identity.handle,
    source: managedOrigin,
    config,
  });
  return { managedStatus, targetStatus, head };
}

async function establishRuntime(ledger) {
  const world = {};
  await runStage(ledger, "strict-local-services", async (step) => {
    step("await-runner-envelope");
    const plan = consumeRunnerPreflight();
    world.access = plan.access;
    const { access } = world;
    assert.equal(process.env.MAILPIT_URL, access.mailpitUrl);
    step("await-sandbox-config");
    world.config = await readSandboxConfig();
    world.roles = outwardSandbox(access, world.config, {
      project: access.project,
      mailpitUrl: process.env.MAILPIT_URL,
    });
    world.moveTargetOrigin = access.sourceUrl;
    assert.equal(
      world.roles.independentDestination.origin,
      world.moveTargetOrigin,
    );
    step("await-fork-metadata");
    const metadata = await strictGet(forkOrigin, "/oauth-client-metadata.json");
    assert.equal(metadata.client_id, clientMetadata);
    assert.deepEqual(metadata.redirect_uris, [`${forkOrigin}/oauth/callback`]);
    assert.equal(metadata.token_endpoint_auth_method, "none");
    assert.equal(metadata.dpop_bound_access_tokens, true);
    step("await-issuer-metadata");
    const issuerMetadata = await strictGet(
      access.entrywayUrl,
      "/.well-known/oauth-authorization-server",
    );
    assert.equal(issuerMetadata.issuer, access.entrywayUrl);
    for (const [property, path] of [
      ["authorization_endpoint", "/oauth/authorize"],
      ["pushed_authorization_request_endpoint", "/oauth/par"],
      ["token_endpoint", "/oauth/token"],
    ])
      assert.equal(issuerMetadata[property], `${access.entrywayUrl}${path}`);
    step("await-mail-service-info");
    await strictGet(access.mailpitUrl, "/api/v1/info");
  });

  await runStage(ledger, "fixture-signup", async (step) => {
    // Public signup only: the preflight never uses a legacy password. The
    // registry places the account on either managed host.
    step("await-signup-browser-launch");
    const signupBrowser = await chromium.launch();
    try {
      step("await-signup-page-open");
      const signupPage = await signupBrowser.newPage();
      // Loaded lazily: this helper reads the sandbox config at import time,
      // which only exists inside the runtime.
      step("await-signup-helper-import");
      const { createAccount } = await import("./helpers/browser-oauth.mjs");
      step("await-account-created");
      world.identity = await createAccount(signupPage, "outward-source");
    } finally {
      step("await-signup-browser-close");
      await signupBrowser.close().catch(() => {});
    }
    world.read = plcReader(world.access.plcUrl, world.identity.did);
  });

  await runStage(ledger, "public-identity-baseline", async (step) => {
    const { access, identity, roles, read } = world;
    step("await-handle-resolved");
    const resolved = await strictGet(
      access.entrywayUrl,
      `/xrpc/com.atproto.identity.resolveHandle?handle=${identity.handle}`,
    );
    assert.equal(resolved.did, identity.did);
    step("await-did-document-read");
    const document = await read();
    // The managed origin is where the DID document points, not a constant.
    world.managedOrigin = managedSourceForDid(
      roles.managed,
      document,
      identity.did,
    ).origin;
    step("await-managed-resource-metadata");
    const resource = await strictGet(
      world.managedOrigin,
      "/.well-known/oauth-protected-resource",
    );
    assert.deepEqual(resource.authorization_servers, [access.entrywayUrl]);
    const { managedStatus, targetStatus, head } = await readPublicState(
      world,
      step,
    );
    world.baseline = { managedStatus, targetStatus, head };
    world.runtime = {
      issuer: access.entrywayUrl,
      managed: world.managedOrigin,
      target: world.moveTargetOrigin,
      plc: access.plcUrl,
      did: identity.did,
      handle: identity.handle,
    };
  });
  return world;
}

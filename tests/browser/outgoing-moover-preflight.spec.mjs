import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  managedSourceForDid,
  outwardSandbox,
} from "../support/helpers/outward-sandbox.mjs";
import {
  plcReader,
  sourceHead,
  strictGet,
} from "../support/helpers/outgoing-moover.mjs";
import { repoStatus } from "../support/helpers/outgoing-source.mjs";
import {
  clientMetadata,
  forkOrigin,
} from "../support/outgoing-moover-gate.mjs";
import {
  resumeThroughFork,
  runStage,
  signInThroughFork,
  stageWizardToReview,
} from "../support/outgoing-moover-drivers.mjs";
import {
  headUnchangedLeg,
  refreshLeg,
  resourceNonceLeg,
  sessionsLeg,
  spacesLeg,
  terminalOauthLeg,
  zeroMoveLeg,
} from "../support/outgoing-moover-legs.mjs";
import {
  consumeRunnerPreflight,
  createPreflightLedger,
  preflightRefreshIdleMs,
} from "../support/outgoing-moover-preflight.mjs";
import { recordTraffic } from "../support/outgoing-moover-traffic.mjs";

// No-move TECH-690 A0' preflight, main run. It drives the pinned fork UI as a
// user would, from a hosted sign-in to the review step of the wizard, then
// reloads it twice, the second time after the access token has expired. It
// observes only: the traffic recorder reads every request of the fork page on
// arrival, the legs judge those records, and the canonical head is re-read
// outside the browser. No routing, no injection, no mocks, and the wizard's
// move control is never pressed. Every await sits behind a static step token,
// so a reported failed-step names the await that did not finish.

// The wizard holds a destination URL once the typed server field is filled;
// the staging driver announces that moment with this step token, and the
// recorder takes a mark at the same moment so the destination probe is only
// admitted after it.
const destinationChosenStep = "await-new-pds-server-resolved";

// Records the counts of every leg, then fails on the first leg that did not
// hold, reporting the leg's own step token under the running stage.
function judge(ledger, step, legs) {
  for (const leg of legs)
    for (const [name, n] of Object.entries(leg.counts)) ledger.count(name, n);
  const failed = legs.find(({ ok }) => !ok);
  if (failed) {
    step(failed.step);
    assert.fail("a traffic leg did not hold");
  }
}

const codeGrantRequests = (records) =>
  records.filter(
    ({ kind, pathname, grantType }) =>
      kind === "issuer-write" &&
      pathname === "/oauth/token" &&
      grantType === "authorization_code",
  ).length;

test("pinned fork preflight maps hosted sign-in, staging, resume and natural refresh without moving", async () => {
  const ledger = createPreflightLedger();
  let failure = null;
  let browser;
  let access;
  let config;
  let roles;
  let identity;
  let read;
  let managedOrigin;
  let moveTargetOrigin;
  let baseline;
  let runtime;
  let page;
  let traffic;
  try {
    await runStage(ledger, "strict-local-services", async (step) => {
      step("await-runner-envelope");
      const plan = consumeRunnerPreflight();
      access = plan.access;
      assert.equal(process.env.MAILPIT_URL, access.mailpitUrl);
      step("await-sandbox-config");
      config = await readSandboxConfig();
      roles = outwardSandbox(access, config, {
        project: access.project,
        mailpitUrl: process.env.MAILPIT_URL,
      });
      moveTargetOrigin = access.sourceUrl;
      assert.equal(roles.independentDestination.origin, moveTargetOrigin);
      step("await-fork-metadata");
      const metadata = await strictGet(
        forkOrigin,
        "/oauth-client-metadata.json",
      );
      assert.equal(metadata.client_id, clientMetadata);
      assert.deepEqual(metadata.redirect_uris, [
        `${forkOrigin}/oauth/callback`,
      ]);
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
        const { createAccount } =
          await import("../support/helpers/browser-oauth.mjs");
        step("await-account-created");
        identity = await createAccount(signupPage, "outward-source");
      } finally {
        step("await-signup-browser-close");
        await signupBrowser.close().catch(() => {});
      }
      read = plcReader(access.plcUrl, identity.did);
    });

    await runStage(ledger, "public-identity-baseline", async (step) => {
      step("await-handle-resolved");
      const resolved = await strictGet(
        access.entrywayUrl,
        `/xrpc/com.atproto.identity.resolveHandle?handle=${identity.handle}`,
      );
      assert.equal(resolved.did, identity.did);
      step("await-did-document-read");
      const document = await read();
      // The managed origin is where the DID document points, not a constant.
      managedOrigin = managedSourceForDid(
        roles.managed,
        document,
        identity.did,
      ).origin;
      step("await-managed-resource-metadata");
      const resource = await strictGet(
        managedOrigin,
        "/.well-known/oauth-protected-resource",
      );
      assert.deepEqual(resource.authorization_servers, [access.entrywayUrl]);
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
      baseline = { managedStatus, targetStatus, head };
      runtime = {
        issuer: access.entrywayUrl,
        managed: managedOrigin,
        target: moveTargetOrigin,
        plc: access.plcUrl,
        did: identity.did,
      };
    });

    await runStage(ledger, "fork-oauth-signin", async (step) => {
      step("await-browser-launch");
      browser = await chromium.launch();
      step("await-page-open");
      page = await browser.newPage({ ignoreHTTPSErrors: false });
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(25_000);
      traffic = recordTraffic(page, runtime);
      step("await-sign-in-through-fork");
      await signInThroughFork(page, { access, identity, step });
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        terminalOauthLeg(records, runtime),
        sessionsLeg(records, identity),
      ]);
    });

    await runStage(ledger, "wizard-presign-staging", async (step) => {
      const stagingStep = (name) => {
        step(name);
        if (name === destinationChosenStep) traffic.markDestinationChosen();
      };
      step("await-wizard-staged-to-review");
      await stageWizardToReview(page, {
        moveTargetOrigin,
        step: stagingStep,
      });
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [zeroMoveLeg(records)]);
    });

    await runStage(ledger, "canonical-head-unchanged", async (step) => {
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
      judge(ledger, step, [
        headUnchangedLeg(baseline, { managedStatus, targetStatus, head }),
      ]);
    });

    let codeGrantsBeforeResume;
    await runStage(ledger, "fork-resume", async (step) => {
      step("await-traffic-snapshot-before-resume");
      codeGrantsBeforeResume = codeGrantRequests(await traffic.snapshot());
      step("await-resume-through-fork");
      await resumeThroughFork(page, { identity, step });
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      step("await-no-new-code-grant");
      assert.equal(codeGrantRequests(records), codeGrantsBeforeResume);
      judge(ledger, step, [sessionsLeg(records, identity)]);
    });

    await runStage(ledger, "natural-token-refresh", async (step) => {
      step("await-token-idle");
      await page.waitForTimeout(preflightRefreshIdleMs);
      step("await-resume-after-idle");
      await resumeThroughFork(page, { identity, step });
      // The observation window closes here, with the browser still open, so
      // every request of the whole run is judged once, whole.
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        refreshLeg(records, runtime),
        terminalOauthLeg(records, runtime),
        sessionsLeg(records, identity),
        resourceNonceLeg(records),
        spacesLeg(records, traffic.destinationMarks()),
        zeroMoveLeg(records),
      ]);
    });
  } catch (error) {
    failure = error;
  } finally {
    await browser?.close().catch(() => {});
  }
  for (const line of ledger.receiptLines()) console.log(line);
  if (failure) throw failure;
});

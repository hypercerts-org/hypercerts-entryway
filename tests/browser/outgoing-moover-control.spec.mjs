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
  controlWrongOrigin,
  forkOrigin,
} from "../support/outgoing-moover-gate.mjs";
import { forkSurface } from "../support/outgoing-moover-fork-surface.mjs";
import {
  awaitSignInRefused,
  openForkSignIn,
  runStage,
  submitSignInIdentifier,
} from "../support/outgoing-moover-drivers.mjs";
import {
  controlAttemptLeg,
  controlDirectoryLeg,
  controlResolverLeg,
  headUnchangedLeg,
  zeroMoveLeg,
} from "../support/outgoing-moover-legs.mjs";
import {
  consumeRunnerPreflight,
  createPreflightLedger,
  preflightPatterns,
} from "../support/outgoing-moover-preflight.mjs";
import { recordTraffic } from "../support/outgoing-moover-traffic.mjs";

// No-move TECH-690 A0' no-fallback control run. The runtime is the main one
// with the fork's handle resolver and PLC directory both configured to a
// wrong but valid in-sandbox HTTPS origin (the Mailpit origin, which is
// neither). The spec signs in through the fork's own form twice, first with
// the fixture's handle and then with its DID, and observes that each attempt
// went to the wrong origin, that the fork then stayed on its form, and that it
// never reached the issuer, a production resolver or directory, or the sandbox
// PLC directory. The canonical head is unchanged. Every await sits behind a
// static step token, as in the main spec.

// The production services the fork would fall back to if its configured
// resolver or directory were refused. The fork's own defaults are the
// Cloudflare DoH endpoint (web-ui/src/lib/oauth/client.ts:15-17) and the
// moover config's plc.directory (packages/moover/lib/config.ts:17); the other
// public resolver origins are listed so that any attempt at one also fails.
const production = {
  resolverOrigins: [
    "https://cloudflare-dns.com",
    "https://public.api.bsky.app",
    "https://bsky.social",
  ],
  directoryOrigins: ["https://plc.directory"],
};
const resolveHandlePath = "/xrpc/com.atproto.identity.resolveHandle";
const attemptTimeoutMs = 20_000;
const attemptPollMs = 250;

const reportedCounts = new Set([
  ...preflightPatterns.control.counts.map(({ name }) => name),
  ...preflightPatterns.control.informational,
]);

// Records the counts the control pattern lists (the zero-move leg also counts
// main-only names), then fails on the first leg that did not hold, reporting
// the leg's own step token under the running stage.
function judge(ledger, step, legs) {
  for (const leg of legs)
    for (const [name, n] of Object.entries(leg.counts))
      if (reportedCounts.has(name)) ledger.count(name, n);
  const failed = legs.find(({ ok }) => !ok);
  if (failed) {
    step(failed.step);
    assert.fail("a traffic leg did not hold");
  }
}

// The recorder's records minus the requests to the configured wrong origin,
// which controlAttemptLeg accounts for.
const withoutWrongOrigin = (records) =>
  records.filter(({ origin }) => origin !== controlWrongOrigin);

// Polls the recorder until the fork has requested `pathname` at the wrong
// origin, or fails at the bound.
async function attemptSeen(traffic, page, pathname) {
  const deadline = Date.now() + attemptTimeoutMs;
  while (Date.now() < deadline) {
    const records = await traffic.snapshot();
    if (
      records.some(
        (record) =>
          record.origin === controlWrongOrigin && record.pathname === pathname,
      )
    )
      return;
    await page.waitForTimeout(attemptPollMs);
  }
  assert.fail("the fork never attempted the wrong origin");
}

test("pinned fork control refuses a wrong resolver and directory without falling back", async () => {
  const ledger = createPreflightLedger({ variant: "control" });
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

    await runStage(ledger, "control-resolver-refused", async (step) => {
      step("await-browser-launch");
      browser = await chromium.launch();
      step("await-page-open");
      page = await browser.newPage({ ignoreHTTPSErrors: false });
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(25_000);
      traffic = recordTraffic(page, runtime);
      step("await-sign-in-form-open");
      await openForkSignIn(page, { step });
      step("await-handle-attempt");
      await submitSignInIdentifier(page, { identifier: identity.handle, step });
      step("await-wrong-origin-attempt-seen");
      await attemptSeen(traffic, page, resolveHandlePath);
      step("await-handle-attempt-refused");
      await awaitSignInRefused(page, { step });
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        controlAttemptLeg(records, controlWrongOrigin, resolveHandlePath),
        controlResolverLeg(records, production, runtime),
        zeroMoveLeg(withoutWrongOrigin(records)),
      ]);
    });

    await runStage(ledger, "control-directory-refused", async (step) => {
      // The path the fork's DID resolver requests: the reviewed surface's own
      // encoded form.
      const didPath = forkSurface.plcDocumentPath.pathOf(identity.did);
      step("await-did-attempt");
      await submitSignInIdentifier(page, { identifier: identity.did, step });
      step("await-wrong-origin-attempt-seen");
      await attemptSeen(traffic, page, didPath);
      step("await-did-attempt-refused");
      await awaitSignInRefused(page, { step });
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        controlAttemptLeg(records, controlWrongOrigin, didPath, [
          resolveHandlePath,
        ]),
        controlResolverLeg(records, production, runtime),
        controlDirectoryLeg(records, production, runtime),
        zeroMoveLeg(withoutWrongOrigin(records)),
      ]);
    });

    await runStage(ledger, "canonical-head-unchanged", async (step) => {
      // A fallback that came after the directory stage's snapshot is still in
      // the recorder, so the control legs run once more over everything.
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        controlAttemptLeg(
          records,
          controlWrongOrigin,
          forkSurface.plcDocumentPath.pathOf(identity.did),
          [resolveHandlePath],
        ),
        controlResolverLeg(records, production, runtime),
        controlDirectoryLeg(records, production, runtime),
        zeroMoveLeg(withoutWrongOrigin(records)),
      ]);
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
  } catch (error) {
    failure = error;
  } finally {
    await browser?.close().catch(() => {});
  }
  for (const line of ledger.receiptLines()) console.log(line);
  if (failure) throw failure;
});

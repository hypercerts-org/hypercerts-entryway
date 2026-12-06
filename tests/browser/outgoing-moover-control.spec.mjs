import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { controlWrongOrigin } from "../support/outgoing-moover-gate.mjs";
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
  createPreflightLedger,
  preflightPatterns,
} from "../support/outgoing-moover-preflight.mjs";
import {
  readPublicState,
  runPreflightSuite,
} from "../support/outgoing-moover-preflight-setup.mjs";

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
// The handle attempt must have asked the wrong resolver for the fixture handle.
const boundToFixtureHandle = { fixtureHandlePathname: resolveHandlePath };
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
  await runPreflightSuite(ledger, async (world, openObservedPage) => {
    const { identity, runtime, baseline } = world;
    let page;
    let traffic;
    await runStage(ledger, "control-resolver-refused", async (step) => {
      ({ page, traffic } = await openObservedPage(step));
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
        controlAttemptLeg(
          records,
          controlWrongOrigin,
          resolveHandlePath,
          [],
          boundToFixtureHandle,
        ),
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
        controlAttemptLeg(
          records,
          controlWrongOrigin,
          didPath,
          [resolveHandlePath],
          boundToFixtureHandle,
        ),
        controlResolverLeg(records, production, runtime),
        controlDirectoryLeg(records, production, runtime),
        zeroMoveLeg(withoutWrongOrigin(records)),
      ]);
    });

    await runStage(ledger, "canonical-head-unchanged", async (step) => {
      // The public-state reads come first: the browser is still open while
      // they run, and a fallback the fork sends during them must be in the
      // one snapshot that every control leg judges.
      const { managedStatus, targetStatus, head } = await readPublicState(
        world,
        step,
      );
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        controlAttemptLeg(
          records,
          controlWrongOrigin,
          forkSurface.plcDocumentPath.pathOf(identity.did),
          [resolveHandlePath],
          boundToFixtureHandle,
        ),
        controlResolverLeg(records, production, runtime),
        controlDirectoryLeg(records, production, runtime),
        zeroMoveLeg(withoutWrongOrigin(records)),
        headUnchangedLeg(baseline, { managedStatus, targetStatus, head }),
      ]);
    });
  });
});

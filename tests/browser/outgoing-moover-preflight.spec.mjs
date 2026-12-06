import { test } from "@playwright/test";
import assert from "node:assert/strict";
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
  createPreflightLedger,
  preflightRefreshIdleMs,
} from "../support/outgoing-moover-preflight.mjs";
import {
  readPublicState,
  runPreflightSuite,
} from "../support/outgoing-moover-preflight-setup.mjs";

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
  await runPreflightSuite(ledger, async (world, openObservedPage) => {
    const { access, identity, runtime, moveTargetOrigin, baseline } = world;
    let page;
    let traffic;
    await runStage(ledger, "fork-oauth-signin", async (step) => {
      ({ page, traffic } = await openObservedPage(step));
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
      // The run's closing stage judges the Spaces kinds with `spacesLeg` on
      // one snapshot, so the zero-move judge leaves them to it here too.
      judge(ledger, step, [zeroMoveLeg(records, { spacesJudgedByRun: true })]);
    });

    await runStage(ledger, "canonical-head-unchanged", async (step) => {
      const { managedStatus, targetStatus, head } = await readPublicState(
        world,
        step,
      );
      judge(ledger, step, [
        headUnchangedLeg(baseline, { managedStatus, targetStatus, head }),
      ]);
    });

    let codeGrantsBeforeResume;
    let resumeAfterIdle;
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
      // The reload below is the one the natural refresh must follow.
      resumeAfterIdle = traffic.position();
      step("await-resume-after-idle");
      await resumeThroughFork(page, { identity, step });
      // The observation window closes here, with the browser still open, so
      // every request of the whole run is judged once, whole.
      step("await-traffic-snapshot");
      const records = await traffic.snapshot();
      judge(ledger, step, [
        refreshLeg(records, runtime, resumeAfterIdle),
        terminalOauthLeg(records, runtime),
        sessionsLeg(records, identity),
        resourceNonceLeg(records),
        spacesLeg(records, traffic.destinationMarks()),
        zeroMoveLeg(records, { spacesJudgedByRun: true }),
      ]);
    });
  });
});

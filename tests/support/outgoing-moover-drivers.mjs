import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { clientMetadata, forkOrigin } from "./outgoing-moover-gate.mjs";
import { forkSurface } from "./outgoing-moover-fork-surface.mjs";
import { waitForMailpitCode } from "./helpers/mailpit.mjs";
import { markStageFailure } from "./outgoing-moover-preflight.mjs";

// Shared UI drivers for the pinned fork: sign-in through the hosted issuer,
// the Spaces notice, the wizard up to the review step, and reload-and-resume.
// The A0' preflight spec and the departure spec both drive the pinned UI
// through these functions.
//
// Rules the native test pins:
//  - Every selector, role, accessible name and text comes from
//    `forkSurface.ui`; this file spells none. A control the surface lists
//    as never to be pressed is never reached from here, and the move submit is
//    only waited for, never clicked.
//  - Every `await` in a driver follows a static `step("<token>")` call, so a
//    reported failed-step always means "this await did not complete".
//  - No driver asserts anything about traffic. The recorder and the legs do.
//
// A driver takes the `step` function that `runStage` hands to a stage body.

const { ui } = forkSurface;

// Locator for a surface entry. An entry carries either a CSS `selector`, or
// a `role` with an exact `name`, a `namePattern` or a `namePrefix`, or a
// `text`. `scope` is a page or a locator.
function locate(scope, entry) {
  if (entry.selector) return scope.locator(entry.selector);
  if (entry.role) {
    const name = entry.namePattern ? new RegExp(entry.namePattern) : entry.name;
    return scope.getByRole(entry.role, { name, exact: !entry.namePattern });
  }
  return scope.getByText(entry.text, { exact: true });
}

const setField = (field, value) =>
  field.evaluate((input, text) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);

const forkWizardUrl = () => new URL("/moover", forkOrigin).href;

const accountChip = (page, handle) =>
  page
    .locator(ui.wizard.accountChip.selector)
    .getByText(`@${handle}`, { exact: true });

const spacesNotice = (page) => page.locator(ui.wizard.spacesNotice.selector);

// Runs one preflight stage. The body receives the imperative `step` function
// bound to the stage. A body that returns marks the stage passed; a body that
// throws marks it failed and rethrows only the stage name, never the failing
// assertion's message or payload (the step token is already in the ledger).
export async function runStage(ledger, stage, body) {
  const step = (name) => ledger.step(stage, name);
  let result;
  try {
    result = await body(step);
    ledger.mark(stage, "passed");
  } catch {
    markStageFailure(ledger, stage);
    throw new Error(
      `outgoing-preflight stage=${stage} status=failed no-replay`,
    );
  }
  return result;
}

async function continueWithoutSpaces(page, step) {
  step("await-continue-without-spaces-clicked");
  await page.locator(ui.wizard.continueWithoutSpaces.selector).click();
}

// Signs in through the fork's own sign-in form with the fixture's handle,
// completes the issuer's emailed sign-in code and consent, and advances to
// the server step. The fork advances there by itself when the managed PDS
// answers the Spaces read. Otherwise the callback lands on step 1 with the
// Spaces notice, which is acknowledged with "Continue without Spaces" and
// never with the sign-in-again control; the Spaces rules then fail the run.
// Returns the time the code was requested.
export async function signInThroughFork(page, { access, identity, step }) {
  const issuer = access.entrywayUrl;
  step("await-fork-page-load");
  const landing = await page.goto(forkWizardUrl());
  assert.equal(landing.status(), 200);
  const submit = page.locator(ui.signIn.submit.selector);
  step("await-sign-in-form-visible");
  await submit.waitFor({ state: "visible" });
  step("await-handle-filled");
  await page.locator(ui.signIn.handleField.selector).fill(identity.handle);
  const since = Date.now();
  step("await-sign-in-submitted");
  await submit.click();
  step("await-issuer-reached");
  await page.waitForURL((url) => url.origin === issuer, { timeout: 45_000 });
  const emailForm = page.locator(ui.issuer.emailForm.selector);
  const codeForm = page.locator(ui.issuer.codeForm.selector);
  step("await-email-or-code-form-visible");
  await emailForm.or(codeForm).filter({ visible: true }).waitFor();
  step("await-email-form-checked");
  if (await emailForm.isVisible()) {
    assert.equal(new URL(page.url()).origin, issuer);
    step("await-email-address-filled");
    await setField(
      emailForm.getByLabel(ui.issuer.emailLabel.text),
      identity.email,
    );
    step("await-send-code-clicked");
    await locate(emailForm, ui.issuer.sendCode).click();
  }
  step("await-code-form-visible");
  await codeForm.waitFor();
  assert.equal(new URL(page.url()).origin, issuer);
  step("await-mailpit-code");
  const message = await waitForMailpitCode({
    recipient: identity.email,
    since,
    baseUrl: access.mailpitUrl,
  });
  // The code is set through evaluate, not fill, so it never appears in a
  // report step title.
  step("await-code-entered");
  await page.getByLabel(ui.issuer.signInCode.text).evaluate((input, value) => {
    input.value = value;
  }, message.code);
  step("await-verify-code-clicked");
  await locate(codeForm, ui.issuer.verifyCode).click();
  const consent = page.locator(ui.issuer.consentForm.selector);
  step("await-consent-form-visible");
  await consent.waitFor();
  assert.equal(new URL(page.url()).origin, issuer);
  step("await-consent-did-read");
  assert.equal(
    await consent.locator(ui.issuer.consentDid.selector).inputValue(),
    identity.did,
  );
  step("await-consent-client-address-visible");
  await consent
    .locator(ui.issuer.clientAddress.selector)
    .filter({ hasText: clientMetadata })
    .first()
    .waitFor();
  step("await-identity-access-acknowledged");
  await consent.locator(ui.issuer.acknowledge.selector).check();
  step("await-allow-access-clicked");
  await locate(consent, ui.issuer.allowAccess).click();
  step("await-callback-returned-to-fork");
  await page.waitForURL(
    (url) => url.origin === forkOrigin && url.pathname === "/moover",
  );
  const serverHeading = locate(page, ui.wizard.serverHeading);
  step("await-fork-heading-or-spaces-notice");
  await serverHeading.or(spacesNotice(page)).waitFor();
  step("await-spaces-notice-checked");
  if ((await spacesNotice(page).count()) > 0) {
    // The pin stays on step 1 and shows its notice instead of jumping to the
    // server step; advance without Spaces.
    await continueWithoutSpaces(page, step);
    step("await-step-one-next-enabled-after-notice");
    await page.locator(ui.wizard.step1Next.selector).waitFor();
    step("await-step-one-next-clicked-after-notice");
    await page.locator(ui.wizard.step1Next.selector).click();
  }
  step("await-fork-heading-after-callback");
  await serverHeading.waitFor();
  step("await-fork-account-chip-visible");
  await accountChip(page, identity.handle).waitFor();
  return { since };
}

// Reloads the fork document and checks that it restores the session on step 1
// instead of asking for a sign-in, then advances to the server step through
// the same Spaces acknowledgement. Whether a new authorization-code grant
// followed is for the traffic legs to judge.
export async function resumeThroughFork(page, { identity, step }) {
  step("await-reload");
  await page.reload();
  step("await-current-account-heading-visible");
  await locate(page, ui.wizard.currentAccountHeading).waitFor();
  step("await-account-chip-visible");
  await accountChip(page, identity.handle).waitFor();
  // Enabled Next means the Spaces probe has answered, so the notice is
  // settled.
  step("await-step-one-next-enabled");
  await page.locator(ui.wizard.step1Next.selector).waitFor();
  step("await-sign-in-handle-absent");
  assert.equal(await page.locator(ui.signIn.handleField.selector).count(), 0);
  step("await-spaces-notice-checked");
  if ((await spacesNotice(page).count()) > 0)
    await continueWithoutSpaces(page, step);
  step("await-step-one-next-clicked");
  await page.locator(ui.wizard.step1Next.selector).click();
  step("await-server-heading-visible");
  await locate(page, ui.wizard.serverHeading).waitFor();
}

// The control run's sign-in attempts. The control runtime configures the
// fork's handle resolver and PLC directory wrong, so a sign-in must come back
// to the form instead of reaching the issuer. Three drivers, because the
// spec waits for the fork's own attempt through the recorder between the
// submit and the return to the form (a driver asserts nothing about traffic).
export async function openForkSignIn(page, { step }) {
  step("await-fork-page-load");
  const landing = await page.goto(forkWizardUrl());
  assert.equal(landing.status(), 200);
  step("await-sign-in-form-visible");
  await page.locator(ui.signIn.submit.selector).waitFor({ state: "visible" });
}

export async function submitSignInIdentifier(page, { identifier, step }) {
  step("await-identifier-filled");
  await page.locator(ui.signIn.handleField.selector).fill(identifier);
  step("await-sign-in-submitted");
  await page.locator(ui.signIn.submit.selector).click();
}

// The form is enabled again (the attempt ended) and the page never left the
// fork: no navigation to the issuer.
export async function awaitSignInRefused(page, { step }) {
  step("await-sign-in-form-restored");
  await page.locator(ui.signIn.submit.selector).waitFor({ state: "visible" });
  assert.equal(new URL(page.url()).origin, forkOrigin);
  assert.equal(new URL(page.url()).pathname, new URL(forkWizardUrl()).pathname);
}

// The account the wizard is staged with when the caller names none: synthetic
// values that the preflight never submits.
function syntheticStagingAccount(moveTargetOrigin) {
  return {
    email: `pre-destination-${randomUUID()}@example.test`,
    handle: `pre-${randomUUID().replaceAll("-", "").slice(0, 14)}${new URL(moveTargetOrigin).hostname}`,
    password: `Outward-staging-${randomUUID()}!`,
  };
}

// A caller-named account is used verbatim, so it must be exactly the three
// non-empty strings the create-account step takes. Whether its handle suits
// the move target is for the caller to check.
function assertStagingAccount(account) {
  const { email, handle, password } = account;
  assert.equal(Object.keys(account).length, 3);
  for (const value of [email, handle, password])
    assert.ok(typeof value === "string" && value.length > 0);
  return account;
}

// Stages the wizard up to the review surface and stops: the move button is
// required to be present and is never clicked. In fork source at the pinned
// revision the only further step is the signing submit, so this boundary
// cannot request a PLC signature, publish an operation or deactivate.
// `account` is optional ({ email, handle, password }); without it the
// create-account step is filled with synthetic values.
export async function stageWizardToReview(
  page,
  { moveTargetOrigin, step, account },
) {
  const staged =
    account === undefined
      ? syntheticStagingAccount(moveTargetOrigin)
      : assertStagingAccount(account);
  const newPds = page.locator(ui.wizard.newPds.selector);
  step("await-new-pds-filled");
  await newPds.fill(moveTargetOrigin);
  // The typed host resolves after a 400 ms debounce; describeServer success
  // sets the override and removes the picker. Until then Next would not wait
  // and the handle blur would send unlisted lookups, so wait for the picker
  // to detach before pressing Next.
  step("await-new-pds-server-resolved");
  await newPds.waitFor({ state: "detached" });
  step("await-step-two-next-clicked");
  await page.locator(ui.wizard.step2Next.selector).click();
  step("await-create-account-heading-visible");
  await locate(page, ui.wizard.createAccountHeading).waitFor();
  step("await-new-email-filled");
  await setField(page.locator(ui.wizard.newEmail.selector), staged.email);
  step("await-new-handle-filled");
  await page.locator(ui.wizard.newHandle.selector).fill(staged.handle);
  step("await-new-password-filled");
  await setField(page.locator(ui.wizard.newPassword.selector), staged.password);
  step("await-confirm-password-filled");
  await setField(
    page.locator(ui.wizard.confirmNewPassword.selector),
    staged.password,
  );
  step("await-step-three-next-clicked");
  await page.locator(ui.wizard.step3Next.selector).click();
  const review = page.locator(ui.wizard.reviewForm.selector);
  step("await-review-heading-visible");
  await locate(review, ui.wizard.reviewHeading).waitFor();
  step("await-review-confirmation-visible");
  await review.locator(ui.wizard.confirmation.selector).waitFor();
  step("await-review-move-button-visible");
  await review
    .getByRole(ui.wizard.moveSubmit.role, {
      name: `${ui.wizard.moveSubmit.namePrefix}${new URL(moveTargetOrigin).hostname}`,
      exact: true,
    })
    .waitFor({ state: "visible" });
}

import { renderCodeForm, renderEmailForm } from "#entryway-ssr/email-login";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { atmosphereToggleScript } from "./atmosphere-handoff.js";
import { newScriptNonce, scriptTag } from "../../ui/page-script.js";
import { emailTypoGuardScript } from "./email-typo-guard.js";
import { DEFAULT_OTP_POLICY } from "../../accounts/otp-policy.js";
import { otpInputScript } from "../../ui/otp-input.js";
// ePDS format: each dot-separated part of the local name and domain keeps only
// its last character (karma.secret@zoepa.com -> ***a.***t@***a.***m), so the
// owner can recognize the address without it being disclosed to someone else at
// this browser.
const maskDottedSegments = (part) =>
  part
    .split(".")
    .map((segment) => (segment.length <= 1 ? "***" : `***${segment.slice(-1)}`))
    .join(".");

export function maskEmail(email) {
  const text = String(email ?? "");
  const at = text.lastIndexOf("@");
  if (at < 1 || at === text.length - 1) return "your account email";
  return `${maskDottedSegments(text.slice(0, at))}@${maskDottedSegments(text.slice(at + 1))}`;
}

/**
 * @param {any} [flowsOrOptions]
 * @param {{ otpPolicy?: () => Promise<import("../../accounts/otp-policy.js").OtpPolicy> }} [options]
 */
export function createLoginForms(flowsOrOptions = {}, options = {}) {
  const flows = flowsOrOptions;
  const otpPolicy = options.otpPolicy ?? flowsOrOptions?.otpPolicy;
  // Only an OAuth flow has a client to hand off to, and only when the client
  // declared a safe hand-off URL (stored on the flow at authorization).
  // The page that shows a form draws the nonce, passes it here and in its page
  // policy, so the form's script can run. Without a nonce no script is added.
  const loginForm = (flow, browser, scriptNonce) =>
    renderEmailForm({
      flow: flow.id,
      csrf: browser.csrf,
      atmosphereHandoff: {
        enabled: Boolean(flow.requestUri && flow.handleLoginUrl),
      },
    }).body +
    (scriptNonce ? scriptTag(scriptNonce, emailTypoGuardScript()) : "");
  // The sign-in page. Every login page carries the email typo guard script
  // under a fresh nonce. A flow with an Atmosphere hand-off URL also gets the
  // mode-toggle script under that same nonce, and its CSP lets the form's
  // redirect reach the client's hand-off origin. `before` is markup shown
  // above the form.
  const loginPage = (
    res,
    title,
    flow,
    browser,
    { before = "", status = 200 } = {},
  ) => {
    const scriptNonce = newScriptNonce();
    const hasHandoff = Boolean(flow.requestUri && flow.handleLoginUrl);
    const body =
      before +
      loginForm(flow, browser, scriptNonce) +
      (hasHandoff ? atmosphereToggleScript(scriptNonce) : "");
    return flows.pageForFlow(res, title, body, flow, status, {
      scriptNonce,
      ...(hasHandoff
        ? { formOrigins: [new URL(flow.handleLoginUrl).origin] }
        : {}),
    });
  };
  const otpForm = async (
    flow,
    browser,
    error = "",
    changeEmail = flow.email,
    scriptNonce = undefined,
  ) => {
    const policy = otpPolicy ? await otpPolicy() : DEFAULT_OTP_POLICY;
    // Remembered email addresses stay masked until the user types them.
    const shown = flow.maskEmail
      ? maskEmail(flow.email ?? changeEmail)
      : (flow.email ?? changeEmail);
    return (
      renderCodeForm({
        flow: flow.id,
        csrf: browser.csrf,
        shownEmail: shown ?? "your account email",
        changeEmail: flow.maskEmail ? "" : (changeEmail ?? ""),
        error,
        oauth: Boolean(flow.requestUri),
        otpLength: policy.length,
        otpCharset: policy.charset,
      }).body + (scriptNonce ? scriptTag(scriptNonce, otpInputScript()) : "")
    );
  };
  const accountSelectionForm = (flow, browser, accounts) =>
    renderAccountChooser({
      accounts,
      action: "/auth/select",
      fields: [
        { name: "flow", value: flow.id },
        { name: "csrf", value: browser.csrf },
      ],
      prompt: "Choose one account linked to your verified email.",
      anotherEmailAction: "/auth/another-account",
    }).body;
  return { loginForm, loginPage, otpForm, accountSelectionForm };
}

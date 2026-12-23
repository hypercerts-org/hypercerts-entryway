import { renderCodeForm, renderEmailForm } from "#entryway-ssr/email-login";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { atmosphereToggleScript } from "./atmosphere-handoff.js";
import { newScriptNonce, scriptTag } from "../../ui/page-script.js";
import { emailTypoGuardScript } from "./email-typo-guard.js";
import { DEFAULT_OTP_POLICY } from "../../accounts/otp-policy.js";
import { otpInputScript } from "../../ui/otp-input.js";
import { codeBoxesScript } from "./code-boxes.js";
// ePDS format: the local part keeps its first characters (none for 1–2
// characters, one for 3–4, two for 5 or more), then `***`, then the domain
// (`al***@example.com`). The owner recognizes the address; someone else at
// this browser learns little of it.
function visibleLocalLength(length) {
  if (length >= 5) return 2;
  if (length >= 3) return 1;
  return 0;
}

export function maskEmail(email) {
  const text = String(email ?? "");
  const at = text.lastIndexOf("@");
  if (at <= 0) return "your account email";
  const local = Array.from(text.slice(0, at));
  const visible = visibleLocalLength(local.length);
  return `${local.slice(0, visible).join("")}***${text.slice(at)}`;
}

/**
 * @param {any} [flowsOrOptions]
 * @param {{ otpPolicy?: () => Promise<import("../../accounts/otp-policy.js").OtpPolicy>, clientName?: (flow: any) => string | undefined }} [options]
 */
export function createLoginForms(flowsOrOptions = {}, options = {}) {
  const flows = flowsOrOptions;
  const otpPolicy = options.otpPolicy ?? flowsOrOptions?.otpPolicy;
  // How an authorization flow names the application it signs in to
  // ("Continue to X"). Composition supplies it; a standalone sign-in has none.
  const clientName = options.clientName;
  // Only an OAuth flow has a client to hand off to, and only when the client
  // declared a safe hand-off URL (stored on the flow at authorization).
  // The page that shows a form draws the nonce, passes it here and in its page
  // policy, so the form's script can run. Without a nonce no script is added.
  const loginForm = (flow, browser, scriptNonce, { email = "" } = {}) =>
    renderEmailForm({
      flow: flow.id,
      csrf: browser.csrf,
      email,
      continueTo: flow.requestUri ? clientName?.(flow) : undefined,
      atmosphereHandoff: {
        enabled: Boolean(flow.requestUri && flow.handleLoginUrl),
      },
    }).body +
    (scriptNonce ? scriptTag(scriptNonce, emailTypoGuardScript()) : "");
  // The sign-in page. Every login page carries the email typo guard script
  // under a fresh nonce. A flow with an Atmosphere hand-off URL also gets the
  // mode-toggle script under that same nonce, and its CSP lets the form's
  // redirect reach the client's hand-off origin. `before` is markup shown
  // above the form; `email` prefills an address this browser typed. The email
  // form is one of the two screens that show the deployment's terms line.
  const loginPage = async (
    res,
    title,
    flow,
    browser,
    { before = "", status = 200, email = "" } = {},
  ) => {
    const scriptNonce = newScriptNonce();
    const hasHandoff = Boolean(flow.requestUri && flow.handleLoginUrl);
    const body =
      before +
      loginForm(flow, browser, scriptNonce, { email }) +
      (hasHandoff ? atmosphereToggleScript(scriptNonce) : "");
    return flows.pageForFlow(res, title, body, flow, status, {
      scriptNonce,
      terms: true,
      ...(hasHandoff
        ? { formOrigins: [new URL(flow.handleLoginUrl).origin] }
        : {}),
    });
  };
  // The code page. The address is always masked, as ePDS does: the page shows
  // a refused code as an error, or the confirmation after a resend.
  const otpForm = async (
    flow,
    browser,
    { error = "", sent = false } = {},
    scriptNonce = undefined,
  ) => {
    const policy = otpPolicy ? await otpPolicy() : DEFAULT_OTP_POLICY;
    return (
      renderCodeForm({
        flow: flow.id,
        csrf: browser.csrf,
        shownEmail: maskEmail(flow.email),
        error,
        sent,
        oauth: Boolean(flow.requestUri),
        otpLength: policy.length,
        otpCharset: policy.charset,
      }).body +
      (scriptNonce
        ? scriptTag(scriptNonce, otpInputScript()) +
          scriptTag(scriptNonce, codeBoxesScript())
        : "")
    );
  };
  // The chooser of accounts linked to the email the browser just verified.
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
      learnMore: [
        "Each account above is linked to the email address you just verified. Choosing one continues with it.",
      ],
    }).body;
  return { loginForm, loginPage, otpForm, accountSelectionForm };
}

import { newScriptNonce } from "./page-script.js";
import {
  DEFAULT_BRAND,
  renderExperiencePage,
  submitFeedbackScript,
} from "./experience.js";

/** A sign-in shell page: one that carries the sign-in styles, not the Hypercerts theme. */
export const isSignInLayout = (policy) =>
  (policy.layout === "oauth" || policy.layout === "standalone") &&
  policy.theme !== "hypercerts";

export const escapeHtml = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

export function page(
  res,
  title,
  body,
  status = 200,
  policy = {},
  brand = DEFAULT_BRAND,
) {
  // Every sign-in shell page carries the submit feedback unless it opts out. A
  // page that ships its own script passes its nonce; otherwise one is drawn
  // here. The nonce is not escaped: it is base64.
  const feedback = isSignInLayout(policy) && policy.submitFeedback !== false;
  const scriptNonce = feedback
    ? (policy.scriptNonce ?? newScriptNonce())
    : undefined;
  const rendered = renderExperiencePage({
    title,
    body: body + (scriptNonce ? submitFeedbackScript(scriptNonce) : ""),
    brand,
    policy: scriptNonce ? { ...policy, scriptNonce } : policy,
  });
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": rendered.contentSecurityPolicy,
  });
  return res.status(status).type("html").send(rendered.html);
}

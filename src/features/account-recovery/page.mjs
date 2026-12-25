import express from "express";
import { page } from "../../ui/html.mjs";
import { renderRecovery, renderSetEmail } from "#entryway-ssr/account-recovery";
import { HttpError } from "../../http/http-error.mjs";
import { otpInputScript } from "../../ui/otp-input.js";
import { newScriptNonce, scriptTag } from "../../ui/page-script.js";
import { PROOF_CODE_POLICY } from "../../accounts/otp-policy.js";
import { normalizeClientIp } from "../../accounts/rate-limit.js";

// Recovery codes are account proofs (`<challengeId>.<code>`), which keep their
// fixed shape regardless of the Admin sign-in code policy.
const recoveryCode = {
  otpLength: PROOF_CODE_POLICY.length,
  otpCharset: PROOF_CODE_POLICY.charset,
};

const codeStepBody = (body, scriptNonce) =>
  body + scriptTag(scriptNonce, otpInputScript());

export function mountRecoveryPage({
  app,
  oauth,
  security,
  console,
  rateLimit,
}) {
  const { guarded, needed } = console;
  app.get(
    "/recover",
    guarded(async (req, res) => {
      needed();
      const browser = await oauth.loadBrowser(req, res);
      page(
        res,
        "Recover your account",
        renderRecovery({ step: "request", csrf: browser.csrf }).body,
        200,
        { layout: "standalone" },
      );
    }),
  );
  app.post(
    "/recover/:action",
    express.urlencoded({ extended: false, limit: "16kb" }),
    guarded(async (req, res) => {
      needed();
      const browser = await oauth.loadBrowser(req, res);
      oauth.checkCsrf(req, browser);
      const value = (name) => String(req.body[name] ?? "").trim();
      // The code steps share one nonce for their form script and page policy.
      const scriptNonce = newScriptNonce();
      if (req.params.action === "request") {
        if (rateLimit)
          await rateLimit(`recover-ip:${normalizeClientIp(req.ip)}`, 30);
        const issued = await security.requestRecoveryForBrowser({
          email: value("email"),
        });
        return page(
          res,
          "Check your recovery email",
          codeStepBody(
            renderRecovery({
              step: "verify",
              csrf: browser.csrf,
              challengeId: issued.challengeId ?? "",
              ...recoveryCode,
            }).body,
            scriptNonce,
          ),
          200,
          { layout: "standalone", scriptNonce },
        );
      }
      if (req.params.action === "verify") {
        if (rateLimit)
          await rateLimit(`recover-verify-ip:${normalizeClientIp(req.ip)}`, 60);
        const issued = await security.completeRecoveryForBrowser({
          token: `${value("challengeId")}.${value("token")}`,
          newEmail: value("newEmail"),
        });
        return page(
          res,
          "Verify your new primary email",
          codeStepBody(
            renderRecovery({
              step: "complete",
              csrf: browser.csrf,
              challengeId: issued.challengeId ?? "",
              ...recoveryCode,
            }).body,
            scriptNonce,
          ),
          200,
          { layout: "standalone", scriptNonce },
        );
      }
      if (req.params.action === "complete") {
        if (rateLimit)
          await rateLimit(`recover-verify-ip:${normalizeClientIp(req.ip)}`, 60);
        await security.completeRecoveryEmail({
          token: `${value("challengeId")}.${value("token")}`,
        });
        return page(
          res,
          "Account recovered",
          renderRecovery({ step: "done", csrf: browser.csrf }).body,
          200,
          { layout: "standalone" },
        );
      }
      throw new HttpError(404, "NotFound", "Unknown recovery operation");
    }),
  );
}

const SET_EMAIL_TITLES = {
  form: "Set your account email",
  code: "Check your email",
  done: "Account email set",
};
// Same answer for a wrong password, an app password and an unknown handle.
const SET_EMAIL_MESSAGES = {
  AuthenticationRequired:
    "The handle or password is wrong. Use your main password, not an app password.",
  InvalidToken: "Invalid or expired code. Try again or start again.",
  ExpiredToken: "This code has expired. Start again to get a new one.",
};

// A refusal the user can act on is shown on the same step; the rest is the
// caller's to rethrow.
const showable = (error) =>
  error.status < 500 || error.code === "MailDeliveryFailed";

export function mountSetEmailPage({
  app,
  oauth,
  security,
  console,
  rateLimit,
}) {
  const { guarded, needed } = console;
  const urlencoded = express.urlencoded({ extended: false, limit: "16kb" });
  const view = (res, csrf, props, status = 200) => {
    const code = props.step === "code";
    const scriptNonce = newScriptNonce();
    const { body } = renderSetEmail({
      csrf,
      ...props,
      ...(code ? recoveryCode : {}),
    });
    return page(
      res,
      SET_EMAIL_TITLES[props.step],
      code ? codeStepBody(body, scriptNonce) : body,
      status,
      { layout: "standalone", ...(code ? { scriptNonce } : {}) },
    );
  };
  const attempt = async (work) => {
    try {
      return { value: await work() };
    } catch (error) {
      if (!showable(error)) throw error;
      return {
        refusal: {
          status: error.status,
          message: SET_EMAIL_MESSAGES[error.error] ?? error.message,
          wrongCode: ["InvalidToken", "ExpiredToken"].includes(error.error),
        },
      };
    }
  };
  const post = (path, handle) =>
    app.post(
      path,
      urlencoded,
      guarded(async (req, res) => {
        needed();
        const browser = await oauth.loadBrowser(req, res);
        oauth.checkCsrf(req, browser);
        const field = (name) => String(req.body[name] ?? "").trim();
        return handle({ req, res, browser, field });
      }),
    );
  app.get(
    "/recover/email",
    guarded(async (req, res) => {
      needed();
      const browser = await oauth.loadBrowser(req, res);
      view(res, browser.csrf, { step: "form" });
    }),
  );
  post("/recover/email/start", async ({ req, res, browser, field }) => {
    const identifier = field("identifier");
    const email = field("email");
    const { value, refusal } = await attempt(async () => {
      await rateLimit(`login-ip:${normalizeClientIp(req.ip)}`, 60);
      return await security.startSetEmail({
        identifier,
        // The password is compared as typed; trimming would change it.
        password: String(req.body.password ?? ""),
        email,
        deviceId: browser.deviceId,
      });
    });
    if (refusal)
      return view(
        res,
        browser.csrf,
        { step: "form", identifier, email, error: refusal.message },
        refusal.status,
      );
    return view(res, browser.csrf, {
      step: "code",
      email,
      challengeId: value.challengeId,
    });
  });
  post("/recover/email/confirm", async ({ req, res, browser, field }) => {
    const challengeId = field("challengeId");
    const email = field("email");
    const { value, refusal } = await attempt(async () => {
      if (rateLimit)
        await rateLimit(`recover-verify-ip:${normalizeClientIp(req.ip)}`, 60);
      return await security.completeSetEmail({
        token: `${challengeId}.${field("token")}`,
        deviceId: browser.deviceId,
      });
    });
    if (refusal)
      return view(
        res,
        browser.csrf,
        {
          step: "code",
          email,
          challengeId,
          error: refusal.message,
          wrongCode: refusal.wrongCode,
        },
        refusal.status,
      );
    return view(res, browser.csrf, {
      step: "done",
      email: value.email,
      changed: value.changed,
    });
  });
}

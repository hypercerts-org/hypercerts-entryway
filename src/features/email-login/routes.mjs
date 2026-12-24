import { InvalidRequestError } from "@atproto/oauth-provider/errors";
import { HttpError } from "../../http/http-error.mjs";
import { accountEmailSchema } from "../../accounts/input-schema.js";
import {
  ChangedFlowIntentError,
  FLOW_LIFETIME,
  StaleDeviceSessionError,
} from "../../http/browser-flow.mjs";
import { isSafeHandleLoginUrl } from "../../oauth/client-metadata.js";
import {
  createRateLimit,
  normalizeClientIp,
  retryAfterSecondsFromUntil,
} from "../../accounts/rate-limit.js";
import { requestFailureEvent } from "../../logging/request-event.js";
import {
  flowLoginHints as loginHints,
  matchesFlowHints,
} from "../../accounts/rules.js";
import { escapeHtml } from "../../ui/html.mjs";
import { parHeartbeatScript } from "./par-heartbeat.js";
import { newScriptNonce } from "../../ui/page-script.js";
const RESEND_COOLDOWN = 5_000;
const EMAIL_CODE_LIMIT = 5;
const AUTOMATIC_CODE_LIMIT = 2;
const OTP_REQUEST_IP_LIMIT = 150;
const OTP_VERIFY_IP_LIMIT = 240;
const LIMIT_WINDOW = 600_000;
const OTP_VERIFY_HOURLY_FAILURE_LIMIT = 15;
const OTP_VERIFY_HOURLY_WINDOW_MS = 3_600_000;
// How long a refusal asks the person to wait, in words. The time left is
// computed when the send is refused, so nobody waits longer than needed.
const minutesLeft = (remaining) => {
  const minutes = Math.max(1, Math.ceil(remaining / 60_000));
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
};
const secondsLeft = (remaining) => Math.max(1, Math.ceil(remaining / 1000));
const REFUSALS = {
  // The per-flow count lasts as long as the flow; starting again after it
  // expires gives a fresh count.
  "flow-limit": (left) =>
    `Too many code requests for this sign-in. Start again in ${minutesLeft(left)}.`,
  cooldown: (left) =>
    `Wait ${secondsLeft(left)} second${secondsLeft(left) === 1 ? "" : "s"} before requesting another code.`,
  "email-limit": (left) =>
    `Too many codes were requested for this email. Try again in ${minutesLeft(left)}.`,
  "auto-limit": (left) =>
    `Too many codes were sent to this account recently. Try again in ${minutesLeft(left)}.`,
};
const UNDELIVERED =
  "The email service could not deliver your code. Wait five seconds and try again.";
// The time until the fixed ten-minute window that holds `now` ends.
const windowLeft = (now) =>
  (Math.floor(now / LIMIT_WINDOW) + 1) * LIMIT_WINDOW - now;
// A resend stays on the budget its flow's code was first sent under.
const codeBudget = (flow, emailValue, options, email, now) => {
  const automaticDid =
    emailValue === undefined ? flow.automaticDid : options.automatic?.did;
  const window = Math.floor(now / LIMIT_WINDOW);
  return automaticDid
    ? {
        automaticDid,
        key: `auto/${automaticDid}/${window}`,
        limit: AUTOMATIC_CODE_LIMIT,
        reason: "auto-limit",
      }
    : {
        key: `${email}/${window}`,
        limit: EMAIL_CODE_LIMIT,
        reason: "email-limit",
      };
};
const MAX_HANDLE_LENGTH = 255;
// A typed Atmosphere handle (or DID) is handed to the client untouched except
// for surrounding whitespace; resolving it is the client's job. Anything that
// cannot be one, such as an empty value or control characters, is refused.
const typedHandle = (value) => {
  if (typeof value !== "string") return null;
  const handle = value.trim();
  return handle && handle.length <= MAX_HANDLE_LENGTH && !/\p{Cc}/u.test(handle)
    ? handle
    : null;
};
const matchesLoginHint = (flow, account) => matchesFlowHints(account, flow);
const linkedAccounts = (resolution) => {
  if (resolution?.kind === "single") return [resolution.account];
  if (resolution?.kind === "selection-required") return resolution.accounts;
  return [];
};

export function mountEmailLogin({
  app,
  db,
  issuer,
  authentication,
  mail,
  flows,
  forms,
  signupForm,
  provisionRandomHandleAccount,
  authenticated,
  getAccountSecurity,
  prepareOtpEmailBranding,
  forgetBrowserAccounts,
  getFreshDeviceAccount,
  consentForm,
}) {
  const {
    save,
    newFlow,
    getFlow,
    refreshFlow,
    readCurrentIntent,
    loadBrowser,
    checkCsrf,
    pageForFlow,
    peekBrowser,
    peekFlow,
    pingPar,
    cleanExit,
    retireFlow,
    guarded,
    form,
  } = flows;
  const { loginPage, otpForm } = forms;
  // The authorization entry, rebuilt from a flow's own request data: a GET
  // resumes the active attempt, so reloading the page never re-posts a retired
  // flow id. The provider request reference stays opaque to the browser.
  const authorizationEntry = (flow) =>
    `/oauth/authorize?client_id=${encodeURIComponent(flow.clientId)}&request_uri=${encodeURIComponent(flow.requestUri)}`;
  // A code page with its input scripts (and heartbeat for OAuth flows): one
  // nonce, drawn here, covers them all. `error` is the last refusal, `sent`
  // the confirmation after a resend; the heading stays the same for each.
  const codePage = async (
    res,
    flow,
    browser,
    status = 200,
    { error = "", sent = false } = {},
  ) => {
    const scriptNonce = newScriptNonce();
    const formHtml = await otpForm(flow, browser, { error, sent }, scriptNonce);
    const body = flow.requestUri
      ? formHtml + parHeartbeatScript(scriptNonce)
      : formHtml;
    return pageForFlow(res, "Enter your code", body, flow, status, {
      scriptNonce,
      ...(flow.requestUri ? { connectSelf: true } : {}),
    });
  };
  // The page for a refused send. A resend, or a typed address equal to the one
  // the flow holds, keeps the code form: that code is still valid and the
  // refusal belongs next to it. Nothing was sent yet without flow.email, so
  // there is no code to resend: the email form returns, prefilled with the
  // address when the browser typed it (never one that was masked). A refused
  // send for a newly typed address shows that form with the typed address,
  // never the code form for the old one. A flow whose code went to a hinted
  // account's address never confirms a guess of it, so the form returns there.
  const refusalPage = async (
    res,
    flow,
    browser,
    message,
    typedEmail,
    retryAfterSeconds,
  ) => {
    if (Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0)
      res.setHeader?.("Retry-After", String(retryAfterSeconds));
    const sameAddress =
      typedEmail !== undefined &&
      typedEmail === flow.email &&
      !flow.automaticDid;
    if ((typedEmail === undefined || sameAddress) && flow.email)
      return codePage(res, flow, browser, 429, { error: message });
    return loginPage(res, "Sign in", flow, browser, {
      before: `<p role="alert">${escapeHtml(message)}</p>`,
      status: 429,
      ...(typedEmail ? { email: typedEmail } : {}),
    });
  };
  // Sends a sign-in code and renders the code page. A send the user did not
  // type the address for spends the account's own small budget, never the
  // email's shared one, so a stranger who knows only a public handle cannot use
  // up the owner's sign-in codes. `options.automatic: { did }` marks such a
  // send (a login_hint's), and a resend of its code stays on that budget. When
  // the budget is spent an automatic send renders nothing and returns
  // "auto-limit" for the caller to handle; a resend renders its own refusal.
  // A failure before the reservation commits leaves the stored flow as it
  // was: a resend then shows that flow's code form, and a typed address the
  // email form, both with 503. A failure after the commit keeps the code
  // page, since the code exists but was not delivered.
  const reserveSignInCode = async (
    flow,
    browser,
    emailValue,
    options,
    resolveBranding,
    onPreparing,
  ) =>
    db.transact(async () => {
      // getFlow authenticated this flow before yielding. Refresh its mutable
      // request counters and intent under the same lock as the shared budget.
      const current = await refreshFlow(flow, browser);
      if (emailValue === undefined && !current.email)
        throw new InvalidRequestError("Request a sign-in code first");
      const input = accountEmailSchema.safeParse(
        emailValue === undefined ? current.email : emailValue,
      );
      if (!input.success)
        throw new InvalidRequestError("Enter a valid email address");
      const email = input.data;
      const now = Date.now();
      const refuse = (reason, left) => ({
        flow: current,
        reason,
        message: REFUSALS[reason](left),
        retryAfterSeconds: Math.max(1, Math.ceil(left / 1000)),
      });
      if (current.otpRequestCount >= 5)
        return refuse(
          "flow-limit",
          FLOW_LIFETIME - (now - new Date(current.createdAt).getTime()),
        );
      if (
        current.lastOtpSentAt &&
        now - current.lastOtpSentAt < RESEND_COOLDOWN
      )
        return refuse(
          "cooldown",
          RESEND_COOLDOWN - (now - current.lastOtpSentAt),
        );
      const budget = codeBudget(current, emailValue, options, email, now);
      const count = (await db.get("otp-limits", budget.key)) ?? 0;
      if (count >= budget.limit) return refuse(budget.reason, windowLeft(now));
      if (current.email && current.email !== email)
        await mail.supersedeOtp({ email: current.email, type: "sign-in" });
      await db.set("otp-limits", budget.key, count + 1);
      current.email = email;
      // The code page of this release always masks the address. The previous
      // release, which shares the flow table during a cutover, masks only
      // when this is set, and would otherwise show the address in full.
      current.maskEmail = true;
      if (budget.automaticDid) current.automaticDid = budget.automaticDid;
      else delete current.automaticDid;
      current.otpRequestCount = (current.otpRequestCount ?? 0) + 1;
      current.lastOtpSentAt = now;
      delete current.authDid;
      delete current.authEmail;
      delete current.authUserId;
      await save(current);
      // Verification and outbox queue belong to this reservation. The returned
      // dispatcher performs SMTP only after the outer transaction commits.
      onPreparing();
      const dispatch = await authentication.queueSignInCode(
        email,
        resolveBranding,
      );
      return { flow: current, dispatch };
    });

  const sendCode = async (res, flow, browser, emailValue, options = {}) => {
    let reserved;
    // True only while the code is being queued: a failure then is a delivery
    // problem, not a refused request.
    let preparingMail = false;
    // Only an address this browser typed may be shown back on a refusal.
    const typedEmail =
      emailValue !== undefined && options.maskEmail !== true
        ? accountEmailSchema.safeParse(emailValue)
        : undefined;
    const prefillEmail = typedEmail?.success ? typedEmail.data : undefined;
    try {
      const candidateEmail = accountEmailSchema.safeParse(
        emailValue === undefined ? flow.email : emailValue,
      );
      const resolveBranding =
        prepareOtpEmailBranding && candidateEmail.success
          ? await prepareOtpEmailBranding({
              clientId: flow.clientId,
              email: candidateEmail.data,
            })
          : undefined;
      reserved = await reserveSignInCode(
        flow,
        browser,
        emailValue,
        options,
        resolveBranding,
        () => {
          preparingMail = true;
        },
      );
      flow = reserved.flow;
      if (reserved.reason === "auto-limit" && options.automatic)
        return "auto-limit";
      if (reserved.reason)
        return refusalPage(
          res,
          flow,
          browser,
          reserved.message,
          prefillEmail,
          reserved.retryAfterSeconds,
        );
      await reserved.dispatch.deliver();
    } catch (error) {
      if (reserved)
        return codePage(res, flow, browser, 503, { error: UNDELIVERED });
      // A failure before the queue is a refused request with its own error.
      if (!preparingMail) throw error;
      // Nothing was committed, so the in-memory flow shows a send that never
      // happened. The stored flow is the one to continue from.
      const stored = await db.get("auth-flows", flow.id);
      if (stored?.email && emailValue === undefined)
        return codePage(res, stored, browser, 503, { error: UNDELIVERED });
      return loginPage(res, "Sign in", stored ?? flow, browser, {
        before:
          '<p role="alert">We could not send your code right now. Check the address and try again.</p>',
        status: 503,
        ...(prefillEmail ? { email: prefillEmail } : {}),
      });
    }
    // A resend (`options.resent`) invalidates every earlier code, which the
    // page then says.
    return codePage(res, flow, browser, 200, {
      sent: options.resent === true,
    });
  };
  app.get(
    "/login",
    guarded(async (req, res) => {
      const browser = await loadBrowser(req, res);
      const requestedDid = req.query?.did;
      if (
        requestedDid !== undefined &&
        (typeof requestedDid !== "string" ||
          requestedDid.length > 255 ||
          !requestedDid.startsWith("did:"))
      )
        throw new InvalidRequestError("Invalid requested account for sign-in");
      const flow = await newFlow(browser, {
        ...(requestedDid ? { accountHint: requestedDid } : {}),
      });
      return loginPage(res, "Sign in", flow, browser);
    }),
  );
  // Logs only an event name, a stable code and the operation ID.
  const logFailure = (res, event, error) => {
    const { code, operationId } = requestFailureEvent(
      500,
      error,
      res.locals?.operationId,
    );
    console.error(JSON.stringify({ event, code, operationId }));
  };
  // Heartbeat for an open code page. It reports whether the sign-in can still
  // finish and renews only the provider request's inactivity window. It never
  // renews or rotates the device session and sets no cookie, and it changes no
  // flow, code budget, mail or sign-in session. The provider's own cleanup of a
  // broken cookie pair or a dead request is the only other write.
  app.get("/auth/ping", async (req, res) => {
    let status = 200;
    let result;
    try {
      const browser = await peekBrowser(req);
      const flow = browser && (await peekFlow(req.query?.flow, browser));
      result = flow
        ? await pingPar(flow, browser)
        : { ok: false, reason: "flow_expired" };
    } catch (error) {
      // A session another request just rotated is expected; anything else is
      // a failure an operator should be able to see.
      if (!(error instanceof StaleDeviceSessionError))
        logFailure(res, "par.ping-failed", error);
      status = 503;
      result = { ok: false, reason: "transient" };
    }
    res
      .set({
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      })
      .status(status)
      .type("json")
      .send(JSON.stringify(result));
  });
  // The way out of a sign-in the user cannot finish, and the chooser's Cancel.
  // Like the other flow forms it needs the browser's CSRF token, but it works
  // for an expired flow and a dead request too, which is when it is offered.
  // A cancellation tells the client it was declined and returns a standalone
  // sign-in to its email form; anything else is reported as an expired session.
  app.post(
    "/auth/abort",
    form,
    guarded(async (req, res) => {
      const browser = await loadBrowser(req, res);
      checkCsrf(req, browser);
      const flow = await peekFlow(req.body?.flow, browser);
      if (flow)
        try {
          await retireFlow(flow);
        } catch (error) {
          // The request may still be usable, so the client is not told the
          // sign-in ended. The user sees a generic failure and can retry.
          logFailure(res, "par.retire-failed", error);
          throw new HttpError(
            500,
            "RequestFailed",
            "The sign-in could not be ended. Try again.",
          );
        }
      const reason = [req.body?.reason, req.query?.reason].includes("cancelled")
        ? "cancelled"
        : "expired";
      return cleanExit(res, flow, reason);
    }),
  );
  const ipRateLimit = createRateLimit(db);
  app.post(
    "/auth/email",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      await ipRateLimit(
        `otp-request-ip:${normalizeClientIp(req.ip)}`,
        OTP_REQUEST_IP_LIMIT,
      );
      await sendCode(res, flow, browser, req.body.email ?? "");
    }),
  );
  // Sends the browser to the client's own hand-off page, which resolves the
  // handle to its PDS and starts a new authorization there. The client gets
  // `handle`, this issuer and the live PAR `state`, so it can tell which sign-in
  // the user left. The target comes from the flow, never from the form.
  app.post(
    "/auth/atmosphere-handoff",
    form,
    guarded(async (req, res) => {
      const { flow } = await getFlow(req, res);
      const target = flow.requestUri
        ? isSafeHandleLoginUrl(flow.handleLoginUrl)
        : null;
      if (!target)
        throw new InvalidRequestError(
          "Atmosphere sign-in is not available for this application",
        );
      const handle = typedHandle(req.body.handle);
      if (!handle)
        throw new InvalidRequestError("Enter your Atmosphere handle");
      const url = new URL(target);
      url.searchParams.set("handle", handle);
      url.searchParams.set("iss", issuer);
      const state = flow.parameters?.state;
      if (typeof state === "string" && state)
        url.searchParams.set("state", state);
      else url.searchParams.delete("state");
      res.set({
        "Cache-Control": "no-store",
        // The client's page must not learn the sign-in URL it was sent from.
        "Referrer-Policy": "no-referrer",
      });
      res.redirect(303, url.href);
    }),
  );
  app.post(
    "/auth/resend",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      await ipRateLimit(
        `otp-request-ip:${normalizeClientIp(req.ip)}`,
        OTP_REQUEST_IP_LIMIT,
      );
      await sendCode(res, flow, browser, undefined, { resent: true });
    }),
  );
  app.post(
    "/auth/verify",
    form,
    guarded(async (req, res) => {
      try {
        const { flow, browser } = await getFlow(req, res);
        if (!flow.email)
          throw new InvalidRequestError("Request a sign-in code first");
        await ipRateLimit(
          `otp-verify-ip:${normalizeClientIp(req.ip)}`,
          OTP_VERIFY_IP_LIMIT,
        );
        const now = Date.now();
        const hourBucket = Math.floor(now / OTP_VERIFY_HOURLY_WINDOW_MS);
        const failureKey = `otp-failed/${flow.email}/${hourBucket}`;
        const verification = await db.transact(async () => {
          const priorFailures = Number(
            (await db.get("otp-limits", failureKey)) ?? 0,
          );
          if (priorFailures >= OTP_VERIFY_HOURLY_FAILURE_LIMIT) {
            const until = (hourBucket + 1) * OTP_VERIFY_HOURLY_WINDOW_MS;
            return {
              locked: true,
              retryAfterSeconds: retryAfterSecondsFromUntil(until, now),
            };
          }
          const verified = await authentication.verifySignInCode({
            email: flow.email,
            otp: String(req.body.otp ?? "").trim(),
          });
          if (!verified.ok) {
            await db.set("otp-limits", failureKey, priorFailures + 1);
            return { locked: false, response: verified };
          }
          return { locked: false, response: verified };
        });
        if (verification.locked) {
          res.setHeader?.(
            "Retry-After",
            String(verification.retryAfterSeconds),
          );
          return codePage(res, flow, browser, 429, {
            error: "Too many failed code attempts. Try again later.",
          });
        }
        const response = verification.response;
        if (!response.ok) {
          return codePage(res, flow, browser, 400, {
            error: "Invalid or expired code. Please try again.",
          });
        }
        const identity = response.principal;
        if (
          !identity?.emailVerified ||
          identity.email.toLowerCase() !== flow.email
        )
          throw new InvalidRequestError("Email verification did not complete");
        let resolution;
        let verifiedFlow;
        let selectionAccounts;
        let hintMismatch = false;
        await db.transact(async () => {
          const current = await readCurrentIntent(flow, browser);
          resolution = await getAccountSecurity()?.assertLoginEmail(identity);
          if (resolution?.kind === "selection-required") {
            selectionAccounts = resolution.accounts.filter((account) =>
              matchesLoginHint(current, account),
            );
            if (
              loginHints(current).length > 0 &&
              selectionAccounts.length === 0
            ) {
              hintMismatch = true;
              return;
            }
            current.authEmail = identity.email.toLowerCase();
            current.authUserId = identity.userId;
            await save(current);
            verifiedFlow = current;
          } else if (
            resolution?.kind === "single" &&
            !matchesLoginHint(current, resolution.account)
          ) {
            hintMismatch = true;
          } else if (
            resolution?.kind === "unbound" &&
            loginHints(current).some(
              (hint) => typeof hint === "string" && hint.startsWith("did:"),
            )
          ) {
            hintMismatch = true;
          }
        });
        // Rotate the provider's browser session after successful identity verification.
        const rotated = await loadBrowser(req, res, true);
        const verifiedEmail = identity.email.toLowerCase();
        if (hintMismatch) return accountNotLinkedPage(res, flow, rotated);
        if (resolution?.kind === "account-requires-repair")
          return accountRequiresRepairPage(res, flow);
        if (
          !resolution ||
          resolution.kind === "unbound" ||
          (resolution.kind === "single" &&
            resolution.account.status === "provisioning")
        ) {
          const verifiedFlow = { ...flow, authEmail: verifiedEmail };
          // `random` handle mode creates the account right here when the
          // signup needs nothing from the user; otherwise the form follows.
          const provisioned = await provisionRandomHandleAccount?.({
            flow: verifiedFlow,
            browser: rotated,
            identity,
          });
          if (provisioned?.row)
            return await authenticated(
              req,
              res,
              verifiedFlow,
              rotated,
              provisioned.row,
              {
                identity,
                newAccount: true,
                commitCookies: () => response.commitCookies(res),
              },
            );
          const { title, body, policy } = await signupForm(
            verifiedFlow,
            rotated,
            { error: provisioned?.error, unassigned: provisioned?.unassigned },
          );
          const current = await db.transact(async () => {
            const current = await readCurrentIntent(flow, rotated);
            current.authEmail = verifiedEmail;
            await save(current);
            return current;
          });
          response.commitCookies(res);
          return pageForFlow(
            res,
            title,
            body,
            current,
            provisioned?.status,
            policy,
          );
        }
        if (resolution.kind === "selection-required") {
          response.commitCookies(res);
          return pageForFlow(
            res,
            "Choose an account",
            forms.accountSelectionForm(
              verifiedFlow,
              rotated,
              selectionAccounts,
            ),
            verifiedFlow,
            200,
            { screen: "authorize", terms: true },
          );
        }
        await authenticated(req, res, flow, rotated, resolution.account, {
          identity,
          commitCookies: () => response.commitCookies(res),
        });
      } catch (error) {
        if (!(error instanceof ChangedFlowIntentError)) throw error;
        return codePage(res, error.flow, error.browser, 400, {
          error: error.message,
        });
      }
    }),
  );
  // The flow keeps authUserId until consent is approved or denied, so the
  // verified browser identity can change its choice before granting access.
  const requireChooserIdentity = async (req, flow) => {
    const session = await authentication.requireSession(req);
    if (
      !flow.authEmail ||
      !flow.authUserId ||
      session?.emailVerified !== true ||
      session.userId !== flow.authUserId ||
      session.email.toLowerCase() !== flow.authEmail
    )
      throw new InvalidRequestError("Verified sign-in session expired");
    return {
      userId: session.userId,
      email: session.email.toLowerCase(),
      emailVerified: true,
    };
  };
  // The shared refusal for a verified email that matches no offered account.
  const accountNotLinkedPage = (res, flow, browser) =>
    loginPage(res, "Account not linked", flow, browser, {
      before:
        '<p role="alert">Your verified email is not linked to the requested account. Use the email associated with that account.</p>',
      status: 403,
    });
  // An existing account without a binding cannot sign in by email code alone.
  // If its email was never confirmed (for example after an import), its owner
  // can set the address with the main password; other unbound accounts need support.
  const accountRequiresRepairPage = (res, flow) =>
    pageForFlow(
      res,
      "Account requires repair",
      `<p role="alert">This email is associated with an existing account that needs repair before sign-in can continue. Signup is unavailable for this email.</p><p>If your account's email was never confirmed, use your handle and main password: <a href="/recover/email">Set your account email</a>.${flow.requestUri ? " Then start signing in again from your app." : ""} Otherwise, or if you have no password, contact support for help.</p>`,
      flow,
      409,
    );
  // The one way back to the email form, from the chooser, the code page or
  // consent. It only discards state, so it needs the flow's CSRF token and
  // browser but no verified identity. In one transaction it supersedes the
  // queued code. An authorization flow is then replaced without its email,
  // verified identity, selected or automatic account and account hint; the
  // PAR login_hint and the code counters travel with the replacement, so going
  // back never resets the resend cooldown or the per-flow limit. A standalone
  // sign-in's flow is deleted, since /login starts a fresh one anyway.
  app.post(
    "/auth/another-account",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      const replacement = await db.transact(async () => {
        const current = await refreshFlow(flow, browser);
        if (current.email)
          await mail.supersedeOtp({ email: current.email, type: "sign-in" });
        if (!current.requestUri) {
          await db.delete("auth-flows", current.id);
          return null;
        }
        return flows.replaceFlow(current, browser, {
          accountHint: undefined,
        });
      });
      if (replacement)
        return res.redirect(303, authorizationEntry(replacement));
      // Standalone sign-in starts a fresh /login, keeping any
      // remembered-account hint.
      const hint = flow.accountHint
        ? `?did=${encodeURIComponent(flow.accountHint)}`
        : "";
      return res.redirect(303, `/login${hint}`);
    }),
  );
  // The consent page's Back. A verified email that names several linked
  // accounts gets the chooser of them; anything else restarts at the
  // authorization entry, which shows the remembered accounts or the email
  // form. That restart replaces the flow and answers with a redirect, so a
  // reload cannot re-post this retired flow id.
  app.post(
    "/auth/choose",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      if (!flow.requestUri)
        throw new InvalidRequestError("No pending authorization");
      if (flow.authUserId && flow.authEmail) {
        const identity = await requireChooserIdentity(req, flow);
        const resolution =
          await getAccountSecurity()?.assertLoginEmail(identity);
        const offered =
          resolution?.kind === "selection-required"
            ? resolution.accounts.filter((account) =>
                matchesLoginHint(flow, account),
              )
            : [];
        if (offered.length > 1)
          return pageForFlow(
            res,
            "Choose an account",
            forms.accountSelectionForm(flow, browser, offered),
            flow,
            200,
            { screen: "authorize", terms: true },
          );
      }
      const replacement = await db.transact(async () => {
        const current = await refreshFlow(flow, browser);
        if (current.email && !current.authEmail)
          await mail.supersedeOtp({ email: current.email, type: "sign-in" });
        return flows.replaceFlow(current, browser, {
          initialEntry: true,
          accountHint: undefined,
        });
      });
      return res.redirect(303, authorizationEntry(replacement));
    }),
  );
  app.post(
    "/auth/select",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      const identity = await requireChooserIdentity(req, flow);
      const selectedDid = String(req.body.did ?? "");
      let current;
      let selected;
      await db.transact(async () => {
        current = await readCurrentIntent(flow, browser);
        if (
          current.authEmail !== identity.email ||
          current.authUserId !== identity.userId
        )
          throw new InvalidRequestError(
            "This account choice is no longer valid",
          );
        const resolution =
          await getAccountSecurity()?.assertLoginEmail(identity);
        const offered = linkedAccounts(resolution).filter((account) =>
          matchesLoginHint(current, account),
        );
        selected = offered.find((account) => account.did === selectedDid);
        if (!selected)
          throw new InvalidRequestError(
            "The selected account is not linked to this verified identity",
          );
      });
      await authenticated(req, res, current, browser, selected, {
        identity,
        fromChooser: true,
      });
    }),
  );
  app.post(
    "/auth/logout",
    form,
    guarded(async (req, res) => {
      const browser = await loadBrowser(req, res);
      checkCsrf(req, browser);
      await forgetBrowserAccounts(browser.deviceId);
      await authentication.endSession(req, res);
      res.redirect(303, "/login");
    }),
  );
  // Lets authorization start the same rate-limited code send as the email
  // form, for an email login_hint on the redirect URL or a hinted account.
  const resumeFlow = async (req, res, flow, browser) => {
    if (flow.authUserId && flow.authEmail) {
      const identity = await requireChooserIdentity(req, flow);
      const resolution = await getAccountSecurity()?.assertLoginEmail(identity);
      const accounts = linkedAccounts(resolution).filter((account) =>
        matchesLoginHint(flow, account),
      );
      if (flow.authDid) {
        const account = accounts.find(
          (candidate) =>
            candidate.did === flow.authDid && candidate.status === "active",
        );
        if (
          !account ||
          !(await getFreshDeviceAccount(browser.deviceId, account.did))
        )
          throw new InvalidRequestError("Sign in to this account first");
        const consent = await consentForm(flow, browser, account);
        return pageForFlow(
          res,
          consent.title,
          consent.body,
          flow,
          200,
          consent.policy,
        );
      }
      if (!accounts.length)
        throw new InvalidRequestError("No linked account is available");
      return pageForFlow(
        res,
        "Choose an account",
        forms.accountSelectionForm(flow, browser, accounts),
        flow,
        200,
        { screen: "authorize", terms: true },
      );
    }
    if (flow.authEmail) {
      // The unbound signup path stores the verified mailbox without a user
      // ID. Reopening the authorization URL resumes the same signup decision
      // without sending a code, and re-runs the eligibility /auth/verify used:
      // a mailbox that gained a binding goes to the chooser or consent, never
      // to signup for an account it now names.
      const session = await authentication.requireSession(req);
      if (
        session?.emailVerified !== true ||
        session.email.toLowerCase() !== flow.authEmail
      )
        throw new InvalidRequestError("Verified sign-in session expired");
      const identity = {
        userId: session.userId,
        email: session.email.toLowerCase(),
        emailVerified: true,
      };
      const resolution = await getAccountSecurity()?.assertLoginEmail(identity);
      if (resolution?.kind === "account-requires-repair")
        return accountRequiresRepairPage(res, flow);
      if (resolution?.kind === "selection-required") {
        let verifiedFlow;
        let selectionAccounts;
        let hintMismatch = false;
        await db.transact(async () => {
          const current = await readCurrentIntent(flow, browser);
          selectionAccounts = linkedAccounts(resolution).filter((account) =>
            matchesLoginHint(current, account),
          );
          if (
            loginHints(current).length > 0 &&
            selectionAccounts.length === 0
          ) {
            hintMismatch = true;
            return;
          }
          // Persist the verified identity, so the rendered chooser can
          // complete: /auth/select requires the stored user id.
          current.authUserId = identity.userId;
          await save(current);
          verifiedFlow = current;
        });
        if (hintMismatch) return accountNotLinkedPage(res, flow, browser);
        return pageForFlow(
          res,
          "Choose an account",
          forms.accountSelectionForm(verifiedFlow, browser, selectionAccounts),
          verifiedFlow,
          200,
          { screen: "authorize", terms: true },
        );
      }
      if (
        resolution?.kind === "single" &&
        resolution.account.status !== "provisioning"
      )
        return authenticated(req, res, flow, browser, resolution.account, {
          identity,
        });
      // Reopening retries an automatic creation that failed before, under the
      // same conditions as at verification.
      const provisioned = await provisionRandomHandleAccount?.({
        flow,
        browser,
        identity,
      });
      if (provisioned?.row)
        return authenticated(req, res, flow, browser, provisioned.row, {
          identity,
          newAccount: true,
        });
      const { title, body, policy } = await signupForm(flow, browser, {
        error: provisioned?.error,
        unassigned: provisioned?.unassigned,
      });
      return pageForFlow(res, title, body, flow, provisioned?.status, policy);
    }
    if (flow.consentDid) {
      const account = await getFreshDeviceAccount(
        browser.deviceId,
        flow.consentDid,
      );
      if (!account || account.deactivated || !matchesLoginHint(flow, account))
        throw new InvalidRequestError("Sign in to this account first");
      const consent = await consentForm(flow, browser, account);
      return pageForFlow(
        res,
        consent.title,
        consent.body,
        flow,
        200,
        consent.policy,
      );
    }
    if (flow.email) return codePage(res, flow, browser);
    return loginPage(res, "Sign in", flow, browser);
  };
  return { startEmailCode: sendCode, resumeFlow };
}

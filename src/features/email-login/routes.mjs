import { InvalidRequestError } from "@atproto/oauth-provider/errors";
import { accountEmailSchema } from "../../accounts/input-schema.js";
import {
  ChangedFlowIntentError,
  StaleDeviceSessionError,
} from "../../http/browser-flow.mjs";
import { isSafeHandleLoginUrl } from "../../oauth/client-metadata.js";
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
const LIMIT_WINDOW = 600_000;
const REFUSALS = {
  "flow-limit": [
    "Code request limit reached",
    "Too many code requests for this sign-in. Start again later.",
  ],
  cooldown: [
    "Wait before requesting another code",
    "Wait five seconds before requesting another code.",
  ],
  "email-limit": [
    "Try again later",
    "Too many codes were requested for this email. Wait ten minutes.",
  ],
  "auto-limit": [
    "Try again later",
    "Too many codes were sent to this account recently. Enter your email address below to get another.",
  ],
};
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
  // A code page with its input script (and heartbeat for OAuth flows): one
  // nonce, drawn here, covers both.
  const codePage = async (
    res,
    title,
    flow,
    browser,
    status = 200,
    error = "",
    changeEmail = undefined,
  ) => {
    const scriptNonce = newScriptNonce();
    const formHtml = await otpForm(
      flow,
      browser,
      error,
      changeEmail,
      scriptNonce,
    );
    const body = flow.requestUri
      ? formHtml + parHeartbeatScript(scriptNonce)
      : formHtml;
    return pageForFlow(res, title, body, flow, status, {
      scriptNonce,
      ...(flow.requestUri ? { connectSelf: true } : {}),
    });
  };
  const refusalPage = async (res, flow, browser, reason, email) => {
    const [title, message] = REFUSALS[reason];
    // Nothing was sent yet without flow.email, so there is no code to resend.
    return flow.email
      ? codePage(res, title, flow, browser, 429, message, email)
      : loginPage(res, title, flow, browser, {
          before: `<p role="alert">${escapeHtml(message)}</p>`,
          status: 429,
        });
  };
  // Sends a sign-in code and renders the code page. A send the user did not
  // type the address for spends the account's own small budget, never the
  // email's shared one, so a stranger who knows only a public handle cannot use
  // up the owner's sign-in codes. `options.automatic: { did }` marks such a
  // send (a login_hint's), and a resend of its code stays on that budget. When
  // the budget is spent an automatic send renders nothing and returns
  // "auto-limit" for the caller to handle; a resend renders its own refusal.
  const sendCode = async (res, flow, browser, emailValue, options = {}) => {
    let email;
    let reserved;
    let preparingMail = false;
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
      reserved = await db.transact(async () => {
        // getFlow authenticated this flow before yielding. Refresh its mutable
        // request counters and intent under the same lock as the shared budget.
        flow = await refreshFlow(flow, browser);
        if (emailValue === undefined && !flow.email)
          throw new InvalidRequestError("Request a sign-in code first");
        const input = accountEmailSchema.safeParse(
          emailValue === undefined ? flow.email : emailValue,
        );
        if (!input.success)
          throw new InvalidRequestError("Enter a valid email address");
        email = input.data;
        // A new address takes the caller's masking choice; a resend keeps the
        // flow's. The choice applies only once the request is accepted: a
        // refused request still holds the earlier address, so it stays masked
        // if either that address or the requested one was masked.
        const requestedMask =
          emailValue === undefined
            ? flow.maskEmail
            : options.maskEmail === true;
        const refuse = (reason) => {
          flow.maskEmail = Boolean(flow.maskEmail || requestedMask);
          return { reason };
        };
        const now = Date.now();
        if (flow.otpRequestCount >= 5) return refuse("flow-limit");
        if (flow.lastOtpSentAt && now - flow.lastOtpSentAt < RESEND_COOLDOWN)
          return refuse("cooldown");
        const budget = codeBudget(flow, emailValue, options, email, now);
        const { automaticDid } = budget;
        const count = (await db.get("otp-limits", budget.key)) ?? 0;
        if (count >= budget.limit) return refuse(budget.reason);
        if (flow.email && flow.email !== email)
          await mail.supersedeOtp({ email: flow.email, type: "sign-in" });
        await db.set("otp-limits", budget.key, count + 1);
        flow.email = email;
        if (automaticDid) flow.automaticDid = automaticDid;
        else delete flow.automaticDid;
        flow.maskEmail = Boolean(requestedMask);
        flow.otpRequestCount = (flow.otpRequestCount ?? 0) + 1;
        flow.lastOtpSentAt = now;
        delete flow.authDid;
        delete flow.authEmail;
        delete flow.authUserId;
        delete flow.authBindings;
        await save(flow);
        // Verification and outbox queue belong to this reservation. The returned
        // dispatcher performs SMTP only after the outer transaction commits.
        preparingMail = true;
        const dispatch = await authentication.queueSignInCode(
          email,
          resolveBranding,
        );
        preparingMail = false;
        return { dispatch };
      });
      if (reserved.reason === "auto-limit" && options.automatic)
        return "auto-limit";
      if (reserved.reason)
        return refusalPage(res, flow, browser, reserved.reason, email);
      await reserved.dispatch.deliver();
    } catch (error) {
      if (!reserved && !preparingMail) throw error;
      return codePage(
        res,
        "Code not delivered",
        flow,
        browser,
        503,
        "The email service could not deliver your code. Wait five seconds and try again.",
        email,
      );
    }
    return codePage(res, "Check your email", flow, browser, 200);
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
      loginPage(res, "Sign in", flow, browser);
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
  // The way out of a sign-in the user cannot finish. Like the other flow forms
  // it needs the browser's CSRF token, but it works for an expired flow and a
  // dead request too, which is when it is offered.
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
          throw Object.assign(
            new Error("The sign-in could not be ended. Try again."),
            { status: 500 },
          );
        }
      return cleanExit(res, flow);
    }),
  );
  app.post(
    "/auth/email",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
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
      await sendCode(res, flow, browser);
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
        const response = await authentication.verifySignInCode({
          email: flow.email,
          otp: String(req.body.otp ?? "").trim(),
        });
        if (!response.ok)
          return codePage(
            res,
            "Check your email",
            flow,
            browser,
            400,
            "Invalid or expired code. Please try again.",
          );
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
            // Count every binding of the verified identity, not the hint-
            // filtered offer: a hint narrows the chooser, not the choice set
            // the consent page may offer.
            current.authBindings = linkedAccounts(resolution).length;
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
          );
        }
        await authenticated(req, res, flow, rotated, resolution.account, {
          identity,
          commitCookies: () => response.commitCookies(res),
        });
      } catch (error) {
        if (!(error instanceof ChangedFlowIntentError)) throw error;
        return codePage(
          res,
          "Use your latest email code",
          error.flow,
          error.browser,
          400,
          error.message,
        );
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
  app.post(
    "/auth/another-account",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      const identity = await requireChooserIdentity(req, flow);
      const replacement = await db.transact(async () => {
        const current = await readCurrentIntent(flow, browser);
        if (
          current.authUserId !== identity.userId ||
          current.authEmail !== identity.email
        )
          throw new InvalidRequestError("Verified sign-in session expired");
        return flows.replaceFlow(current, browser);
      });
      // Answer with a GET that resumes the replacement, so reloading the page
      // cannot re-post this retired flow id. For OAuth the authorization entry
      // is rebuilt from the flow's own request data; admitAuthorization
      // resolves the active attempt to the replacement and keeps the original
      // client request. Standalone sign-in starts a fresh /login, keeping any
      // remembered-account hint.
      if (replacement.requestUri)
        return res.redirect(
          303,
          `/oauth/authorize?client_id=${encodeURIComponent(replacement.clientId)}&request_uri=${encodeURIComponent(replacement.requestUri)}`,
        );
      const hint = replacement.accountHint
        ? `?did=${encodeURIComponent(replacement.accountHint)}`
        : "";
      return res.redirect(303, `/login${hint}`);
    }),
  );
  app.post(
    "/auth/choose",
    form,
    guarded(async (req, res) => {
      const { flow, browser } = await getFlow(req, res);
      const identity = await requireChooserIdentity(req, flow);
      const resolution = await getAccountSecurity()?.assertLoginEmail(identity);
      if (resolution?.kind !== "selection-required")
        throw new InvalidRequestError("No other linked account is available");
      return pageForFlow(
        res,
        "Choose an account",
        forms.accountSelectionForm(
          flow,
          browser,
          resolution.accounts.filter((account) =>
            matchesLoginHint(flow, account),
          ),
        ),
        flow,
      );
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
      let bindings;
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
        // The consent page counts every binding of the verified identity, not
        // the hint-filtered offer the chooser displayed.
        bindings = linkedAccounts(resolution);
        const offered = bindings.filter((account) =>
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
        bindingCount: bindings.length,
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
        return pageForFlow(
          res,
          "Authorize application",
          consentForm(flow, browser, account),
          flow,
        );
      }
      if (!accounts.length)
        throw new InvalidRequestError("No linked account is available");
      return pageForFlow(
        res,
        "Choose an account",
        forms.accountSelectionForm(flow, browser, accounts),
        flow,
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
          // Persist the verified identity and the verified identity's binding
          // count (not the hint-filtered offer), so the rendered chooser can
          // complete and its consent page keeps the account choice:
          // /auth/select requires the stored user id.
          current.authUserId = identity.userId;
          current.authBindings = linkedAccounts(resolution).length;
          await save(current);
          verifiedFlow = current;
        });
        if (hintMismatch) return accountNotLinkedPage(res, flow, browser);
        return pageForFlow(
          res,
          "Choose an account",
          forms.accountSelectionForm(verifiedFlow, browser, selectionAccounts),
          verifiedFlow,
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
      return pageForFlow(
        res,
        "Authorize application",
        consentForm(flow, browser, account),
        flow,
      );
    }
    if (flow.email)
      return codePage(res, "Check your email", flow, browser, 200);
    return loginPage(res, "Sign in", flow, browser);
  };
  return { startEmailCode: sendCode, resumeFlow };
}

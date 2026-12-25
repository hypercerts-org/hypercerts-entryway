import { renderFlowError, renderNotice } from "#entryway-ssr/ui";
import { randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";
import {
  AccessDeniedError,
  AuthorizationError,
  InvalidRequestError,
} from "@atproto/oauth-provider/errors";
import { page } from "../ui/html.mjs";
import { hidden } from "../ui/forms.mjs";
import { HttpError } from "./http-error.mjs";
import { requestFailureEvent } from "../logging/request-event.js";
import { resolveBrand, strictHttpSource } from "../ui/experience.js";
import {
  extractTrustedBranding,
  isSafeHandleLoginUrl,
} from "../oauth/client-metadata.js";
const FLOW_LIFETIME = 15 * 60_000;
const opaque = () => randomBytes(32).toString("base64url");
class ExpiredFlowError extends Error {
  constructor(flow, browser) {
    super("This sign-in has expired. Restart it to continue.");
    this.flow = flow;
    this.browser = browser;
    this.status = 410;
  }
}

// The device cookie names a session the store no longer holds. Another request
// may have just rotated it, so this does not mean the browser is gone.
export class StaleDeviceSessionError extends Error {
  constructor() {
    super("The device session changed");
  }
}

export class ChangedFlowIntentError extends Error {
  constructor(flow, browser) {
    super(
      "This sign-in changed while the code was checked. Use the latest code we sent.",
    );
    this.flow = flow;
    this.browser = browser;
    this.status = 400;
  }
}

// The provider request this flow is bound to no longer exists or no longer
// belongs to the flow: it expired, was consumed, or was removed. Still an
// InvalidRequestError for callers that only care that the flow cannot go on.
export class DeadRequestError extends InvalidRequestError {
  constructor(flow, cause) {
    super("Authorization attempt is no longer active", cause);
    this.flow = flow;
  }
}

// The CSP form-action source for a redirect_uri, or undefined. A redirect_uri
// that passes URI validation can still break CSP syntax (a wildcard host, or a
// ";" that starts another directive), so only a strict source reaches the header.
function formActionSource(redirectUri) {
  let url;
  try {
    url = new URL(redirectUri);
  } catch {
    return undefined;
  }
  const source = strictHttpSource(url);
  if (source) return source;
  // A private-use scheme (RFC 8252: a reverse domain name, so it has a dot)
  // names no host, so the whole scheme is the source.
  return url.host === "" && url.protocol.includes(".")
    ? url.protocol
    : undefined;
}

// An OAuth flow ends at the client's redirect_uri, and the form-action policy
// applies to that redirect after a form POST. Every page of an authorization
// flow therefore allows the client's origin; a standalone flow does not.
//
// A page whose form is answered by a redirect to another origin lists that
// origin in `formOrigins`: Chromium applies form-action to the redirects that
// follow a form submission. Each one goes through the same strict source check.
function clientFormPolicy(flow, formOrigins = []) {
  const sources = [
    ...new Set(
      [
        flow?.requestUri
          ? formActionSource(flow.parameters?.redirect_uri)
          : undefined,
        ...formOrigins.map(formActionSource),
      ].filter(Boolean),
    ),
  ];
  return sources.length ? { formOrigin: sources.join(" ") } : {};
}

export function createBrowserFlow({
  db,
  config,
  provider,
  redirectAuthorizationError,
  stores,
  clientMetadataResolver,
  isTrustedClient,
  readTerms,
}) {
  const origin = new URL(config.issuer).origin;
  const brandClients = {
    primary: `${new URL(config.clientUrl).origin}/client-metadata.json`,
    secondary: `${new URL(config.clientUrl).origin}/client-metadata-secondary.json`,
  };
  const resolveFlowBranding = async (clientId) => {
    if (!clientId || !clientMetadataResolver || !isTrustedClient) return null;
    try {
      if (!(await isTrustedClient(clientId))) return null;
      const metadata = await clientMetadataResolver.resolve(clientId);
      const branding = extractTrustedBranding(clientId, metadata, true);
      return Object.keys(branding).length ? branding : null;
    } catch {
      return null;
    }
  };
  // The client's validated hand-off URL for Atmosphere handle sign-in. Any
  // client may declare it: it is the client's own destination, like its
  // redirect_uri. An unresolvable client simply offers no hand-off.
  const resolveHandleLoginUrl = async (clientId) => {
    if (!clientId || !clientMetadataResolver) return null;
    try {
      const metadata = await clientMetadataResolver.resolve(clientId);
      return isSafeHandleLoginUrl(metadata.epds_handle_login_url);
    } catch {
      return null;
    }
  };
  // A trusted client's logo for the top of the card. The renderer checks the
  // URL (https, no credentials, a strict CSP source); an untrusted client, or
  // one without a usable logo, keeps the Certified brandmark.
  const trustedClientLogo = (flow) => {
    const client = flow?.client;
    return client?.trusted && typeof client.logoUri === "string"
      ? { url: client.logoUri, alt: client.name?.trim() || flow.clientId }
      : undefined;
  };
  // `options` is chosen by the code that renders the page, never inferred from
  // the body: `scriptNonce` for a script that code appended, `formOrigins` for
  // origins the page's forms may be redirected to, `connectSelf` for /auth/ping,
  // `screen` for the sign-in screen the page shows, `terms` (true) for a page
  // that shows the deployment's terms of service and privacy policy, `logo`
  // for a trusted client's logo. Only the email form and the `authorize`
  // screens ask for the terms; the others never read the setting. A trusted
  // client's logo comes from the flow, so it does not have to be passed.
  // The page is sent synchronously unless the terms are asked for.
  const pageForFlow = async (
    res,
    title,
    body,
    flow,
    status = 200,
    { scriptNonce, formOrigins, connectSelf, screen, terms, logo } = {},
  ) => {
    let pageTerms;
    if (terms === true && readTerms) {
      try {
        pageTerms = await readTerms();
      } catch (error) {
        // The line is optional: the page goes out without it, and the log
        // carries only a stable code and the operation ID.
        const { code, operationId } = requestFailureEvent(
          500,
          error,
          res.locals?.operationId,
        );
        console.error(
          JSON.stringify({ event: "terms.read-failed", code, operationId }),
        );
      }
    }
    const pageLogo = logo ?? trustedClientLogo(flow);
    return page(
      res,
      title,
      body,
      status,
      {
        ...clientFormPolicy(flow, formOrigins),
        ...(scriptNonce ? { scriptNonce } : {}),
        ...(connectSelf ? { connectSelf } : {}),
        ...(screen ? { screen } : {}),
        ...(pageTerms ? { terms: pageTerms } : {}),
        ...(pageLogo ? { logo: pageLogo } : {}),
        ...(flow?.branding ?? {}),
        layout: flow?.requestUri ? "oauth" : "standalone",
      },
      resolveBrand(flow?.clientId, brandClients),
    );
  };
  // The browser a request came from, without renewing, rotating or issuing its
  // device session as loadBrowser does, which a background heartbeat must not.
  // (The provider's cookie parsing still deletes a device whose cookie pair is
  // broken.) Null when the request carries no valid device cookie. A cookie
  // whose session the store no longer matches is ambiguous, so it throws
  // StaleDeviceSessionError and the caller answers transiently rather than
  // ending the sign-in.
  const peekBrowser = async (req) => {
    const cookies = await provider.deviceManager.getCookies(req);
    if (!cookies) return null;
    const { deviceId, sessionId } = cookies.value;
    const device = await stores.readDevice(deviceId);
    if (!device) return null;
    if (device.sessionId !== sessionId) throw new StaleDeviceSessionError();
    return { deviceId };
  };
  const loadBrowser = async (req, res, rotate = false) => {
    const device = await provider.deviceManager.load(req, res, rotate);
    let browser = await db.get("browser", device.deviceId);
    if (!browser) {
      browser = { csrf: opaque(), createdAt: new Date() };
      await db.set("browser", device.deviceId, browser);
    }
    return { ...device, csrf: browser.csrf };
  };
  const checkCsrf = (req, browser) => {
    const a = Buffer.from(String(req.body?.csrf ?? ""));
    const b = Buffer.from(browser.csrf);
    if (
      req.headers.origin !== origin ||
      a.length !== b.length ||
      !timingSafeEqual(a, b)
    ) {
      throw new InvalidRequestError("Invalid form origin or CSRF token");
    }
  };
  const fields = (flow, browser) =>
    hidden("flow", flow.id) + hidden("csrf", browser.csrf);
  const save = async (flow) => await db.set("auth-flows", flow.id, flow);
  const newFlow = async (browser, extra = {}) => {
    const { branding, ...rest } = extra;
    const flow = {
      id: opaque(),
      deviceId: browser.deviceId,
      createdAt: new Date(),
      ...rest,
      ...(branding ? { branding } : {}),
    };
    await save(flow);
    return flow;
  };
  // Call within the transaction that validates the current attempt.
  const replaceFlow = async (current, browser, extra = {}, restart = false) => {
    const next = await newFlow(browser, {
      ...(restart ? {} : { createdAt: current.createdAt }),
      requestUri: current.requestUri,
      requestRecordId: current.requestRecordId,
      requestOwner: current.requestOwner,
      clientId: current.clientId,
      // The client's trust, name, logo and links, and the consent page's
      // context, travel with the request through every replacement.
      ...(current.client ? { client: current.client } : {}),
      ...(current.consentContext
        ? { consentContext: current.consentContext }
        : {}),
      branding: current.branding ?? null,
      handleLoginUrl: current.handleLoginUrl,
      handleMode: current.handleMode,
      assignedHandle: current.assignedHandle,
      parameters: current.parameters,
      accountHint: current.accountHint,
      // A restart earns a fresh per-flow code budget: the new attempt sends
      // its own code. A mailbox switch keeps the counters, so the cooldown
      // and the per-flow limit survive the replacement.
      ...(restart
        ? {}
        : {
            otpRequestCount: current.otpRequestCount,
            lastOtpSentAt: current.lastOtpSentAt,
          }),
      ...extra,
    });
    if (next.requestRecordId)
      await stores.setAuthorizationFlow(next, current.id);
    await db.delete("auth-flows", current.id);
    return next;
  };
  const flowLifetimeExceeded = (flow) => {
    const createdAt = new Date(flow.createdAt).getTime();
    return (
      !Number.isFinite(createdAt) ||
      createdAt > Date.now() ||
      Date.now() - createdAt > FLOW_LIFETIME
    );
  };
  const assertRequestActive = async (flow) => {
    try {
      await stores.assertAuthorizationFlow(flow);
    } catch (error) {
      throw error instanceof InvalidRequestError
        ? new DeadRequestError(flow, error)
        : error;
    }
  };
  // The flow record when it exists and belongs to this browser, whatever its
  // age or its provider request's state. Exits and heartbeats use it because
  // they must answer for flows that readFlow would refuse.
  const peekFlow = async (id, browser) => {
    const flow = await db.get("auth-flows", String(id ?? ""));
    return flow?.deviceId === browser.deviceId ? flow : undefined;
  };
  const readFlow = async (id, browser) => {
    const flow = await db.get("auth-flows", String(id ?? ""));
    if (!flow || flow.deviceId !== browser.deviceId) {
      throw new InvalidRequestError(
        "This sign-in has expired. Start again from your application.",
      );
    }
    if (flow.requestRecordId) await assertRequestActive(flow);
    if (flowLifetimeExceeded(flow)) throw new ExpiredFlowError(flow, browser);
    return flow;
  };
  const refreshFlow = (flow, browser) => readFlow(flow.id, browser);
  // Call inside the transaction that applies the authentication result. Return
  // the current record, including deleted optional fields, never a merged snapshot.
  const readCurrentIntent = async (expected, browser) => {
    const current = await readFlow(expected.id, browser);
    if (
      current.email !== expected.email ||
      current.otpRequestCount !== expected.otpRequestCount ||
      current.lastOtpSentAt !== expected.lastOtpSentAt
    )
      throw new ChangedFlowIntentError(current, browser);
    return current;
  };
  const runRequest = (flow, operation) =>
    flow.requestRecordId
      ? stores.runAuthorizationFlow(flow, operation)
      : operation();
  // The provider's refusal of a request past its inactivity window, after it
  // removed the request. Pinned against the real RequestManager by the
  // par-liveness contract, so a changed upstream wording fails there.
  const PROVIDER_EXPIRED = "This request has expired";
  // An expired request ends this flow, so it leaves through cleanExit with one
  // description. The provider's other access_denied refusals (already
  // authorized, another client, another device) keep their own error.
  const request = async (flow, browser) => {
    try {
      return await runRequest(flow, () =>
        provider.requestManager.get(
          flow.requestUri,
          browser.deviceId,
          flow.clientId,
        ),
      );
    } catch (error) {
      throw error instanceof AccessDeniedError &&
        error.error_description === PROVIDER_EXPIRED
        ? new DeadRequestError(flow, error)
        : error;
    }
  };
  // Whether the flow's provider request is alive, for the page heartbeat.
  // The provider's own get() renews its inactivity window and persists the
  // new expiry through the request store, so a live answer keeps the request
  // alive. Nothing about the flow, its code budget, or any session is touched,
  // and a flow past FLOW_LIFETIME is not renewed.
  const pingPar = async (flow, browser) => {
    if (!flow.requestUri) return { ok: false, reason: "no_par" };
    if (flowLifetimeExceeded(flow))
      return { ok: false, reason: "flow_expired" };
    try {
      if (flow.requestRecordId) await stores.assertAuthorizationFlow(flow);
      await request(flow, browser);
      return { ok: true };
    } catch (error) {
      return error instanceof AuthorizationError ||
        error instanceof InvalidRequestError
        ? { ok: false, reason: "par_expired" }
        : { ok: false, reason: "transient" };
    }
  };
  // Ends a sign-in without a result. An authorization flow returns to the
  // redirect_uri its pushed request already validated, as an access_denied
  // error (RFC 6749 section 4.1.2.1, with iss per RFC 9207); anything else
  // gets a notice, because no validated destination exists. A sign-in the user
  // cancelled (`reason` "cancelled") tells the client so, and one without a
  // client returns to the email form instead of a notice.
  const cleanExit = async (res, flow, reason = "expired") => {
    const cancelled = reason === "cancelled";
    if (flow?.requestUri && flow.parameters?.redirect_uri)
      return redirectAuthorizationError(
        res,
        new AccessDeniedError(
          flow.parameters,
          cancelled ? "The user declined access" : "Sign-in session expired",
        ),
      );
    if (cancelled) return res.redirect(303, "/login");
    return pageForFlow(
      res,
      "Session expired",
      renderNotice({
        message: "Your sign-in session expired.",
        tone: "alert",
        details: flow?.requestUri
          ? ["Return to your app and start signing in again."]
          : [],
        action: flow?.requestUri
          ? null
          : { href: "/login", label: "Start a new sign-in" },
      }).body,
      flow,
      410,
    );
  };
  // Gives up the sign-in: the flow is deleted and its pushed request removed so
  // the client's request_uri cannot be reopened. A request that is already gone
  // or no longer this flow's is refused with InvalidRequestError and needs no
  // removal; any other failure propagates, because the client must not be told
  // the sign-in ended while its request stays usable.
  const retireFlow = async (flow) => {
    if (flow.requestUri)
      try {
        await runRequest(flow, () =>
          provider.requestManager.delete(flow.requestUri),
        );
      } catch (error) {
        if (!(error instanceof InvalidRequestError)) throw error;
      }
    await db.delete("auth-flows", flow.id);
  };
  const getFlow = async (req, res) => {
    const browser = await loadBrowser(req, res);
    checkCsrf(req, browser);
    const flow = await readFlow(req.body?.flow, browser);
    if (flow.requestUri) await request(flow, browser);
    return { flow, browser };
  };
  const guarded = (fn) => async (req, res, next) => {
    try {
      await fn(req, res, next);
    } catch (err) {
      if (res.headersSent) return next(err);
      try {
        if (err instanceof AuthorizationError)
          return redirectAuthorizationError(res, err);
        if (err instanceof DeadRequestError)
          return await cleanExit(res, err.flow);
        if (err instanceof ExpiredFlowError) {
          const restart = err.flow.requestUri
            ? { flow: err.flow.id, csrf: err.browser.csrf }
            : undefined;
          const message = restart
            ? "Your sign-in expired. Restart it to continue the same verified application request."
            : "Your sign-in expired. Start again to request a new code.";
          return await pageForFlow(
            res,
            "Sign-in expired",
            renderFlowError({ message, ...(restart ? { restart } : {}) }).body,
            err.flow,
            410,
          );
        }
        const rawStatus = Number(err?.status ?? err?.statusCode ?? 500);
        const status = rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
        const explicitSafeError = err instanceof HttpError;
        if (!(explicitSafeError && status >= 500)) {
          console.error(
            JSON.stringify(
              requestFailureEvent(
                status,
                err,
                typeof res?.locals?.operationId === "string"
                  ? res.locals.operationId
                  : "",
              ),
            ),
          );
        }
        if (
          Number.isInteger(err?.retryAfterSeconds) &&
          err.retryAfterSeconds > 0
        )
          res.setHeader?.("Retry-After", String(err.retryAfterSeconds));
        page(
          res,
          "Unable to continue",
          renderFlowError({
            message:
              status < 500 || explicitSafeError
                ? String(err?.message ?? "")
                : "The operation could not be completed. Retry or inspect service logs.",
          }).body,
          status,
          { layout: "standalone" },
        );
      } catch (error) {
        // Express ignores a handler's rejected promise, so a failure while
        // rendering an error page must reach the error middleware itself.
        return next(error);
      }
    }
  };
  const form = express.urlencoded({ extended: false, limit: "16kb" });

  return {
    loadBrowser,
    checkCsrf,
    fields,
    save,
    newFlow,
    resolveFlowBranding,
    resolveHandleLoginUrl,
    replaceFlow,
    async bindFlow(flow, previousId) {
      if (flow.requestRecordId)
        await stores.setAuthorizationFlow(flow, previousId);
    },
    getFlow,
    refreshFlow,
    readFlow,
    peekBrowser,
    peekFlow,
    pingPar,
    cleanExit,
    retireFlow,
    request,
    runRequest,
    readCurrentIntent,
    pageForFlow,
    guarded,
    form,
  };
}
export { FLOW_LIFETIME };

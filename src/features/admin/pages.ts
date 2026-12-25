import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import type { Express, NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { isValidDid } from "@atproto/syntax";
import {
  renderAccountDetail,
  renderAccountsPage,
  renderAdminLogin,
  renderAdminShell,
  renderAdminsPage,
  renderAuthorityPage,
  renderClientsSettingsPage,
  renderFleetOverview,
  renderInvitesPage,
  renderOperatorGroupDetail,
  renderOperatorGroupsPage,
  renderOperatorOverview,
  renderPdsDetail,
  renderPdsOperatorView,
  renderPdsStageForm,
} from "#entryway-ssr/admin";
import {
  DEFAULT_HANDLE_MODE,
  VALID_HANDLE_MODES,
  isHandleMode,
} from "../../accounts/handle-mode.js";
import {
  HANDLE_DOMAINS_SETTING,
  isHandleDomains,
  parseHandleDomains,
  resolveHandleDomains,
} from "../../accounts/handle-domains.js";
import {
  RESERVED_HANDLES_SETTING,
  isReservedHandles,
  parseReservedHandles,
  resolveReservedHandles,
} from "../../accounts/reserved-handles.js";
import { resolveOtpPolicy } from "../../accounts/otp-policy.js";
import {
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from "../../accounts/legal-links.js";
import { readLegalLinkForm, storedLegalLink } from "./legal-links-form.js";
import {
  ACCOUNT_ATTENTION,
  ACCOUNT_STATUSES,
} from "../../database/account-directory.port.js";
import type { AdminSession } from "../../database/admin-store.port.js";
import type { PdsCheckReason } from "../../database/pds-registry-checks.port.js";
import { HttpError } from "../../http/http-error.mjs";
import { requestFailureEvent } from "../../logging/request-event.js";
import { DEFAULT_BRAND } from "../../ui/experience.js";
import { escapeHtml, page } from "../../ui/html.mjs";
import { newScriptNonce, scriptTag } from "../../ui/page-script.js";
import {
  NO_ROLE_MESSAGE,
  OPEN_TO_OPERATORS,
  admits,
  assertRole,
  type AdminRouteOptions,
  type createAdminAuth,
} from "./auth.js";
import {
  MAX_GROUP_DESCRIPTION,
  MAX_GROUP_NAME,
  MAX_KEY_DAYS,
  MAX_KEY_LABEL,
  accountConfirmation,
  mapAdminHttpError,
  type createAdminOperations,
} from "./operations.js";
import { GATEWAY_METHODS } from "../../http/admin-gateway-commands.js";
import type {
  AdminCaller,
  AdminFlashMessage,
  AdminPdsHostStatus,
  CreatedAdminKey,
} from "./types.js";
import { logAdminAction } from "./xrpc-routes.js";

/** Admin screens are the operator's, so they keep the operator's name for the
 * service in their titles and footers while pages for end users say Certified. */
const ADMIN_BRAND = { ...DEFAULT_BRAND, name: "Entryway" };

/** Copies the error banner into the browser console. Static: it reads the
 * escaped banner text, so nothing from the request is put into the script. */
const LOG_ERROR_BANNER = `const banner=document.querySelector(".admin-flash-error");if(banner)console.error("Admin request failed:",banner.textContent.trim())`;

/** What the operator has to fix for each failed outbound check. */
const OUTBOUND_CHECK_HELP: Partial<Record<PdsCheckReason, string>> = {
  "target-not-allowed":
    "the public and internal URLs must both be HTTPS origins listed in PDS_REGISTRY_TARGETS on every node. A private-network address without TLS, such as *.railway.internal, cannot be used; set the internal URL to the public URL",
  "network-error":
    "Entryway could not complete an HTTPS request to the PDS at its allowlisted address",
  "did-mismatch": "the PDS does not report the staged service DID",
  "metadata-mismatch":
    "the PDS does not name this Entryway as its authorization server for the public URL; check its PDS_ENTRYWAY_* variables",
  "admin-rejected":
    "the PDS refused the outbound password; it must equal PDS_ADMIN_PASSWORD",
};

type AdminAuth = ReturnType<typeof createAdminAuth>;
type AdminOperations = ReturnType<typeof createAdminOperations>;

/** What the start page is called: an operator sees a part of the fleet. */
const homeLabel = ({ scope }: AdminSession): string =>
  scope.role === "fleet-admin" ? "PDS Fleet" : "Your PDSes";

const callerOf = ({ did, scope }: AdminSession): AdminCaller => ({
  did,
  ...scope,
});

/** Whether a change leaves the person's browser sign-in, so that a notice says
 * so: an operator's does, because it can cover accounts on other PDSes. */
const keepsSignIn = ({ scope }: AdminSession): boolean =>
  scope.role === "pds-operator";

function redirectWithFlash(
  res: Response,
  path: string,
  kind: "notice" | "error",
  message: string,
): void {
  const separator = path.includes("?") ? "&" : "?";
  const safe = message.slice(0, 300);
  res.redirect(303, `${path}${separator}${kind}=${encodeURIComponent(safe)}`);
}

function readFlash(req: Request): AdminFlashMessage | null {
  if (typeof req.query.error === "string" && req.query.error)
    return { kind: "error", text: req.query.error.slice(0, 300) };
  if (typeof req.query.notice === "string" && req.query.notice)
    return { kind: "success", text: req.query.notice.slice(0, 300) };
  return null;
}

const ERROR_CODE = /^[A-Z][A-Za-z]{2,63}$/;

const OPERATOR_FACING_502_CODES = new Set([
  "HandleResolutionFailed",
  "OAuthAuthorizeFailed",
]);

/** The text becomes part of a redirect URL. An unexpected error's own message
 * can repeat what was posted, such as an address in a failed query's values, so
 * only client errors, deliberate 503 unavailability messages, explicitly
 * allowlisted operator-facing 502 sign-in errors, or a bare error code are
 * shown. */
export function errorText(error: unknown): string {
  const mapped = mapAdminHttpError(error);
  if (
    mapped instanceof HttpError &&
    (mapped.status < 500 ||
      mapped.status === 503 ||
      (mapped.status === 502 && OPERATOR_FACING_502_CODES.has(mapped.error)))
  )
    return mapped.message;
  if (mapped instanceof Error && ERROR_CODE.test(mapped.message))
    return mapped.message;
  return "The admin action could not be completed.";
}

/** A redirect or a sign-in page hides a refusal from the error middleware, so
 * log it here. Only an identifier-shaped code is logged, never a message or
 * request value. */
function logRejection(res: Response, error: unknown): void {
  const mapped = mapAdminHttpError(error);
  const operationId: unknown = res.locals.operationId;
  const reason = error instanceof Error ? error.message : "";
  console.error(
    JSON.stringify({
      ...requestFailureEvent(
        mapped instanceof HttpError ? mapped.status : 500,
        mapped,
        typeof operationId === "string" ? operationId : "",
      ),
      ...(ERROR_CODE.test(reason) ? { reason } : {}),
    }),
  );
}

/** The status of a sign-in page that shows why a sign-in failed. */
function signInFailureStatus(error: unknown): number {
  return error instanceof HttpError && error.error === "AdminSignInElsewhere"
    ? error.status
    : 400;
}

function stringField(body: Record<string, unknown>, name: string): string {
  return typeof body[name] === "string" ? body[name].trim() : "";
}

function intField(body: Record<string, unknown>, name: string): number {
  return Number(stringField(body, name));
}

function boolField(body: Record<string, unknown>, name: string): boolean {
  return body[name] === "true" || body[name] === "on";
}

function hostParam(req: Request): string {
  const raw = req.params.hostId;
  return typeof raw === "string" ? raw : "";
}

function groupParam(req: Request): string {
  const raw = req.params.groupId;
  return typeof raw === "string" ? raw : "";
}

const groupPath = (groupId: string) =>
  `/admin/operators/${encodeURIComponent(groupId)}`;

export function mountAdminPages(options: {
  app: Express;
  auth: AdminAuth;
  operations: AdminOperations;
  inviteCodeRequired: boolean;
  handleDomains?: string[];
}): void {
  const { app, auth, operations } = options;
  const handleDomains = options.handleDomains ?? [];
  const formParser = express.urlencoded({ extended: false, limit: "32kb" });
  const retryAfterFromRequest = (
    req: Request,
    res: Response,
    fallbackSeconds: number,
  ): number => {
    const resetTime = (
      req as Request & { rateLimit?: { resetTime?: Date | number } }
    ).rateLimit?.resetTime;
    if (resetTime instanceof Date) {
      return Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000));
    }
    if (typeof resetTime === "number" && Number.isFinite(resetTime)) {
      return Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
    }
    const existing = Number(res.getHeader("Retry-After"));
    if (Number.isFinite(existing) && existing > 0) return Math.ceil(existing);
    return fallbackSeconds;
  };
  const sendAdminRateLimitHtml = (
    req: Request,
    res: Response,
    title: string,
    message: string,
    fallbackSeconds: number,
  ) => {
    res.set(
      "Retry-After",
      String(retryAfterFromRequest(req, res, fallbackSeconds)),
    );
    page(
      res,
      title,
      `<main><h1>${escapeHtml(title)}</h1><p role="alert">${escapeHtml(message)}</p></main>`,
      429,
      { layout: "standalone", theme: "hypercerts" },
      ADMIN_BRAND,
    );
  };
  const adminLoginRateLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) =>
      sendAdminRateLimitHtml(
        req,
        res,
        "Too many sign-in attempts",
        "Too many sign-in attempts; try again later.",
        900,
      ),
  });
  const adminPageRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) =>
      sendAdminRateLimitHtml(
        req,
        res,
        "Too many admin requests",
        "Too many admin requests; try again later.",
        60,
      ),
  });

  // Standard AT Protocol OAuth 2.1 client metadata endpoint (public).
  app.get("/admin/oauth/client-metadata.json", (_req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json(auth.clientMetadata());
  });

  const currentPhase = async () => {
    try {
      return await operations.getAuthorityPhase();
    } catch {
      return { phase: "bootstrap", generation: 1 };
    }
  };

  const renderStandalone = (
    res: Response,
    title: string,
    body: string,
    status = 200,
    formOrigin?: string,
  ) =>
    page(
      res,
      title,
      body,
      status,
      {
        layout: "standalone",
        theme: "hypercerts",
        ...(formOrigin ? { formOrigin } : {}),
      },
      ADMIN_BRAND,
    );

  const renderShell = async (
    req: Request,
    res: Response,
    session: AdminSession,
    opts: {
      title: string;
      heading: string;
      section:
        | "fleet"
        | "accounts"
        | "invites"
        | "authority"
        | "clients"
        | "admins"
        | "operators";
      content: string;
      backHref?: string;
      backLabel?: string;
      flash?: AdminFlashMessage | null;
      status?: number;
    },
  ) => {
    const phaseInfo = await currentPhase();
    const flash = opts.flash !== undefined ? opts.flash : readFlash(req);
    const nonce = flash?.kind === "error" ? newScriptNonce() : null;
    const html = renderAdminShell({
      role: session.scope.role,
      homeLabel: homeLabel(session),
      section: opts.section,
      heading: opts.heading,
      phase: phaseInfo.phase,
      adminDid: session.did,
      adminHandle: session.handle,
      csrf: session.csrf,
      flash,
      backHref: opts.backHref ?? null,
      backLabel: opts.backLabel ?? homeLabel(session),
      content: opts.content,
    }).body;
    return page(
      res,
      opts.title,
      nonce ? html + scriptTag(nonce, LOG_ERROR_BANNER) : html,
      opts.status ?? 200,
      { layout: "account", ...(nonce ? { scriptNonce: nonce } : {}) },
      ADMIN_BRAND,
    );
  };

  const asyncRoute = (
    fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
  ) => {
    return (req: Request, res: Response, next: NextFunction) => {
      Promise.resolve(fn(req, res, next)).catch((error: unknown) =>
        next(mapAdminHttpError(error)),
      );
    };
  };

  /** The session of the request, or null when the request was answered: with
   * the sign-in page, or with why a session ended. */
  const requireSession = async (
    req: Request,
    res: Response,
  ): Promise<AdminSession | null> => {
    const session = await auth.readBrowserSession(req);
    if (session === "no-role") {
      await auth.logout(req, res);
      renderStandalone(
        res,
        "Signed out",
        `<p role="alert">${NO_ROLE_MESSAGE}.</p><p><a class="button primary-action" href="/admin/login">Sign in again</a></p>`,
        403,
      );
      return null;
    }
    if (!session) res.redirect(303, "/admin/login");
    return session;
  };

  const renderError = (
    req: Request,
    res: Response,
    session: AdminSession,
    error: unknown,
  ) => {
    const mapped = mapAdminHttpError(error);
    const status = mapped instanceof HttpError ? mapped.status : 500;
    const message =
      status < 500
        ? errorText(mapped)
        : "An unexpected error occurred while loading the admin view.";
    return renderShell(req, res, session, {
      title: "Admin error",
      heading: "Error",
      section: "fleet",
      content: `<p role="alert">${message}</p><p><a href="/admin">Back to ${homeLabel(session)}</a></p>`,
      status,
      flash: null,
    });
  };

  const fleetOnly = "This section is for fleet administrators";

  const requireAdminPage = (
    handler: (
      req: Request,
      res: Response,
      session: AdminSession,
    ) => Promise<unknown>,
    options: AdminRouteOptions = {},
  ) => {
    return asyncRoute(async (req, res) => {
      const session = await requireSession(req, res);
      if (!session) return;
      try {
        assertRole(options, session.scope, fleetOnly);
        await handler(req, res, session);
      } catch (error) {
        await renderError(req, res, session, error);
      }
    });
  };

  const requireAdminPost = (
    redirectTarget: (req: Request) => string,
    handler: (
      req: Request,
      res: Response,
      session: AdminSession,
      body: Record<string, unknown>,
    ) => Promise<string | void>,
    options: AdminRouteOptions = {},
  ) => {
    return asyncRoute(async (req, res) => {
      const session = await requireSession(req, res);
      if (!session) return;
      const body = (
        req.body && typeof req.body === "object" ? req.body : {}
      ) as Record<string, unknown>;
      const actor = { did: session.did, role: session.scope.role };
      const { path } = req.route as { path: string };
      try {
        const notice = await logAdminAction(res, actor, path, async () => {
          assertRole(options, session.scope, fleetOnly);
          auth.assertSessionCsrf(session, body.csrf);
          return handler(req, res, session, body);
        });
        if (!res.headersSent) {
          redirectWithFlash(
            res,
            redirectTarget(req),
            "notice",
            notice ?? "Changes saved.",
          );
        }
      } catch (error) {
        logRejection(res, error);
        // The page to return to can be closed to this caller as well.
        const mapped = mapAdminHttpError(error);
        const isOutOfScope =
          session.scope.role === "pds-operator" &&
          mapped instanceof HttpError &&
          mapped.error === "Forbidden";
        if (isOutOfScope || !admits(options, session.scope))
          return renderError(req, res, session, error);
        if (!res.headersSent) {
          redirectWithFlash(
            res,
            redirectTarget(req),
            "error",
            errorText(error),
          );
        }
      }
    });
  };

  // --- Login / OAuth callback / Logout ---
  app.get(
    "/admin/login",
    adminLoginRateLimit,
    asyncRoute(async (req, res) => {
      const existing = await auth.readBrowserSession(req);
      if (existing === "no-role") await auth.logout(req, res);
      else if (existing) return res.redirect(303, "/admin");
      const csrf = auth.ensureLoginCsrf(req, res);
      const phaseInfo = await currentPhase();
      const error =
        typeof req.query.error === "string" ? req.query.error : null;
      renderStandalone(
        res,
        "Admin sign in",
        renderAdminLogin({ csrf, error, phase: phaseInfo.phase }).body,
        200,
        "https:",
      );
    }),
  );

  app.post(
    "/admin/login",
    adminLoginRateLimit,
    formParser,
    asyncRoute(async (req, res) => {
      const body = (
        req.body && typeof req.body === "object" ? req.body : {}
      ) as Record<string, unknown>;
      const handle = stringField(body, "handle");
      const phaseInfo = await currentPhase();
      try {
        auth.assertLoginCsrf(req, body.csrf);
        const { redirectUrl } = await auth.beginLogin(handle, res);
        return res.redirect(303, redirectUrl.href);
      } catch (error) {
        logRejection(res, error);
        const csrf = auth.ensureLoginCsrf(req, res);
        return renderStandalone(
          res,
          "Admin sign in",
          renderAdminLogin({
            csrf,
            handle,
            error: errorText(error),
            phase: phaseInfo.phase,
          }).body,
          signInFailureStatus(error),
          "https:",
        );
      }
    }),
  );

  app.get(
    "/admin/oauth/callback",
    adminLoginRateLimit,
    asyncRoute(async (req, res) => {
      const phaseInfo = await currentPhase();
      try {
        const outcome = await auth.completeCallback(req, res);
        if (!outcome.authorized) {
          const csrf = auth.ensureLoginCsrf(req, res);
          return renderStandalone(
            res,
            "Not authorized",
            renderAdminLogin({
              csrf,
              unauthorizedDid: outcome.did,
              unauthorizedHandle: outcome.handle,
              phase: phaseInfo.phase,
            }).body,
            403,
          );
        }
        return res.redirect(303, "/admin");
      } catch (error) {
        logRejection(res, error);
        const csrf = auth.ensureLoginCsrf(req, res);
        return renderStandalone(
          res,
          "Admin sign in",
          renderAdminLogin({
            csrf,
            error: errorText(error),
            phase: phaseInfo.phase,
          }).body,
          signInFailureStatus(error),
          "https:",
        );
      }
    }),
  );

  app.post(
    "/admin/logout",
    adminLoginRateLimit,
    formParser,
    asyncRoute(async (req, res) => {
      const session = await auth.readBrowserSession(req);
      const body = (
        req.body && typeof req.body === "object" ? req.body : {}
      ) as Record<string, unknown>;
      if (session && session !== "no-role") {
        try {
          auth.assertSessionCsrf(session, body.csrf);
        } catch {
          return res.redirect(303, "/admin");
        }
      }
      await auth.logout(req, res);
      return res.redirect(303, "/admin/login");
    }),
  );

  // --- Fleet Overview & New PDS Stage ---
  app.get(
    "/admin",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      if (session.scope.role === "pds-operator")
        return renderShell(req, res, session, {
          title: "Your PDSes · Admin",
          heading: "Your PDSes",
          section: "fleet",
          content: renderOperatorOverview(
            await operations.listPdsHostStatuses(session.scope),
          ).body,
        });
      const [phaseInfo, { hosts }] = await Promise.all([
        currentPhase(),
        operations.listPdsHosts(),
      ]);
      const content = renderFleetOverview({
        phase: phaseInfo.phase,
        generation: phaseInfo.generation,
        hosts,
        csrf: session.csrf,
      }).body;
      await renderShell(req, res, session, {
        title: "PDS Fleet · Admin",
        heading: "PDS Fleet",
        section: "fleet",
        content,
      });
    }, OPEN_TO_OPERATORS),
  );

  app.get(
    "/admin/pds/new",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const suggestedInboundToken = randomBytes(32).toString("base64url");
      const content = renderPdsStageForm({
        csrf: session.csrf,
        suggestedInboundToken,
        trust: operations.getPublicTrust(),
      }).body;
      await renderShell(req, res, session, {
        title: "Add PDS · Admin",
        heading: "Add PDS",
        section: "fleet",
        backHref: "/admin",
        content,
      });
    }),
  );

  app.post(
    "/admin/pds/stage",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/pds/new",
      async (_req, res, _session, body) => {
        const hostId = stringField(body, "hostId");
        const result = await operations.stagePdsHost({
          host: {
            hostId,
            serviceDid: stringField(body, "serviceDid"),
            publicUrl: stringField(body, "publicUrl"),
            internalUrl: stringField(body, "internalUrl"),
            order: intField(body, "order"),
            stagedIncomingMigration: boolField(body, "stagedIncomingMigration"),
          },
          credentials: {
            outboundPassword: stringField(body, "outboundPassword"),
            inboundToken: stringField(body, "inboundToken"),
          },
          expectedRevision: intField(body, "expectedRevision"),
          idempotencyKey: randomUUID(),
        });
        redirectWithFlash(
          res,
          `/admin/pds/${encodeURIComponent(result.staged.hostId)}`,
          "notice",
          `Staged ${result.staged.hostId} revision ${result.staged.revision}.`,
        );
      },
    ),
  );

  // --- Per-PDS Detail & Actions ---
  const DAY_MS = 24 * 60 * 60_000;
  const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  /** What the panel of admin keys shows. `created` was just made: its secret or
   * its Delegations go into the answer to the request that made it, and nowhere
   * else. */
  const adminKeysPanel = async (
    session: AdminSession,
    {
      hostId,
      association,
      lifecycle,
    }: Pick<AdminPdsHostStatus, "hostId" | "association" | "lifecycle">,
    created: CreatedAdminKey | null,
  ) => {
    const { keys } = await operations.listAdminKeys(hostId, callerOf(session));
    const now = Date.now();
    return {
      csrf: session.csrf,
      hostId,
      role: session.scope.role,
      keys,
      now,
      newKey: created && "secret" in created ? created.secret : null,
      newDelegations:
        created && "delegations" in created ? created.delegations : null,
      methods: GATEWAY_METHODS,
      canDelegate: operations.getAdminKeyService().did !== null,
      canCreate: association === "associated" && lifecycle !== "retired",
      maxLabel: MAX_KEY_LABEL,
      firstDay: isoDay(now + DAY_MS),
      lastDay: isoDay(now + MAX_KEY_DAYS * DAY_MS),
    };
  };

  const renderPdsPage = async (
    req: Request,
    res: Response,
    session: AdminSession,
    created: CreatedAdminKey | null = null,
  ) => {
    const hostId = hostParam(req);
    if (session.scope.role === "pds-operator") {
      const { host } = await operations.getPdsHostStatus(hostId, session.scope);
      return renderShell(req, res, session, {
        title: `${hostId} · Admin`,
        heading: hostId,
        section: "fleet",
        backHref: "/admin",
        content: renderPdsOperatorView({
          host,
          adminKeys: await adminKeysPanel(session, host, created),
        }).body,
      });
    }
    const [detail, { hosts }, phaseInfo, { settings }] = await Promise.all([
      operations.getPdsHost(hostId),
      operations.listPdsHosts(),
      currentPhase(),
      operations.getRuntimeSettings(),
    ]);
    const { rotation: keyRotation } =
      detail.host.onboardingMode === "existing-stock"
        ? await operations.getPdsKeyRotation(hostId)
        : { rotation: null };
    const drainTargets = hosts.filter(
      (candidate) =>
        candidate.hostId !== hostId &&
        candidate.association === "associated" &&
        candidate.lifecycle === "enabled",
    );
    const content = renderPdsDetail({
      csrf: session.csrf,
      phase: phaseInfo.phase,
      handleDomains: [
        ...resolveHandleDomains(
          settings.find((entry) => entry.key === HANDLE_DOMAINS_SETTING)?.value,
          handleDomains,
        ),
      ],
      trust: operations.getPublicTrust(),
      host: detail.host,
      staged: detail.staged,
      active: detail.active,
      candidate: detail.candidate,
      unfinished: detail.unfinished,
      outbound: detail.outbound,
      health: detail.health,
      incident: detail.incident,
      attestation: detail.attestation,
      policy: detail.policy,
      policyAction: detail.policyAction,
      drain: detail.drain,
      retention: detail.retention,
      drainTargets,
      importStatus: detail.importStatus,
      keyRotation,
      adminKeys: await adminKeysPanel(session, detail.host, created),
    }).body;
    await renderShell(req, res, session, {
      title: `${detail.host.hostId} · Admin`,
      heading: detail.host.hostId,
      section: "fleet",
      backHref: "/admin",
      content,
    });
  };

  app.get(
    "/admin/pds/:hostId",
    adminPageRateLimit,
    requireAdminPage(
      (req, res, session) => renderPdsPage(req, res, session),
      OPEN_TO_OPERATORS,
    ),
  );

  const hostRedirect = (req: Request) =>
    `/admin/pds/${encodeURIComponent(hostParam(req))}`;

  // Answers with the page itself: a redirect would put the key into a URL.
  app.post(
    "/admin/pds/:hostId/keys/create",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      hostRedirect,
      async (req, res, session, body) => {
        const audienceDid = stringField(body, "audienceDid");
        const preset = stringField(body, "preset");
        const capabilities = [body.capabilities ?? []].flat();
        const created = await operations.createAdminKey(
          {
            hostId: hostParam(req),
            label: stringField(body, "label"),
            ...(preset ? { preset } : {}),
            ...(capabilities.length ? { capabilities } : {}),
            expiresAt: Date.parse(
              `${stringField(body, "expiresOn")}T00:00:00.000Z`,
            ),
            ...(audienceDid ? { audienceDid } : {}),
          },
          callerOf(session),
        );
        try {
          await renderPdsPage(req, res, session, created);
        } catch (error) {
          // The key exists, so this must not read as a refusal of the request.
          logRejection(res, error);
          const [keys, content] =
            "keys" in created
              ? [created.keys, "delegation"]
              : [[created.key], "secret"];
          const ids = keys.map(({ id }) => `<code>${id}</code>`).join(" and ");
          await renderShell(req, res, session, {
            title: "Key created · Admin",
            heading: "Key created",
            section: "fleet",
            content: `<p role="alert">The key ${ids} was created, but Entryway could not show it. Its ${content} cannot be shown again. Revoke this key on the page of the PDS, and create another one.</p><p><a href="${hostRedirect(req)}">Go to the page of the PDS</a></p>`,
            flash: null,
          });
        }
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/pds/:hostId/keys/revoke",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      hostRedirect,
      async (_req, _res, session, body) => {
        await operations.revokeAdminKey(
          { keyId: stringField(body, "keyId") },
          callerOf(session),
        );
        return "Key revoked. It stops at its next request.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/pds/:hostId/stage",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      const credentials: Record<string, string> = {};
      const outboundPassword = stringField(body, "outboundPassword");
      const inboundToken = stringField(body, "inboundToken");
      if (outboundPassword) credentials.outboundPassword = outboundPassword;
      if (inboundToken) credentials.inboundToken = inboundToken;
      const result = await operations.stagePdsHost({
        host: {
          hostId,
          serviceDid: stringField(body, "serviceDid"),
          publicUrl: stringField(body, "publicUrl"),
          internalUrl: stringField(body, "internalUrl"),
          order: intField(body, "order"),
          stagedIncomingMigration: boolField(body, "stagedIncomingMigration"),
        },
        credentials,
        expectedRevision: intField(body, "expectedRevision"),
        idempotencyKey: randomUUID(),
      });
      return `Staged revision ${result.staged.revision} for ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/check",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, res, _session, body) => {
      const hostId = hostParam(req);
      const result = await operations.checkPdsHost({
        hostId,
        expectedRevision: intField(body, "expectedRevision"),
      });
      const last = result.outbound?.last as { reason?: PdsCheckReason } | null;
      if (last?.reason === "ok") {
        return `Outbound check passed for ${hostId}.`;
      }
      const reason = last?.reason ?? "unknown error";
      console.error(
        JSON.stringify({ event: "pds.outbound_check_failed", reason }),
      );
      const help = last?.reason && OUTBOUND_CHECK_HELP[last.reason];
      const detail = help ? ` (${help})` : "";
      redirectWithFlash(
        res,
        hostRedirect(req),
        "error",
        `Outbound check failed: ${reason}${detail}`,
      );
    }),
  );

  app.post(
    "/admin/pds/:hostId/attest",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      const onboardingMode =
        stringField(body, "onboardingMode") || "empty-stock";
      const shared = {
        hostId,
        revision: intField(body, "revision"),
        receiptId: stringField(body, "receiptId"),
        idempotencyKey: randomUUID(),
        manifestApplied: boolField(body, "manifestApplied"),
        callbackCredentialApplied: boolField(body, "callbackCredentialApplied"),
        restartedBeforeCheck: boolField(body, "restartedBeforeCheck"),
      };
      if (onboardingMode === "empty-stock") {
        await operations.attestPdsHost({
          ...shared,
          emptyStock: boolField(body, "emptyStock"),
        });
      } else if (onboardingMode === "existing-stock") {
        await operations.attestPdsHost({
          ...shared,
          onboardingMode: "existing-stock",
          exportDigest: stringField(body, "exportDigest"),
          expectedAccountCount: intField(body, "expectedAccountCount"),
          trustUnconfirmedEmails: boolField(body, "trustUnconfirmedEmails"),
        });
      } else {
        throw new HttpError(400, "InvalidRequest", "Invalid onboarding mode");
      }
      return `Attestation recorded for ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/associate",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.associatePdsHost({
        hostId,
        revision: intField(body, "revision"),
        attestationId: stringField(body, "attestationId"),
        idempotencyKey: randomUUID(),
      });
      return `Associated ${hostId} (placement starts disabled).`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/promote",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      const payload: Record<string, unknown> = {
        hostId,
        revision: intField(body, "revision"),
        receiptId: stringField(body, "receiptId"),
        idempotencyKey: randomUUID(),
        configurationApplied: boolField(body, "configurationApplied"),
        restartedBeforeCheck: boolField(body, "restartedBeforeCheck"),
      };
      if (boolField(body, "modeDeclared")) payload.modeDeclared = true;
      await operations.promotePdsHost(payload);
      return `Promoted revision ${String(payload.revision)} on ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/withdraw",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.withdrawPdsHost({
        hostId,
        revision: intField(body, "revision"),
        commandKey: randomUUID(),
      });
      return `Withdrew candidate successor revision on ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/lifecycle",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      const command = stringField(body, "command");
      const result = (await operations.transitionPdsLifecycle({
        hostId,
        command,
        revision: intField(body, "revision"),
        expectedLifecycleVersion: intField(body, "expectedLifecycleVersion"),
        commandKey: randomUUID(),
      })) as { lifecycle?: string };
      return `Updated ${hostId} lifecycle to ${result.lifecycle ?? command}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/drain-start",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      const targetHostId = stringField(body, "targetHostId");
      await operations.startPdsDrain({
        hostId,
        revision: intField(body, "revision"),
        expectedLifecycleVersion: intField(body, "expectedLifecycleVersion"),
        targetHostId,
        commandKey: randomUUID(),
      });
      return `Started draining ${hostId} to ${targetHostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/drain-cancel",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.cancelPdsDrain({
        hostId,
        drainId: stringField(body, "drainId"),
        expectedVersion: intField(body, "expectedVersion"),
      });
      return `Cancelled active drain on ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/release-retention",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.releasePdsRetention({
        hostId,
        expectedLifecycleVersion: intField(body, "expectedLifecycleVersion"),
        expectedObligations: {
          retainedSources: intField(body, "retainedSources"),
          reservedKeys: intField(body, "reservedKeys"),
          deletedAccounts: intField(body, "deletedAccounts"),
        },
        acknowledgements: {
          returnNoLongerPossible: boolField(body, "returnNoLongerPossible"),
          operatorOwnsPdsDataAndBackups: boolField(
            body,
            "operatorOwnsPdsDataAndBackups",
          ),
          spacesDataNotCarried: boolField(body, "spacesDataNotCarried"),
        },
        commandKey: randomUUID(),
      });
      return `Recorded retention release for ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/policy",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.transitionPdsPolicy({
        hostId,
        revision: intField(body, "revision"),
        expectedGeneration: intField(body, "expectedGeneration"),
        fingerprint: stringField(body, "fingerprint"),
      });
      return `Advanced outbound verifier policy for ${hostId}.`;
    }),
  );

  app.get(
    "/admin/pds/:hostId/key-rotation.csv",
    adminPageRateLimit,
    requireAdminPage(async (req, res) => {
      const hostId = hostParam(req);
      const rows = await operations.listPdsKeyRotationExceptions(hostId);
      // Every value is a DID or a stable code, so nothing needs quoting.
      const lines = rows.map((row) =>
        [row.did, row.state, row.reason ?? "", row.lastError ?? ""].join(","),
      );
      res
        .status(200)
        .type("text/csv; charset=utf-8")
        .set("Cache-Control", "no-store")
        .set(
          "Content-Disposition",
          `attachment; filename="${hostId}-key-rotation.csv"`,
        )
        .send(`${["did,state,reason,last_error", ...lines].join("\n")}\n`);
    }),
  );

  app.post(
    "/admin/pds/:hostId/rotation-key",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, session, body) => {
      const hostId = hostParam(req);
      await operations.setPdsRotationKey(
        { hostId, keyRef: stringField(body, "keyRef") },
        session.did,
      );
      return `Stored the rotation key for ${hostId}. Remove the key file (or the PDS_ROTATION_KEYS variable) from every node. Entryway deletes only its own encrypted copy, when rotation completes.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/rotation-key-discard",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, session) => {
      const hostId = hostParam(req);
      await operations.discardPdsRotationKey({ hostId }, session.did);
      return `Discarded the rotation key for ${hostId}.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/reauthorize",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.reauthorizePdsHost({
        hostId,
        revision: intField(body, "revision"),
        policyGeneration: intField(body, "policyGeneration"),
        receiptId: stringField(body, "receiptId"),
        idempotencyKey: randomUUID(),
      });
      return `Reauthorized ${hostId} under the new verifier policy.`;
    }),
  );

  app.post(
    "/admin/pds/:hostId/revoke-callback",
    adminPageRateLimit,
    formParser,
    requireAdminPost(hostRedirect, async (req, _res, _session, body) => {
      const hostId = hostParam(req);
      await operations.revokePdsCallback({
        hostId,
        revision: intField(body, "revision"),
      });
      return `Revoked inbound callback token for ${hostId}.`;
    }),
  );

  // --- Authority & Keyring ---
  app.get(
    "/admin/authority",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const [phaseInfo, keyring, { hosts }] = await Promise.all([
        currentPhase(),
        operations.getKeyringStatus(),
        operations.listPdsHosts(),
      ]);
      const associatedCount = hosts.filter(
        (host) => host.association === "associated",
      ).length;
      const content = renderAuthorityPage({
        csrf: session.csrf,
        phase: phaseInfo.phase,
        generation: phaseInfo.generation,
        trust: operations.getPublicTrust(),
        keyring,
        associatedCount,
      }).body;
      await renderShell(req, res, session, {
        title: "Authority & Keyring · Admin",
        heading: "Authority & Keyring",
        section: "authority",
        content,
      });
    }),
  );

  app.post(
    "/admin/authority/activate",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/authority",
      async (_req, _res, _session, body) => {
        await operations.activateAuthority({
          expectedGeneration: intField(body, "expectedGeneration"),
          commandKey: randomUUID(),
        });
        return "Authority activated to registry-serving. Restart Entryway nodes to begin serving account and OAuth traffic.";
      },
    ),
  );

  app.post(
    "/admin/authority/rewrap",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/authority",
      async (_req, _res, _session, body) => {
        const activeKeyId = stringField(body, "activeKeyId");
        const result = (await operations.rewrapKeyring({ activeKeyId })) as {
          rewrapped?: number;
          alreadyCurrent?: number;
        };
        return `Keyring rewrap complete (${result.rewrapped ?? 0} rewrapped, ${result.alreadyCurrent ?? 0} already current).`;
      },
    ),
  );

  // --- Accounts ---
  app.get(
    "/admin/accounts",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const text = (name: string) => {
        const value = req.query[name];
        return typeof value === "string" ? value.trim().slice(0, 320) : "";
      };
      // What the form shows again; the operation reads the raw values.
      const filters = {
        q: text("q"),
        hostId: text("hostId"),
        status: text("status"),
        attention: text("attention"),
        emailConfirmed: text("emailConfirmed"),
      };
      let listed: Awaited<ReturnType<AdminOperations["listAccounts"]>> = {
        accounts: [],
      };
      let refusal: string | null = null;
      try {
        const { q, hostId, status, attention, emailConfirmed, cursor } =
          req.query;
        listed = await operations.listAccounts(
          { q, hostId, status, attention, emailConfirmed, cursor },
          session.scope,
        );
      } catch (error) {
        const mapped = mapAdminHttpError(error);
        if (!(mapped instanceof HttpError) || mapped.status !== 400)
          throw error;
        refusal = mapped.message;
      }
      const hostIds = await operations.listHostIds(session.scope);
      if (filters.hostId && !hostIds.includes(filters.hostId))
        hostIds.push(filters.hostId);
      const next = new URLSearchParams(
        Object.entries(filters).filter(([, value]) => value),
      );
      if (listed.cursor) next.set("cursor", listed.cursor);
      const content = renderAccountsPage({
        filters,
        hostIds,
        statuses: ACCOUNT_STATUSES,
        attentionKinds: ACCOUNT_ATTENTION,
        accounts: listed.accounts,
        nextHref: listed.cursor ? `/admin/accounts?${next.toString()}` : null,
        error: refusal,
      }).body;
      await renderShell(req, res, session, {
        title: "Accounts · Admin",
        heading: "Accounts",
        section: "accounts",
        content,
        status: refusal === null ? 200 : 400,
      });
    }, OPEN_TO_OPERATORS),
  );

  app.get(
    "/admin/accounts/:did",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const account = await operations.getAccount(
        req.params.did,
        session.scope,
        { resilientDiagnostics: true },
      );
      const content = renderAccountDetail({
        csrf: session.csrf,
        keepsSignIn: keepsSignIn(session),
        protectedChangeRefusal: await operations.protectedChangeRefusal(
          account.did,
          session.scope,
        ),
        account,
        confirmation: accountConfirmation(account),
        actionsAvailable: operations.accountActionsAvailable,
        isActivated: (await currentPhase()).phase === "registry-serving",
        // Made with the page, so a form that is sent twice names one move.
        newTransferId: randomUUID(),
      }).body;
      await renderShell(req, res, session, {
        title: `${account.handle} · Admin`,
        heading: account.handle,
        section: "accounts",
        content,
        backHref: "/admin/accounts",
        backLabel: "Accounts",
      });
    }, OPEN_TO_OPERATORS),
  );

  // Only a valid DID is put into the redirect.
  const accountPage = (req: Request): string => {
    const did = stringField((req.body ?? {}) as Record<string, unknown>, "did");
    return isValidDid(did)
      ? `/admin/accounts/${encodeURIComponent(did)}`
      : "/admin/accounts";
  };

  /** The account a form names, which its checked box must name as well. */
  const checkedTarget = (body: Record<string, unknown>): string => {
    const did = stringField(body, "did");
    if (stringField(body, "target") !== did)
      throw new HttpError(
        400,
        "InvalidRequest",
        "Check the box that names the account to confirm.",
      );
    return did;
  };

  app.post(
    "/admin/accounts/takedown",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = checkedTarget(body);
        const ref = stringField(body, "ref");
        const applied = stringField(body, "applied") === "true";
        const result = await operations.setAccountTakedown(
          {
            did,
            applied,
            ...(applied && ref ? { ref } : {}),
          },
          callerOf(session),
        );
        if (!result.confirmed)
          return "The change is in force at Entryway. The PDS has not confirmed it yet; Entryway keeps trying.";
        return applied ? "Account taken down." : "Takedown reversed.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/status",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = checkedTarget(body);
        const status = stringField(body, "status");
        const { changed } = await operations.setAccountStatus(
          { did, status },
          callerOf(session),
        );
        if (status !== "deactivated")
          return changed
            ? "Account reactivated."
            : "The account was already active. Nothing was changed.";
        if (keepsSignIn(session))
          return changed
            ? "Account deactivated. Its sessions were ended, but not the browser sign-in at Entryway itself."
            : 'The account was already deactivated. Nothing was changed. To end sessions of the account made since, use "Revoke all sessions".';
        return changed
          ? "Account deactivated. Its sessions were ended."
          : 'The account was already deactivated. Nothing was changed. To end sign-ins made since, use "Revoke all sessions".';
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/sessions",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = checkedTarget(body);
        await operations.revokeAccountSessions({ did }, callerOf(session));
        return keepsSignIn(session)
          ? "The sessions of the account ended, but not the browser sign-in at Entryway itself. The main password and app passwords still work."
          : "Sessions ended. The main password and app passwords still work.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/email",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = stringField(body, "did");
        await operations.confirmAccountTarget(
          did,
          stringField(body, "confirm"),
          session.scope,
        );
        await operations.updateAccountEmail(
          { did, email: stringField(body, "email") },
          callerOf(session),
        );
        return "Email changed. The address is unconfirmed, and the password, app passwords and sessions were removed.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  // 16,000 characters of content can take nine bytes each when form-encoded.
  const mailFormParser = express.urlencoded({
    extended: false,
    limit: "160kb",
  });
  app.post(
    "/admin/accounts/mail",
    adminPageRateLimit,
    mailFormParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = checkedTarget(body);
        const subject = stringField(body, "subject");
        const { sent } = await operations.sendAccountEmail(
          {
            did,
            // A browser posts each line break as two characters but counts one
            // towards the field's limit.
            content: stringField(body, "content").replaceAll("\r\n", "\n"),
            ...(subject ? { subject } : {}),
          },
          callerOf(session),
        );
        return sent
          ? "Mail sent."
          : "Delivery was not confirmed. Check the mail service before sending it again.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/delete",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = stringField(body, "did");
        await operations.confirmAccountTarget(
          did,
          stringField(body, "confirm"),
          session.scope,
        );
        await operations.deleteAccount({ did }, callerOf(session));
        return "Account deleted.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/move",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = stringField(body, "did");
        await operations.confirmAccountTarget(
          did,
          stringField(body, "confirm"),
          session.scope,
        );
        const { targetHostId } = await operations.moveAccount(
          {
            did,
            targetHostId: stringField(body, "targetHostId"),
            transferId: stringField(body, "transferId"),
          },
          callerOf(session),
        );
        return `Account moved to ${targetHostId}.`;
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/move/cancel",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const did = checkedTarget(body);
        const { status } = await operations.cancelAccountMove(
          { did, transferId: stringField(body, "transferId") },
          callerOf(session),
        );
        return status === "abandoned"
          ? "Move cancelled."
          : "The move was not cancelled. It has started or ended, or Entryway is working on it now, or the outcome of a request to the destination is unknown. This page shows the phase, and the form to authorize the recovery of such a request.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/accounts/recovery",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      accountPage,
      async (_req, _res, session, body) => {
        const text = (name: string) => stringField(body, name);
        const previousId = text("previousAuthorizationId");
        await operations.authorizeAccountRecovery(
          {
            did: checkedTarget(body),
            resource: text("resource"),
            operationId: text("operationId"),
            externalAttemptId: text("externalAttemptId"),
            executionAttemptId: text("executionAttemptId"),
            target: text("attemptTarget"),
            dispatcherIsolationReference: text("dispatcherIsolationReference"),
            upstreamDrainReference: text("upstreamDrainReference"),
            action: text("action"),
            ...(previousId
              ? {
                  previousAuthorization: {
                    id: previousId,
                    version: intField(body, "previousAuthorizationVersion"),
                  },
                }
              : {}),
          },
          callerOf(session),
        );
        return "Recovery authorized. Retry the saved operation.";
      },
      OPEN_TO_OPERATORS,
    ),
  );

  // --- Invite codes ---
  // An unused code is a secret: it is posted and shown in the list, and never
  // part of a notice or a redirect, which are URLs.
  app.get(
    "/admin/invites",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const available = operations.invitesAvailable;
      const { hostId, cursor } = req.query;
      const listed = available
        ? await operations.listInviteCodes(
            { hostId, cursor },
            callerOf(session),
          )
        : { codes: [] };
      const filter = typeof hostId === "string" ? hostId : "";
      const hostIds = await operations.listHostIds(session.scope);
      const next = new URLSearchParams({
        ...(filter ? { hostId: filter } : {}),
        cursor: listed.cursor ?? "",
      });
      const content = renderInvitesPage({
        csrf: session.csrf,
        role: session.scope.role,
        available,
        isActivated: (await currentPhase()).phase === "registry-serving",
        required: options.inviteCodeRequired,
        filter,
        hostIds:
          !filter || hostIds.includes(filter) ? hostIds : [...hostIds, filter],
        bindableHostIds: await operations.listInviteHostIds(session.scope),
        codes: listed.codes,
        nextHref: listed.cursor ? `/admin/invites?${next.toString()}` : null,
      }).body;
      await renderShell(req, res, session, {
        title: "Invites · Admin",
        heading: "Invites",
        section: "invites",
        content,
      });
    }, OPEN_TO_OPERATORS),
  );

  app.post(
    "/admin/invites/create",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/invites",
      async (_req, _res, session, body) => {
        const hostId = stringField(body, "hostId");
        const account = stringField(body, "forAccount");
        const { codes } = await operations.createInviteCodes(
          {
            codeCount: intField(body, "codeCount"),
            useCount: intField(body, "useCount"),
            ...(hostId ? { hostId } : {}),
            ...(account ? { forAccounts: [account] } : {}),
          },
          callerOf(session),
        );
        const count = codes.reduce((sum, item) => sum + item.codes.length, 0);
        return count === 1 ? "1 code created." : `${count} codes created.`;
      },
      OPEN_TO_OPERATORS,
    ),
  );

  app.post(
    "/admin/invites/disable",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/invites",
      async (_req, _res, session, body) => {
        await operations.disableInviteCodes(
          { codes: [stringField(body, "code")] },
          callerOf(session),
        );
        // A code of another PDS is passed over, and the answer must not tell.
        const subject =
          session.scope.role === "pds-operator"
            ? "A code for one of your PDSes"
            : "The code";
        return `${subject} can no longer start a sign-up. A sign-up that already started with it can still finish.`;
      },
      OPEN_TO_OPERATORS,
    ),
  );

  // --- Administrator Roster ---
  app.get(
    "/admin/admins",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const { admins } = await operations.listAdmins();
      const content = renderAdminsPage({
        csrf: session.csrf,
        currentAdminDid: session.did,
        admins,
      }).body;
      await renderShell(req, res, session, {
        title: "Administrators · Admin",
        heading: "Administrators",
        section: "admins",
        content,
      });
    }),
  );

  app.post(
    "/admin/admins/resolve",
    adminPageRateLimit,
    formParser,
    requireAdminPage(async (req, res, session) => {
      const body = (
        req.body && typeof req.body === "object" ? req.body : {}
      ) as Record<string, unknown>;
      auth.assertSessionCsrf(session, body.csrf);
      const identifier = stringField(body, "identifier");
      const { admins } = await operations.listAdmins();
      try {
        const lookupPreview = await operations.resolveAtprotoHandle(identifier);
        const content = renderAdminsPage({
          csrf: session.csrf,
          currentAdminDid: session.did,
          admins,
          lookupPreview,
        }).body;
        await renderShell(req, res, session, {
          title: "Administrators · Admin",
          heading: "Administrators",
          section: "admins",
          content,
          flash: null,
        });
      } catch (error) {
        redirectWithFlash(res, "/admin/admins", "error", errorText(error));
      }
    }),
  );

  app.post(
    "/admin/admins/add",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/admins",
      async (_req, _res, session, body) => {
        const explicitDid = stringField(body, "did");
        const identifier = explicitDid || stringField(body, "identifier");
        const payload = identifier.startsWith("did:")
          ? { did: identifier }
          : { handle: identifier };
        const result = await operations.addAdmin(payload, session.did);
        const handleSuffix = result.resolvedHandle
          ? ` (${result.resolvedHandle})`
          : "";
        return `Added administrator ${result.admin.did}${handleSuffix}.`;
      },
    ),
  );

  app.post(
    "/admin/admins/remove",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/admins",
      async (req, res, session, body) => {
        const did = stringField(body, "did");
        await operations.removeAdmin({ did }, session.did);
        if (did === session.did) {
          await auth.logout(req, res);
          res.redirect(303, "/admin/login");
          return;
        }
        return `Removed administrator ${did}.`;
      },
    ),
  );

  // --- Operator groups ---
  // A name or a description is never part of a notice, which is a URL.
  const groupLimits = {
    maxName: MAX_GROUP_NAME,
    maxDescription: MAX_GROUP_DESCRIPTION,
  };

  app.get(
    "/admin/operators",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const { groups } = await operations.listOperatorGroups();
      const content = renderOperatorGroupsPage({
        csrf: session.csrf,
        groups,
        limits: groupLimits,
      }).body;
      await renderShell(req, res, session, {
        title: "Operator Groups · Admin",
        heading: "Operator Groups",
        section: "operators",
        content,
      });
    }),
  );

  const renderGroup = async (
    req: Request,
    res: Response,
    session: AdminSession,
    memberPreview: { did: string; handle: string | null } | null = null,
  ) => {
    const { group } = await operations.getOperatorGroup(groupParam(req));
    const granted = new Set(group.hosts.map((host) => host.hostId));
    const content = renderOperatorGroupDetail({
      csrf: session.csrf,
      group,
      grantableHostIds: (await operations.listHostIds(session.scope)).filter(
        (hostId) => !granted.has(hostId),
      ),
      memberPreview,
      limits: groupLimits,
    }).body;
    await renderShell(req, res, session, {
      title: `${group.name} · Admin`,
      heading: group.name,
      section: "operators",
      backHref: "/admin/operators",
      backLabel: "Operator Groups",
      content,
    });
  };

  app.get(
    "/admin/operators/:groupId",
    adminPageRateLimit,
    requireAdminPage((req, res, session) => renderGroup(req, res, session)),
  );

  app.post(
    "/admin/operators/create",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/operators",
      async (_req, res, session, body) => {
        const { group } = await operations.createOperatorGroup(
          {
            name: stringField(body, "name"),
            description: stringField(body, "description"),
          },
          session.did,
        );
        redirectWithFlash(res, groupPath(group.id), "notice", "Group created.");
      },
    ),
  );

  const groupPost = (
    action: string,
    handler: Parameters<typeof requireAdminPost>[1],
  ) =>
    app.post(
      `/admin/operators/:groupId/${action}`,
      adminPageRateLimit,
      formParser,
      requireAdminPost((req) => groupPath(groupParam(req)), handler),
    );

  groupPost("update", async (req, _res, _session, body) => {
    await operations.updateOperatorGroup({
      groupId: groupParam(req),
      name: stringField(body, "name"),
      description: stringField(body, "description"),
    });
    return "Group changed.";
  });

  groupPost("delete", async (req, res, session, body) => {
    const groupId = groupParam(req);
    if (stringField(body, "target") !== groupId)
      throw new HttpError(
        400,
        "InvalidRequest",
        "Check the box that names the group to confirm.",
      );
    await operations.deleteOperatorGroup({ groupId }, session.did);
    redirectWithFlash(res, "/admin/operators", "notice", "Group deleted.");
  });

  app.post(
    "/admin/operators/:groupId/members/resolve",
    adminPageRateLimit,
    formParser,
    requireAdminPage(async (req, res, session) => {
      const body = (
        req.body && typeof req.body === "object" ? req.body : {}
      ) as Record<string, unknown>;
      auth.assertSessionCsrf(session, body.csrf);
      const identifier = stringField(body, "identifier");
      let preview: { did: string; handle: string | null };
      try {
        if (!identifier.startsWith("did:"))
          preview = await operations.resolveAtprotoHandle(identifier);
        else if (isValidDid(identifier))
          preview = { did: identifier, handle: null };
        else throw new HttpError(400, "InvalidRequest", "Provide a valid DID");
      } catch (error) {
        logRejection(res, error);
        return redirectWithFlash(
          res,
          groupPath(groupParam(req)),
          "error",
          errorText(error),
        );
      }
      await renderGroup(req, res, session, preview);
    }),
  );

  groupPost("members/add", async (req, _res, session, body) => {
    await operations.addOperatorGroupMember(
      { groupId: groupParam(req), did: stringField(body, "did") },
      session.did,
    );
    return "Member added.";
  });

  groupPost("members/remove", async (req, _res, session, body) => {
    await operations.removeOperatorGroupMember(
      { groupId: groupParam(req), did: stringField(body, "did") },
      session.did,
    );
    return "Member removed.";
  });

  groupPost("grants/add", async (req, _res, session, body) => {
    await operations.grantOperatorGroupPds(
      { groupId: groupParam(req), hostId: stringField(body, "hostId") },
      session.did,
    );
    return "PDS granted to the group.";
  });

  groupPost("grants/remove", async (req, _res, session, body) => {
    await operations.revokeOperatorGroupPds(
      { groupId: groupParam(req), hostId: stringField(body, "hostId") },
      session.did,
    );
    return "PDS grant revoked.";
  });

  // Trusted OAuth clients & runtime settings
  app.get(
    "/admin/clients",
    adminPageRateLimit,
    requireAdminPage(async (req, res, session) => {
      const [{ clients }, { settings, resendWebhook }] = await Promise.all([
        operations.listTrustedClients(),
        operations.getRuntimeSettings(),
      ]);
      const allowedDomainsEntry = settings.find(
        (entry) => entry.key === "emailTemplateAllowedDomains",
      );
      const emailTemplateAllowedDomains = Array.isArray(
        allowedDomainsEntry?.value,
      )
        ? allowedDomainsEntry.value.filter(
            (item): item is string => typeof item === "string",
          )
        : [];
      const previewEntry = settings.find(
        (entry) => entry.key === "previewRoutesEnabled",
      );
      const previewRoutesEnabled = previewEntry?.value === true;
      const handleModeValue = settings.find(
        (entry) => entry.key === "defaultHandleMode",
      )?.value;
      const defaultHandleMode = isHandleMode(handleModeValue)
        ? handleModeValue
        : DEFAULT_HANDLE_MODE;
      const storedHandleDomains = settings.find(
        (entry) => entry.key === HANDLE_DOMAINS_SETTING,
      )?.value;
      const storedReservedHandles = settings.find(
        (entry) => entry.key === RESERVED_HANDLES_SETTING,
      )?.value;
      const otpPolicy = resolveOtpPolicy(
        Object.fromEntries(settings.map(({ key, value }) => [key, value])),
      );
      const content = renderClientsSettingsPage({
        csrf: session.csrf,
        clients,
        settings,
        emailTemplateAllowedDomains,
        previewRoutesEnabled,
        resendWebhook,
        handleModes: VALID_HANDLE_MODES,
        defaultHandleMode,
        handleDomains: [
          ...resolveHandleDomains(storedHandleDomains, handleDomains),
        ],
        configuredHandleDomains: handleDomains,
        handleDomainsStored: isHandleDomains(storedHandleDomains),
        reservedHandles: [...resolveReservedHandles(storedReservedHandles)],
        otpLength: otpPolicy.length,
        otpCharset: otpPolicy.charset,
        termsOfServiceUrl: storedLegalLink(
          settings.find((entry) => entry.key === TERMS_OF_SERVICE_URL)?.value,
        ),
        privacyPolicyUrl: storedLegalLink(
          settings.find((entry) => entry.key === PRIVACY_POLICY_URL)?.value,
        ),
      }).body;
      await renderShell(req, res, session, {
        title: "Clients & Settings · Admin",
        heading: "Clients & Settings",
        section: "clients",
        content,
      });
    }),
  );

  app.post(
    "/admin/clients/add",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const clientId = stringField(body, "clientId");
        const { client } = await operations.addTrustedClient(
          { clientId },
          session.did,
        );
        return `Whitelisted OAuth client ${client.clientId}.`;
      },
    ),
  );

  app.post(
    "/admin/clients/remove",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, _session, body) => {
        const clientId = stringField(body, "clientId");
        await operations.removeTrustedClient({ clientId });
        return `Removed whitelisted OAuth client ${clientId}.`;
      },
    ),
  );

  app.post(
    "/admin/clients/email-domains",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const raw = stringField(body, "domains");
        const domains = raw
          ? raw
              .split(/[\s,]+/)
              .map((item) => item.trim().toLowerCase())
              .filter(Boolean)
          : [];
        for (const host of domains) {
          if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith("."))
            throw new HttpError(
              400,
              "InvalidRequest",
              `Invalid hostname: ${host}`,
            );
        }
        await operations.updateRuntimeSettings(
          { settings: { emailTemplateAllowedDomains: domains } },
          session.did,
        );
        return domains.length
          ? `Updated allowed email template domains (${domains.length}).`
          : "Cleared allowed email template domain restriction.";
      },
    ),
  );

  app.post(
    "/admin/clients/handle-domains",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const domains = parseHandleDomains(stringField(body, "domains"));
        if (!domains.length) {
          await operations.updateRuntimeSettings(
            { settings: { [HANDLE_DOMAINS_SETTING]: null } },
            session.did,
          );
          return "Handle domains reset to the configured default.";
        }
        if (!isHandleDomains(domains))
          throw new HttpError(
            400,
            "InvalidRequest",
            "Enter one to 20 domains such as .users.example.org",
          );
        await operations.updateRuntimeSettings(
          { settings: { [HANDLE_DOMAINS_SETTING]: domains } },
          session.did,
        );
        return `Updated handle domains (${domains.length}). The first is the default for new accounts.`;
      },
    ),
  );

  app.post(
    "/admin/clients/reserved-handles",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const names = parseReservedHandles(stringField(body, "names"));
        if (!names.length) {
          await operations.updateRuntimeSettings(
            { settings: { [RESERVED_HANDLES_SETTING]: null } },
            session.did,
          );
          return "Reserved handles reset to the default.";
        }
        if (!isReservedHandles(names))
          throw new HttpError(
            400,
            "InvalidRequest",
            "Enter up to 500 names of letters, digits and hyphens, such as admin",
          );
        await operations.updateRuntimeSettings(
          { settings: { [RESERVED_HANDLES_SETTING]: names } },
          session.did,
        );
        return `Updated reserved handles (${names.length}).`;
      },
    ),
  );

  app.post(
    "/admin/clients/handle-mode",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const mode = stringField(body, "mode");
        await operations.updateRuntimeSettings(
          { settings: { defaultHandleMode: mode } },
          session.did,
        );
        return `Set the default signup handle mode to ${mode}.`;
      },
    ),
  );

  app.post(
    "/admin/clients/preview-routes",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const enabled = boolField(body, "enabled");
        await operations.updateRuntimeSettings(
          { settings: { previewRoutesEnabled: enabled } },
          session.did,
        );
        return enabled
          ? "Enabled branding and email preview routes."
          : "Disabled branding and email preview routes.";
      },
    ),
  );

  app.post(
    "/admin/clients/resend-webhook",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const enabled = boolField(body, "enabled");
        const secret = stringField(body, "secret");
        const result = await operations.setResendWebhook(
          { enabled, ...(secret ? { secret } : {}) },
          session.did,
        );
        if (!result.configured)
          return "No Resend webhook signing secret is stored; nothing changed.";
        const saved = secret ? "Saved the signing secret. " : "";
        return `${saved}Resend webhook logging is ${result.enabled ? "enabled" : "disabled"}.`;
      },
    ),
  );

  app.post(
    "/admin/clients/legal-links",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const { settings, notice } = readLegalLinkForm({
          [TERMS_OF_SERVICE_URL]: stringField(body, TERMS_OF_SERVICE_URL),
          [PRIVACY_POLICY_URL]: stringField(body, PRIVACY_POLICY_URL),
        });
        await operations.updateRuntimeSettings({ settings }, session.did);
        return notice;
      },
    ),
  );

  app.post(
    "/admin/clients/otp-policy",
    adminPageRateLimit,
    formParser,
    requireAdminPost(
      () => "/admin/clients",
      async (_req, _res, session, body) => {
        const otpLength = intField(body, "otpLength");
        const otpCharset = stringField(body, "otpCharset");
        await operations.updateRuntimeSettings(
          { settings: { otpLength, otpCharset } },
          session.did,
        );
        return `Updated sign-in code policy (${otpLength} ${otpCharset} characters).`;
      },
    ),
  );
}

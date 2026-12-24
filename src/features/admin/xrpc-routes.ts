import express from "express";
import type {
  Express,
  Request,
  RequestHandler,
  Response,
  NextFunction,
} from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "../../http/http-error.mjs";
import { adminActionEvent } from "../../logging/admin-action-event.js";
import { requestFailureEvent } from "../../logging/request-event.js";
import type { AdminActor, AdminAuthority } from "../../accounts/admin-audit.js";
import type { GatewayMethod } from "../../http/admin-gateway-commands.js";
import { ADMIN_MESSAGE_BODY_LIMIT } from "../../mail/admin-message.mjs";
import {
  ADMIN_SESSION_COOKIE,
  OPEN_TO_OPERATORS,
  assertRole,
  parseCookies,
  type AdminPrincipal,
  type AdminRouteOptions,
} from "./auth.js";
import { mapAdminHttpError, type createAdminOperations } from "./operations.js";
import type { AdminCaller } from "./types.js";

const NSID_PREFIX = "/xrpc/org.hypercerts.entryway.admin.";

/** The delegated admin keys, as the stock methods take them. */
export interface AdminKeyAccess {
  /** Stops an address that sent many refused keys. */
  limit: RequestHandler;
  /** Null for a request without a key. Refuses one with a key that is not
   * valid. */
  authenticate(
    req: Request,
    method: GatewayMethod,
  ): Promise<{
    authority: AdminAuthority;
    /** Refuses a key that does not allow the request. */
    assertCovers(): void;
  } | null>;
}

type Payload = Record<string, unknown>;

interface ProcedureOptions extends AdminRouteOptions {
  /** Another parser than the one for short bodies. */
  parseBody?: RequestHandler;
  /** Opens the procedure to delegated keys that cover `method`. Without it the
   * procedure takes no key. */
  forKeys?: {
    method: GatewayMethod;
    change: (body: Payload, authority: AdminAuthority) => Promise<unknown>;
  };
}

/** A change that a caller asks for, before it is known to be allowed. */
interface RequestedChange {
  actor: AdminActor;
  assertAllowed: () => void;
  make: (body: Payload) => Promise<unknown>;
}

type AdminOperations = ReturnType<typeof createAdminOperations>;

/** Runs a change and logs who made it and how it ended. */
export async function logAdminAction<T>(
  res: Response,
  { did, role, keyId }: AdminActor,
  action: string,
  change: () => Promise<T>,
): Promise<T> {
  const operationId: unknown = res.locals.operationId;
  const log = (outcome: string) =>
    console.info(
      JSON.stringify(
        adminActionEvent({
          action,
          actorDid: did,
          actorRole: role,
          ...(keyId === undefined ? {} : { keyId }),
          operationId: typeof operationId === "string" ? operationId : "",
          outcome,
        }),
      ),
    );
  let result: T;
  try {
    result = await change();
  } catch (error) {
    const mapped = mapAdminHttpError(error);
    log(mapped instanceof HttpError ? mapped.error : "RequestFailed");
    throw error;
  }
  log("ok");
  return result;
}

const FLEET_ONLY = "This method is for fleet administrators";

function safeDiagnostics(
  value: unknown,
): Array<{ did: string | null; code: string; index?: number }> | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      !("did" in item) ||
      !("code" in item) ||
      (typeof item.did !== "string" && item.did !== null) ||
      typeof item.code !== "string"
    )
      return [];
    const diagnostic: { did: string | null; code: string; index?: number } = {
      did: item.did,
      code: item.code,
    };
    if ("index" in item && Number.isSafeInteger(item.index))
      diagnostic.index = item.index as number;
    return [diagnostic];
  });
}

function sendImportConflictError(res: Response, mapped: unknown): boolean {
  if (!(mapped instanceof HttpError) || mapped.status !== 409) return false;
  const extras = mapped as HttpError & {
    mismatches?: unknown;
    conflicts?: unknown;
  };
  const mismatches = safeDiagnostics(extras.mismatches);
  const conflicts = safeDiagnostics(extras.conflicts);
  if (mismatches === undefined && conflicts === undefined) return false;
  const operationId =
    typeof res.locals.operationId === "string" ? res.locals.operationId : "";
  const failure = requestFailureEvent(mapped.status, mapped, operationId);
  console.error(JSON.stringify(failure));
  res.set("Cache-Control", "no-store");
  res.status(mapped.status).json({
    error: mapped.error,
    message: mapped.message,
    ...(mismatches !== undefined ? { mismatches } : {}),
    ...(conflicts !== undefined ? { conflicts } : {}),
  });
  return true;
}

export function mountAdminXrpcRoutes(options: {
  app: Express;
  operations: AdminOperations;
  authenticateXrpc: (req: Request) => Promise<AdminPrincipal>;
  assertCsrf: (req: Request, principal: AdminPrincipal) => void;
  /** Left out on a node that does not serve accounts. */
  adminKeyAccess?: AdminKeyAccess;
}): void {
  const { app, operations, authenticateXrpc, assertCsrf, adminKeyAccess } =
    options;

  const jsonParser = (limit: string | number) => {
    const jsonBody = express.json({ limit });
    return (req: Request, res: Response, next: NextFunction) => {
      jsonBody(req, res, (error: unknown) => {
        if (
          error &&
          typeof error === "object" &&
          "type" in error &&
          error.type === "entity.parse.failed"
        )
          return next(
            new HttpError(400, "InvalidRequest", "Invalid JSON request body"),
          );
        return next(error);
      });
    };
  };
  const parseJsonBody = jsonParser("64kb");
  const parseMailBody = jsonParser(ADMIN_MESSAGE_BODY_LIMIT);

  const adminXrpcRateLimit = rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, _res, next) =>
      next(
        new HttpError(
          429,
          "RateLimitExceeded",
          "Too many admin requests; try again later",
        ),
      ),
  });

  const query = (
    method: string,
    handler: (req: Request, principal: AdminPrincipal) => Promise<unknown>,
    options: AdminRouteOptions = {},
  ) => {
    app.get(
      `${NSID_PREFIX}${method}`,
      adminXrpcRateLimit,
      async (req, res, next) => {
        try {
          const principal = await authenticateXrpc(req);
          res.set("Cache-Control", "no-store");
          assertRole(options, principal, FLEET_ONLY);
          res.json((await handler(req, principal)) ?? {});
        } catch (error) {
          const mapped = mapAdminHttpError(error);
          if (!sendImportConflictError(res, mapped)) {
            next(mapped);
          }
        }
      },
    );
  };

  /** The change as one by a delegated key, or null for a request without one.
   * A console session in the browser counts before a key. */
  const changeByKey = async (
    req: Request,
    { method, change }: NonNullable<ProcedureOptions["forKeys"]>,
  ): Promise<RequestedChange | null> => {
    if (parseCookies(req.headers.cookie).has(ADMIN_SESSION_COOKIE)) return null;
    const key = await adminKeyAccess?.authenticate(req, method);
    return key
      ? {
          actor: key.authority.actor,
          assertAllowed: () => key.assertCovers(),
          make: (body) => change(body, key.authority),
        }
      : null;
  };

  const procedure = (
    method: string,
    handler: (body: Payload, principal: AdminPrincipal) => Promise<unknown>,
    options: ProcedureOptions = {},
  ) => {
    const { forKeys } = options;
    const changeByAdministrator = async (
      req: Request,
    ): Promise<RequestedChange> => {
      const principal = await authenticateXrpc(req);
      return {
        actor: principal,
        assertAllowed() {
          assertRole(options, principal, FLEET_ONLY);
          assertCsrf(req, principal);
        },
        make: (body) => handler(body, principal),
      };
    };
    app.post(
      `${NSID_PREFIX}${method}`,
      adminXrpcRateLimit,
      ...(forKeys && adminKeyAccess ? [adminKeyAccess.limit] : []),
      options.parseBody ?? parseJsonBody,
      async (req: Request, res: Response, next: NextFunction) => {
        try {
          const { actor, assertAllowed, make } =
            (forKeys && (await changeByKey(req, forKeys))) ??
            (await changeByAdministrator(req));
          res.set("Cache-Control", "no-store");
          const answer = await logAdminAction(res, actor, method, async () => {
            assertAllowed();
            if (
              req.body !== undefined &&
              (!req.body ||
                typeof req.body !== "object" ||
                Array.isArray(req.body))
            )
              throw new HttpError(
                400,
                "InvalidRequest",
                "Expected a JSON object body",
              );
            const raw = (req.body ?? {}) as Payload;
            const { _csrf: _ignored, ...payload } = raw;
            return make(payload);
          });
          res.json(answer ?? {});
        } catch (error) {
          const mapped = mapAdminHttpError(error);
          if (!sendImportConflictError(res, mapped)) {
            next(mapped);
          }
        }
      },
    );
  };

  /** A procedure that a PDS operator can call as well, and whose stored record
   * names the caller. */
  const accountAction = (
    method: string,
    action: (body: unknown, caller: AdminCaller) => Promise<unknown>,
    options: Pick<ProcedureOptions, "forKeys" | "parseBody"> = {},
  ) => procedure(method, action, { ...OPEN_TO_OPERATORS, ...options });

  // Authority & keyring
  query("getAuthorityPhase", () => operations.getAuthorityPhase());
  procedure("activateAuthority", (body) => operations.activateAuthority(body));
  query("getPublicTrust", async () => operations.getPublicTrust());
  query("getKeyringStatus", () => operations.getKeyringStatus());
  procedure("rewrapKeyring", (body) => operations.rewrapKeyring(body));

  // PDS hosts & revisions
  query("listPdsHosts", () => operations.listPdsHosts());
  query("getPdsHost", (req) => operations.getPdsHost(req.query.hostId));
  query(
    "listPdsHostStatuses",
    (_req, principal) => operations.listPdsHostStatuses(principal),
    OPEN_TO_OPERATORS,
  );
  query(
    "getPdsHostStatus",
    (req, principal) =>
      operations.getPdsHostStatus(req.query.hostId, principal),
    OPEN_TO_OPERATORS,
  );
  procedure("stagePdsHost", (body) => operations.stagePdsHost(body));
  procedure("promotePdsHost", (body) => operations.promotePdsHost(body));
  procedure("withdrawPdsHost", (body) => operations.withdrawPdsHost(body));

  // Verification, policy, enrollment & account import
  procedure("checkPdsHost", (body) => operations.checkPdsHost(body));
  procedure("attestPdsHost", (body) => operations.attestPdsHost(body));
  procedure("associatePdsHost", (body) => operations.associatePdsHost(body));
  query("getPdsImport", (req) => operations.getPdsImport(req.query.hostId));
  query("getPdsKeyRotation", (req) =>
    operations.getPdsKeyRotation(req.query.hostId),
  );
  procedure("setPdsRotationKey", (body, principal) =>
    operations.setPdsRotationKey(body, principal.did),
  );
  procedure("discardPdsRotationKey", (body, principal) =>
    operations.discardPdsRotationKey(body, principal.did),
  );
  procedure("startPdsImport", (body) => operations.startPdsImport(body));
  procedure("importPdsAccountBatch", (body) =>
    operations.importPdsAccountBatch(body),
  );
  procedure("completePdsImport", (body) => operations.completePdsImport(body));
  procedure("cancelPdsImport", (body) => operations.cancelPdsImport(body));
  query("getPdsPolicy", (req) => operations.getPdsPolicy(req.query.hostId));
  procedure("transitionPdsPolicy", (body) =>
    operations.transitionPdsPolicy(body),
  );
  procedure("reauthorizePdsHost", (body) =>
    operations.reauthorizePdsHost(body),
  );
  procedure("revokePdsCallback", (body) => operations.revokePdsCallback(body));

  // Lifecycle, drains & retirement
  procedure("transitionPdsLifecycle", (body) =>
    operations.transitionPdsLifecycle(body),
  );
  query("getPdsDrain", (req) => operations.getPdsDrain(req.query.hostId));
  procedure("startPdsDrain", (body) => operations.startPdsDrain(body));
  procedure("cancelPdsDrain", (body) => operations.cancelPdsDrain(body));
  query("getPdsRetirement", (req) =>
    operations.getPdsRetirement(req.query.hostId),
  );
  procedure("releasePdsRetention", (body) =>
    operations.releasePdsRetention(body),
  );

  // Accounts
  query(
    "listAccounts",
    (req, principal) => operations.listAccounts(req.query, principal),
    OPEN_TO_OPERATORS,
  );
  query(
    "getAccount",
    (req, principal) => operations.getAccount(req.query.did, principal),
    OPEN_TO_OPERATORS,
  );
  accountAction("setAccountTakedown", (body, caller) =>
    operations.setAccountTakedown(body, caller),
  );
  accountAction("updateAccountEmail", (body, caller) =>
    operations.updateAccountEmail(body, caller),
  );
  accountAction("updateAccountPassword", (body, caller) =>
    operations.updateAccountPassword(body, caller),
  );
  accountAction(
    "sendAccountEmail",
    (body, caller) => operations.sendAccountEmail(body, caller),
    { parseBody: parseMailBody },
  );
  accountAction("setAccountStatus", async (body, caller) => {
    await operations.setAccountStatus(body, caller);
  });
  // The stock administrator methods have none for this, so a key calls it here.
  accountAction(
    "revokeAccountSessions",
    (body, caller) => operations.revokeAccountSessions(body, caller),
    {
      forKeys: {
        method: "org.hypercerts.entryway.admin.revokeAccountSessions",
        change: (body, authority) =>
          operations.revokeAccountSessionsWithKey(body, authority),
      },
    },
  );
  accountAction("deleteAccount", (body, caller) =>
    operations.deleteAccount(body, caller),
  );
  accountAction("moveAccount", (body, caller) =>
    operations.moveAccount(body, caller),
  );
  query(
    "getAccountMove",
    (req, principal) => operations.getAccountMove(req.query.did, principal),
    OPEN_TO_OPERATORS,
  );
  accountAction("cancelAccountMove", (body, caller) =>
    operations.cancelAccountMove(body, caller),
  );
  accountAction("authorizeAccountRecovery", (body, caller) =>
    operations.authorizeAccountRecovery(body, caller),
  );

  // Invite codes
  accountAction("createInviteCodes", (body, caller) =>
    operations.createInviteCodes(body, caller),
  );
  query(
    "listInviteCodes",
    (req, principal) => operations.listInviteCodes(req.query, principal),
    OPEN_TO_OPERATORS,
  );
  accountAction("disableInviteCodes", (body, caller) =>
    operations.disableInviteCodes(body, caller),
  );

  // Administrator roster & handle resolution
  query("listAdmins", () => operations.listAdmins());
  procedure("addAdmin", (body, principal) =>
    operations.addAdmin(body, principal.did),
  );
  procedure("removeAdmin", (body, principal) =>
    operations.removeAdmin(body, principal.did),
  );
  query("resolveHandle", (req) =>
    operations.resolveAtprotoHandle(req.query.handle),
  );

  // Operator groups
  query("listOperatorGroups", () => operations.listOperatorGroups());
  query("getOperatorGroup", (req) =>
    operations.getOperatorGroup(req.query.groupId),
  );
  procedure("createOperatorGroup", (body, principal) =>
    operations.createOperatorGroup(body, principal.did),
  );
  procedure("updateOperatorGroup", (body) =>
    operations.updateOperatorGroup(body),
  );
  procedure("deleteOperatorGroup", (body, principal) =>
    operations.deleteOperatorGroup(body, principal.did),
  );
  procedure("addOperatorGroupMember", (body, principal) =>
    operations.addOperatorGroupMember(body, principal.did),
  );
  procedure("removeOperatorGroupMember", (body, principal) =>
    operations.removeOperatorGroupMember(body, principal.did),
  );
  procedure("grantOperatorGroupPds", (body, principal) =>
    operations.grantOperatorGroupPds(body, principal.did),
  );
  procedure("revokeOperatorGroupPds", (body, principal) =>
    operations.revokeOperatorGroupPds(body, principal.did),
  );

  // Delegated admin keys
  query(
    "getAdminKeyService",
    async () => operations.getAdminKeyService(),
    OPEN_TO_OPERATORS,
  );
  accountAction("createAdminKey", (body, caller) =>
    operations.createAdminKey(body, caller),
  );
  query(
    "listAdminKeys",
    (req, principal) => operations.listAdminKeys(req.query.hostId, principal),
    OPEN_TO_OPERATORS,
  );
  accountAction("revokeAdminKey", (body, caller) =>
    operations.revokeAdminKey(body, caller),
  );

  // Trusted OAuth clients & runtime settings
  query("listTrustedClients", () => operations.listTrustedClients());
  procedure("addTrustedClient", (body, principal) =>
    operations.addTrustedClient(body, principal.did),
  );
  procedure("removeTrustedClient", (body) =>
    operations.removeTrustedClient(body),
  );
  query("getRuntimeSettings", () => operations.getRuntimeSettings());
  procedure("updateRuntimeSettings", (body, principal) =>
    operations.updateRuntimeSettings(body, principal.did),
  );
  procedure("setResendWebhook", (body, principal) =>
    operations.setResendWebhook(body, principal.did),
  );
}

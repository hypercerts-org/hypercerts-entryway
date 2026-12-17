import express from "express";
import type { Express, Request, Response, NextFunction } from "express";
import { rateLimit } from "express-rate-limit";
import { HttpError } from "../../http/http-error.mjs";
import type { AdminPrincipal } from "./auth.js";
import { mapAdminHttpError, type createAdminOperations } from "./operations.js";

const NSID_PREFIX = "/xrpc/org.hypercerts.entryway.admin.";

type AdminOperations = ReturnType<typeof createAdminOperations>;

export function mountAdminXrpcRoutes(options: {
  app: Express;
  operations: AdminOperations;
  authenticateXrpc: (
    req: Request,
    options: { requireCsrf: boolean },
  ) => Promise<AdminPrincipal>;
}): void {
  const { app, operations, authenticateXrpc } = options;

  const jsonBody = express.json({ limit: "64kb" });
  const parseJsonBody = (req: Request, res: Response, next: NextFunction) => {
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
  ) => {
    app.get(
      `${NSID_PREFIX}${method}`,
      adminXrpcRateLimit,
      async (req, res, next) => {
        try {
          const principal = await authenticateXrpc(req, { requireCsrf: false });
          res.set("Cache-Control", "no-store");
          res.json((await handler(req, principal)) ?? {});
        } catch (error) {
          next(mapAdminHttpError(error));
        }
      },
    );
  };

  const procedure = (
    method: string,
    handler: (
      body: Record<string, unknown>,
      principal: AdminPrincipal,
    ) => Promise<unknown>,
  ) => {
    app.post(
      `${NSID_PREFIX}${method}`,
      adminXrpcRateLimit,
      parseJsonBody,
      async (req, res, next) => {
        try {
          const principal = await authenticateXrpc(req, { requireCsrf: true });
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
          const raw = (req.body ?? {}) as Record<string, unknown>;
          const { _csrf: _ignored, ...payload } = raw;
          res.set("Cache-Control", "no-store");
          res.json((await handler(payload, principal)) ?? {});
        } catch (error) {
          next(mapAdminHttpError(error));
        }
      },
    );
  };

  // Authority & keyring
  query("getAuthorityPhase", () => operations.getAuthorityPhase());
  procedure("activateAuthority", (body) => operations.activateAuthority(body));
  query("getPublicTrust", async () => operations.getPublicTrust());
  query("getKeyringStatus", () => operations.getKeyringStatus());
  procedure("rewrapKeyring", (body) => operations.rewrapKeyring(body));

  // PDS hosts & revisions
  query("listPdsHosts", () => operations.listPdsHosts());
  query("getPdsHost", (req) => operations.getPdsHost(req.query.hostId));
  procedure("stagePdsHost", (body) => operations.stagePdsHost(body));
  procedure("promotePdsHost", (body) => operations.promotePdsHost(body));
  procedure("withdrawPdsHost", (body) => operations.withdrawPdsHost(body));

  // Verification, policy & enrollment
  procedure("checkPdsHost", (body) => operations.checkPdsHost(body));
  procedure("attestPdsHost", (body) => operations.attestPdsHost(body));
  procedure("associatePdsHost", (body) => operations.associatePdsHost(body));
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

  // Administrator roster & handle resolution
  query("listAdmins", () => operations.listAdmins());
  procedure("addAdmin", (body, principal) =>
    operations.addAdmin(body, principal.did),
  );
  procedure("removeAdmin", (body) => operations.removeAdmin(body));
  query("resolveHandle", (req) =>
    operations.resolveAtprotoHandle(req.query.handle),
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

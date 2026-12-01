import express from "express";
import { randomUUID } from "node:crypto";
import { schemeCredential } from "../../http/authorization-scheme.js";
import { HttpError } from "../../http/http-error.mjs";
import {
  ControllerContractError,
  controllerQualificationWriteRequestSchema,
} from "../../pds/deployment-controller-contract.js";
import { renderQualificationForm } from "#entryway-ssr/pds-registry";
import { page } from "../../ui/html.mjs";

const issuePath = "/admin/pds-registry/hosts/:hostId/qualification";
const consumePath = "/admin/pds-registry/qualification/consume";
const form = express.urlencoded({
  extended: false,
  limit: "2kb",
  parameterLimit: 4,
});
const methodOptions =
  controllerQualificationWriteRequestSchema.shape.method.options;
const invalid = () =>
  new HttpError(400, "InvalidRequest", "Invalid qualification request");
export const consumeBudget = { limit: 60, windowMs: 60_000 };
export const issueBudget = { limit: 20, windowMs: 600_000 };

export function mountPdsQualificationRoutes({
  app,
  config,
  registry,
  qualification,
  authorizeQualificationHost,
  limits,
}) {
  if (!limits) throw new Error("PdsQualificationLimitsUnavailable");
  const origin = new URL(config.issuer).origin;
  // Budgets are shared across nodes and spent before authentication, so
  // failed credentials and unknown grants count. The consume budget is per
  // client address; issuance is also scoped to the requested host.
  const limited = (budget, scope) => async (req, res, next) => {
    try {
      const { allowed, retryAfterMs } = await limits.spend(
        scope(req),
        budget.limit,
        budget.windowMs,
      );
      if (allowed) return next();
      res.set("Cache-Control", "no-store");
      res.set(
        "Retry-After",
        String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      );
      return next(
        new HttpError(
          429,
          "RateLimitExceeded",
          "Please wait before trying again",
        ),
      );
    } catch (error) {
      return next(error);
    }
  };
  const consumeLimit = limited(consumeBudget, (req) =>
    JSON.stringify(["pds-qualification-consume", req.ip ?? ""]),
  );
  const issueLimit = limited(issueBudget, (req) =>
    JSON.stringify([
      "pds-qualification-issue",
      String(req.params.hostId).slice(0, 128),
      req.ip ?? "",
    ]),
  );
  const handle = (requiresHostOperator, handler) => async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      if (
        requiresHostOperator &&
        !authorizeQualificationHost(req.get("authorization"), req.params.hostId)
      )
        throw new HttpError(
          401,
          "AuthRequired",
          "Qualification operator credentials required for this host",
        );
      await handler(req, res);
    } catch (error) {
      if (requiresHostOperator && error.status === 401 && req.method === "GET")
        res.set(
          "WWW-Authenticate",
          'Basic realm="PDS registry qualification", charset="UTF-8"',
        );
      if (error.message === "InvalidPdsQualificationRequest")
        return next(invalid());
      if (error.message === "PdsQualificationDenied")
        return next(
          new HttpError(
            403,
            "Forbidden",
            "Qualification write is not authorized",
          ),
        );
      if (error.message === "PdsQualificationConflict")
        return next(
          new HttpError(
            409,
            "OperationConflict",
            "Qualification conflicts with the saved candidate or attempt",
          ),
        );
      if (error instanceof ControllerContractError)
        return next(
          new HttpError(
            503,
            "UpstreamError",
            "Fresh deployment binding is unavailable",
          ),
        );
      return next(error);
    }
  };

  app.post(
    consumePath,
    consumeLimit,
    handle(false, async (req, res) => {
      if (!req.is("application/json")) throw invalid();
      const grant = schemeCredential(req.get("authorization"), "Bearer");
      res.json(await qualification.consume(req.body, grant));
    }),
  );
  if (!authorizeQualificationHost) return;

  app.get(
    issuePath,
    issueLimit,
    handle(true, async (req, res) => {
      const host = await registry.readHost(req.params.hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      page(
        res,
        "Authorize a qualification write",
        renderQualificationForm({
          hostId: host.hostId,
          revision: host.stagedRevision,
          requestKey: randomUUID(),
          methods: methodOptions,
        }).body,
        200,
        { layout: "standalone" },
      );
    }),
  );
  app.post(
    issuePath,
    issueLimit,
    form,
    handle(true, async (req, res) => {
      const fromForm = Boolean(req.is("application/x-www-form-urlencoded"));
      const suppliedOrigin = req.get("origin");
      if (
        suppliedOrigin !== origin &&
        (fromForm || suppliedOrigin !== undefined)
      )
        throw new HttpError(
          403,
          "Forbidden",
          "Qualification request requires the Entryway origin",
        );
      if (!fromForm && !req.is("application/json")) throw invalid();
      const body = fromForm
        ? {
            ...req.body,
            revision:
              /^[1-9][0-9]*$/.test(req.body?.revision ?? "") &&
              typeof req.body.revision === "string"
                ? Number(req.body.revision)
                : null,
          }
        : req.body;
      const attempt = await qualification.request(req.params.hostId, body);
      if (fromForm) res.attachment("pds-qualification-attempt.json");
      res.json(attempt);
    }),
  );
}

import express from "express";
import { randomUUID } from "node:crypto";
import { schemeCredential } from "../../http/authorization-scheme.js";
import { HttpError } from "../../http/http-error.mjs";
import {
  ControllerContractError,
  controllerQualificationWriteRequestSchema,
} from "../../pds/deployment-controller-contract.js";
import { escapeHtml, page } from "../../ui/html.mjs";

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

export function mountPdsQualificationRoutes({
  app,
  config,
  registry,
  qualification,
  authorizeQualificationHost,
}) {
  const origin = new URL(config.issuer).origin;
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
    handle(false, async (req, res) => {
      if (!req.is("application/json")) throw invalid();
      const grant = schemeCredential(req.get("authorization"), "Bearer");
      res.json(await qualification.consume(req.body, grant));
    }),
  );
  if (!authorizeQualificationHost) return;

  app.get(
    issuePath,
    handle(true, async (req, res) => {
      const host = await registry.readHost(req.params.hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      const methods = methodOptions
        .map((method) => `<option>${escapeHtml(method)}</option>`)
        .join("");
      page(
        res,
        "Authorize a qualification write",
        `<p>Candidate: <strong>${escapeHtml(host.hostId)}</strong>, revision ${host.stagedRevision}.</p>
      <p>This issues a short-lived grant for one test write. It does not qualify or promote the deployment. Protect the downloaded grant and give it only to the route controller.</p>
      <form method="post">
      <input type="hidden" name="revision" value="${host.stagedRevision}">
      <input type="hidden" name="requestKey" value="${randomUUID()}">
      <label for="method">Test method</label><select id="method" name="method">${methods}</select>
      <label for="intent">Test intent digest</label><input id="intent" name="intentDigest" required pattern="sha256:[0-9a-f]{64}" maxlength="71">
      <button type="submit">Authorize test write</button></form>`,
      );
    }),
  );
  app.post(
    issuePath,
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

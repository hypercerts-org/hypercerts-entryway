import type { Express, Request, RequestHandler, Response } from "express";
import {
  classifyExternalAttempt,
  type OperationOwnership,
} from "../../accounts/operation-ownership.js";
import type { OperationDiagnosticsPort } from "../../database/operation-diagnostics.port.js";
import { canonicalBasic } from "../../http/authorization-scheme.js";
import {
  operatorStatusAuthorized,
  type AdminAuthFailureGuard,
} from "../../http/instance-status.js";
import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";

/** Existing Entryway administrator credentials authorize recovery attestations.
 * PDS administrator credentials confer no authority at these local endpoints. */
export function mountOperationRecoveryRoutes({
  app,
  config,
  ownership,
  diagnostics,
  adminAuthGuard,
}: {
  app: Express;
  config: {
    adminPassword: string;
    plcRecoveryKeyDid?: string;
    plcRotationKeyDid?: string;
    historicalPlcRotationKeyDids?: readonly string[];
    historicalPlcRecoveryKeyDids?: readonly string[];
  };
  ownership: OperationOwnership;
  diagnostics?: OperationDiagnosticsPort;
  adminAuthGuard?: AdminAuthFailureGuard;
}): void {
  const requireOperator = async (req: Request): Promise<void> => {
    const supplied = canonicalBasic(req.get("authorization"));
    if (!supplied) {
      throw new HttpError(
        401,
        "AuthenticationRequired",
        "Entryway administrator authentication required",
      );
    }
    if (adminAuthGuard) await adminAuthGuard.assertAllowed(req);
    if (!operatorStatusAuthorized(supplied, config.adminPassword)) {
      if (adminAuthGuard) await adminAuthGuard.recordFailure(req);
      throw new HttpError(
        401,
        "AuthenticationRequired",
        "Entryway administrator authentication required",
      );
    }
  };
  const guarded =
    (
      handler: (
        body: Record<string, unknown>,
        res: Response,
      ) => Promise<unknown>,
    ): RequestHandler =>
    async (req, res, next) => {
      try {
        await requireOperator(req);
        const body: unknown = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body))
          throw new HttpError(
            400,
            "InvalidRequest",
            "Provide a recovery request object",
          );
        res.set("Cache-Control", "no-store");
        await handler(Object.fromEntries(Object.entries(body)), res);
      } catch (error) {
        next(error);
      }
    };
  app.get("/_operations/pending", async (req, res, next) => {
    try {
      await requireOperator(req);
      if (!diagnostics)
        throw new HttpError(
          503,
          "ServiceUnavailable",
          "Operation diagnostics storage is not configured",
        );
      const rawLimit =
        typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
      const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
      res.set("Cache-Control", "no-store");
      res.json(await diagnostics.pendingDiagnostics({ limit }));
    } catch (error) {
      next(error);
    }
  });
  app.post(
    "/_operations/account-diagnostics",
    guarded(async (body, res) => {
      if (!diagnostics)
        throw new HttpError(
          503,
          "ServiceUnavailable",
          "Account diagnostics storage is not configured",
        );
      const did = body.did;
      if (typeof did !== "string" || !isValidDid(did))
        throw new HttpError(400, "InvalidRequest", "Provide a valid DID");
      const operatorKeys = [
        config.plcRecoveryKeyDid,
        config.plcRotationKeyDid,
        ...(config.historicalPlcRotationKeyDids ?? []),
        ...(config.historicalPlcRecoveryKeyDids ?? []),
      ].filter(
        (value): value is string => typeof value === "string" && !!value,
      );
      const [custody, pendingOperation, attempt] = await Promise.all([
        diagnostics.accountCustodyDiagnostics(did, operatorKeys),
        diagnostics.pendingOperationForResource(did),
        ownership.pendingExternal(did),
      ]);
      res.json({
        ...custody,
        pendingOperation,
        uncertainAttempt: attempt
          ? {
              externalAttemptId: attempt.id,
              operationId: attempt.operationId,
              executionAttemptId: attempt.executionAttemptId,
              workerId: attempt.workerId,
              target: attempt.target,
              step: attempt.step,
              method: attempt.method,
              state: attempt.state,
              diagnosticCategory: classifyExternalAttempt(
                attempt.step,
                attempt.method,
              ),
            }
          : null,
      });
    }),
  );
  app.post(
    "/_operations/status",
    guarded(async (body, res) => {
      const resource = body.resource;
      if (
        typeof resource !== "string" ||
        !/^(did:|email:|arrival:did:).{1,320}$/.test(resource)
      )
        throw new HttpError(
          400,
          "InvalidRequest",
          "Provide the affected DID, normalized email or arrival:<did> resource",
        );
      const attempt = await ownership.pendingExternal(resource);
      if (!attempt) {
        const pendingOperation = diagnostics
          ? await diagnostics.pendingOperationForResource(resource)
          : null;
        return res.json({
          status: "no-uncertain-attempt",
          ...(pendingOperation ? { pendingOperation } : {}),
        });
      }
      const {
        id,
        operationId,
        executionAttemptId,
        workerId,
        target,
        step,
        method,
        state,
      } = attempt;
      res.json({
        status:
          state === "recovery-approved"
            ? "recovery-authorized"
            : "recovery-required",
        diagnosticCategory: classifyExternalAttempt(step, method),
        authorization: attempt.recovery
          ? {
              id: attempt.recovery.id,
              version: attempt.recovery.version,
              action: attempt.recovery.action,
            }
          : null,
        attempt: {
          externalAttemptId: id,
          operationId,
          executionAttemptId,
          workerId,
          target,
          step,
          method,
        },
      });
    }),
  );
  app.post(
    "/_operations/recovery",
    guarded(async (body, res) => {
      const fields = [
        "operationId",
        "externalAttemptId",
        "executionAttemptId",
        "target",
        "dispatcherIsolationReference",
        "upstreamDrainReference",
        "action",
      ];
      if (
        Object.keys(body).some(
          (key) => !fields.includes(key) && key !== "previousAuthorization",
        ) ||
        fields.some((key) => typeof body[key] !== "string")
      )
        throw new HttpError(
          400,
          "InvalidRequest",
          "Provide the exact pending attempt and both isolation and upstream-drain audit references",
        );
      const {
        operationId,
        externalAttemptId,
        executionAttemptId,
        target,
        dispatcherIsolationReference,
        upstreamDrainReference,
        action,
      } = body;
      if (
        typeof operationId !== "string" ||
        typeof externalAttemptId !== "string" ||
        typeof executionAttemptId !== "string" ||
        typeof target !== "string" ||
        typeof dispatcherIsolationReference !== "string" ||
        typeof upstreamDrainReference !== "string" ||
        (action !== "observe" && action !== "retry-if-safe")
      )
        throw new HttpError(
          400,
          "InvalidRequest",
          "Invalid recovery acknowledgement",
        );
      let previousAuthorization: { id: string; version: number } | undefined;
      if (body.previousAuthorization !== undefined) {
        const previous = body.previousAuthorization;
        if (
          !previous ||
          typeof previous !== "object" ||
          Array.isArray(previous) ||
          Object.keys(previous).some(
            (key) => !["id", "version"].includes(key),
          ) ||
          !("id" in previous) ||
          typeof previous.id !== "string" ||
          !previous.id ||
          !("version" in previous) ||
          typeof previous.version !== "number" ||
          !Number.isSafeInteger(previous.version) ||
          previous.version < 1
        )
          throw new HttpError(
            400,
            "InvalidRequest",
            "Provide the exact prior authorization identity and version",
          );
        previousAuthorization = { id: previous.id, version: previous.version };
      }
      await ownership.approveRecovery({
        ...(previousAuthorization ? { previousAuthorization } : {}),
        operationId,
        externalAttemptId,
        executionAttemptId,
        target,
        dispatcherIsolationReference,
        upstreamDrainReference,
        action,
      });
      res.json({
        status: "recovery-authorized",
        pending: true,
        next: "Retry the saved operation. Its current owner must observe the expected remote state before continuing.",
      });
    }),
  );
}

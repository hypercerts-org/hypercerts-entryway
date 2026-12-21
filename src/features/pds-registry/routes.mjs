import { isValidDid } from "@atproto/syntax";
import { HttpError } from "../../http/http-error.mjs";
import { createRegistryErrorMapper } from "../../http/registry-errors.js";
import { equalSecret } from "../../secret-equality.js";
import { pdsPublicTrust } from "./trust.mjs";

const record = (value, keys) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const invalid = () =>
  new HttpError(400, "InvalidRequest", "Invalid registry request");

const releaseCounts = ["retainedSources", "reservedKeys", "deletedAccounts"];
const releaseAcknowledgements = [
  "returnNoLongerPossible",
  "operatorOwnsPdsDataAndBackups",
  "spacesDataNotCarried",
];
const attestEmptyStockKeys = [
  "revision",
  "receiptId",
  "idempotencyKey",
  "emptyStock",
  "manifestApplied",
  "callbackCredentialApplied",
  "restartedBeforeCheck",
];
const attestExistingStockKeys = [
  "revision",
  "receiptId",
  "idempotencyKey",
  "onboardingMode",
  "exportDigest",
  "expectedAccountCount",
  "manifestApplied",
  "callbackCredentialApplied",
  "restartedBeforeCheck",
];
const attestExistingStockOptionalKeys = [
  "emptyStock",
  "trustUnconfirmedEmails",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasKeysIn(value, required, optional = []) {
  if (!isPlainObject(value)) return false;
  if (!required.every((key) => Object.hasOwn(value, key))) return false;
  const allowed = new Set([...required, ...optional]);
  return Object.keys(value).every((key) => allowed.has(key));
}

function hasValidAttestBase(body) {
  return (
    Number.isSafeInteger(body.revision) &&
    body.revision >= 1 &&
    typeof body.idempotencyKey === "string" &&
    body.idempotencyKey.length > 0 &&
    body.idempotencyKey.length <= 128 &&
    typeof body.receiptId === "string" &&
    /^[0-9a-f-]{36}$/.test(body.receiptId) &&
    body.manifestApplied === true &&
    body.callbackCredentialApplied === true &&
    body.restartedBeforeCheck === true
  );
}

function parseEmptyStockAttest(body) {
  const optional =
    body.onboardingMode === "empty-stock" ? ["onboardingMode"] : [];
  if (!hasKeysIn(body, attestEmptyStockKeys, optional)) throw invalid();
  if (body.emptyStock !== true) throw invalid();
  return body;
}

function parseExistingStockAttest(body) {
  if (
    !hasKeysIn(body, attestExistingStockKeys, attestExistingStockOptionalKeys)
  )
    throw invalid();
  if (Object.hasOwn(body, "emptyStock") && body.emptyStock !== false)
    throw invalid();
  if (
    Object.hasOwn(body, "trustUnconfirmedEmails") &&
    typeof body.trustUnconfirmedEmails !== "boolean"
  )
    throw invalid();
  if (
    typeof body.exportDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(body.exportDigest) ||
    !Number.isSafeInteger(body.expectedAccountCount) ||
    body.expectedAccountCount < 1
  )
    throw invalid();
  return body;
}

function parseAttestBody(body) {
  if (!isPlainObject(body) || !hasValidAttestBase(body)) throw invalid();
  if (
    body.onboardingMode === undefined ||
    body.onboardingMode === "empty-stock"
  )
    return parseEmptyStockAttest(body);
  if (body.onboardingMode === "existing-stock")
    return parseExistingStockAttest(body);
  throw invalid();
}
const releaseNote =
  "Released by the operator. Nothing was removed from any PDS; the retained copies and their backups stay with the operator.";
/** A retention release request: exactly its four fields, the counts safe
 * integers of at least 0 and each acknowledgement the boolean `true`. */
const validRelease = (body) =>
  record(body, [
    "expectedLifecycleVersion",
    "expectedObligations",
    "acknowledgements",
    "commandKey",
  ]) &&
  Number.isSafeInteger(body.expectedLifecycleVersion) &&
  body.expectedLifecycleVersion >= 0 &&
  record(body.expectedObligations, releaseCounts) &&
  releaseCounts.every(
    (name) =>
      Number.isSafeInteger(body.expectedObligations[name]) &&
      body.expectedObligations[name] >= 0,
  ) &&
  record(body.acknowledgements, releaseAcknowledgements) &&
  releaseAcknowledgements.every(
    (name) => body.acknowledgements[name] === true,
  ) &&
  typeof body.commandKey === "string" &&
  body.commandKey.length > 0 &&
  body.commandKey.length <= 128;
/** Maps a failed registry operation to its HTTP error; unknown failures pass through. */
const registryHttpError = createRegistryErrorMapper({
  responses: [
    [
      "PdsRetirementBlocked",
      [
        409,
        "PdsRetirementBlocked",
        "Something on this host blocks its retirement; show lists what remains",
      ],
    ],
  ],
  invalidMessage: "Invalid registry request",
});

export function mountPdsRegistryRoutes({
  app,
  config,
  registry,
  keyring,
  keyStatus,
  checks,
  outboundCheck,
  enrollment,
  health,
  incidents,
  retirement,
  drain,
  retention,
  phase,
  admin,
}) {
  const guarded = (handler) => async (req, res, next) => {
    try {
      await admin(req, undefined, true);
      await handler(req, res);
    } catch (error) {
      return next(registryHttpError(error));
    }
  };
  if (phase) {
    app.get(
      "/admin/pds-registry/phase",
      guarded(async (_req, res) => res.json(await phase.read())),
    );
    app.post(
      "/admin/pds-registry/activate",
      guarded(async (req, res) => {
        if (
          !record(req.body, ["expectedGeneration", "commandKey"]) ||
          !Number.isSafeInteger(req.body.expectedGeneration) ||
          typeof req.body.commandKey !== "string"
        )
          throw invalid();
        res.json(
          await phase.activate(
            req.body.expectedGeneration,
            req.body.commandKey,
          ),
        );
      }),
    );
    app.post(
      "/admin/pds-registry/hosts/:hostId/lifecycle",
      guarded(async (req, res) => {
        if (
          !record(req.body, [
            "command",
            "revision",
            "expectedLifecycleVersion",
            "commandKey",
          ]) ||
          typeof req.body.command !== "string" ||
          !Number.isSafeInteger(req.body.revision) ||
          !Number.isSafeInteger(req.body.expectedLifecycleVersion) ||
          typeof req.body.commandKey !== "string"
        )
          throw invalid();
        res.json(
          await phase.transitionPdsLifecycle(
            req.params.hostId,
            req.body.command,
            req.body.revision,
            req.body.expectedLifecycleVersion,
            req.body.commandKey,
          ),
        );
      }),
    );
  }
  app.get(
    "/admin/pds-registry/status",
    guarded(async (_req, res) => {
      res.json(await keyStatus());
    }),
  );
  app.post(
    "/admin/pds-registry/keyring/rewrap",
    guarded(async (req, res) => {
      if (!keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry keyring is not configured",
        );
      if (
        !record(req.body, ["activeKeyId"]) ||
        typeof req.body.activeKeyId !== "string" ||
        !req.body.activeKeyId ||
        req.body.activeKeyId.length > 256
      )
        throw invalid();
      res.json(await registry.rewrapAll(req.body.activeKeyId));
    }),
  );
  app.get(
    "/admin/pds-registry/trust",
    guarded(async (_req, res) => {
      res.json(pdsPublicTrust(config));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/callback/revoke",
    guarded(async (req, res) => {
      if (
        !record(req.body, ["revision"]) ||
        !Number.isSafeInteger(req.body.revision) ||
        req.body.revision < 1
      )
        throw invalid();
      res.json(
        await registry.revokeInbound(req.params.hostId, req.body.revision),
      );
    }),
  );
  app.get(
    "/admin/pds-registry/hosts/:hostId/policy",
    guarded(async (req, res) => {
      if (!checks)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      res.json(await checks.policyStatus(req.params.hostId));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/policy",
    guarded(async (req, res) => {
      if (!checks)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      if (
        !record(req.body, ["revision", "expectedGeneration", "fingerprint"]) ||
        !Number.isSafeInteger(req.body.revision) ||
        req.body.revision < 1 ||
        !Number.isSafeInteger(req.body.expectedGeneration) ||
        req.body.expectedGeneration < 0 ||
        typeof req.body.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(req.body.fingerprint)
      )
        throw invalid();
      res.json({
        policy: await checks.transitionPolicy(
          req.params.hostId,
          req.body.revision,
          req.body.expectedGeneration,
          req.body.fingerprint,
        ),
      });
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/check",
    guarded(async (req, res) => {
      if (!keyring || !checks || !outboundCheck)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry checking is not configured",
        );
      if (
        !record(req.body, ["expectedRevision"]) ||
        !Number.isSafeInteger(req.body.expectedRevision) ||
        req.body.expectedRevision < 1
      )
        throw invalid();
      const { attemptId, revision } = await checks.begin(
        req.params.hostId,
        req.body.expectedRevision,
      );
      const password = await registry.readOutbound(
        revision.hostId,
        revision.revision,
      );
      const observation = await outboundCheck(revision, password);
      const receipt = await checks.complete(
        revision.hostId,
        revision.revision,
        attemptId,
        observation,
      );
      res.json({
        outbound: { pending: false, last: receipt },
        inbound: "unproven",
        association:
          (await registry.readHost(revision.hostId))?.association ??
          "unassociated",
      });
    }),
  );
  app.get(
    "/admin/pds-registry/hosts",
    guarded(async (_req, res) => {
      res.json({ hosts: await registry.listHosts() });
    }),
  );
  app.get(
    "/admin/pds-registry/hosts/:hostId",
    guarded(async (req, res) => {
      const host = await registry.readHost(req.params.hostId);
      if (!host) throw new HttpError(404, "NotFound", "Host not found");
      const successor = enrollment
        ? await enrollment.successor(host.hostId)
        : { candidate: null, unfinished: null };
      res.json({
        host,
        staged: await registry.readHostRevision(
          host.hostId,
          host.stagedRevision,
        ),
        // `host.revision` is the high-water mark. `active` is the serving
        // revision that lifecycle commands name; `candidate` is a pending
        // successor and what it changes; `unfinished` is the saved work to
        // review before promoting; `retirement` is what stands in the way of
        // retiring the host, or null where that rule does not apply yet.
        // `drain` is the host's latest drain run and, while it is active,
        // whether moves can start now; null where no drain is served.
        active:
          host.activeRevision === null
            ? null
            : await registry.readHostRevision(host.hostId, host.activeRevision),
        candidate: successor.candidate,
        unfinished: successor.unfinished,
        retirement: retirement ? await retirement(host.hostId) : null,
        drain: drain ? await drain.status(host.hostId) : null,
        outbound: checks
          ? await checks.status(host.hostId)
          : { pending: false, last: null },
        inbound: "unproven",
        health: health ? await health.status(host.hostId) : null,
        incident: incidents ? await incidents.status(host.hostId) : null,
        attestation: enrollment ? await enrollment.status(host.hostId) : null,
        manifest: await registry.readManifest(host.hostId, host.stagedRevision),
      });
    }),
  );
  if (drain) {
    app.post(
      "/admin/pds-registry/hosts/:hostId/drain",
      guarded(async (req, res) => {
        const body = req.body;
        if (
          !record(body, [
            "revision",
            "expectedLifecycleVersion",
            "targetHostId",
            "commandKey",
          ]) ||
          !Number.isSafeInteger(body.revision) ||
          !Number.isSafeInteger(body.expectedLifecycleVersion) ||
          typeof body.targetHostId !== "string" ||
          !body.targetHostId ||
          typeof body.commandKey !== "string" ||
          !body.commandKey
        )
          throw invalid();
        res.json(await drain.start(req.params.hostId, body));
      }),
    );
    app.get(
      "/admin/pds-registry/hosts/:hostId/drain",
      guarded(async (req, res) => {
        if (!(await registry.readHost(req.params.hostId)))
          throw new HttpError(404, "NotFound", "Host not found");
        res.json(await drain.status(req.params.hostId));
      }),
    );
    app.post(
      "/admin/pds-registry/hosts/:hostId/drain/cancel",
      guarded(async (req, res) => {
        const body = req.body;
        if (
          !record(body, ["drainId", "expectedVersion"]) ||
          typeof body.drainId !== "string" ||
          !body.drainId ||
          !Number.isSafeInteger(body.expectedVersion) ||
          body.expectedVersion < 1
        )
          throw invalid();
        res.json(
          await drain.cancel(
            req.params.hostId,
            body.drainId,
            body.expectedVersion,
          ),
        );
      }),
    );
  }
  if (retention) {
    app.post(
      "/admin/pds-registry/hosts/:hostId/retention/release",
      guarded(async (req, res) => {
        if (!validRelease(req.body)) throw invalid();
        res.json({
          ...(await retention.release(req.params.hostId, req.body)),
          note: releaseNote,
        });
      }),
    );
    app.get(
      "/admin/pds-registry/hosts/:hostId/retirement",
      guarded(async (req, res) => {
        if (!(await registry.readHost(req.params.hostId)))
          throw new HttpError(404, "NotFound", "Host not found");
        res.json(await retention.status(req.params.hostId));
      }),
    );
  }
  app.post(
    "/admin/pds-registry/hosts/:hostId/attest",
    guarded(async (req, res) => {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      const body = parseAttestBody(req.body);
      res.json(await enrollment.attest(req.params.hostId, body));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/associate",
    guarded(async (req, res) => {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      const body = req.body;
      if (
        !record(body, ["revision", "attestationId", "idempotencyKey"]) ||
        !Number.isSafeInteger(body.revision) ||
        body.revision < 1 ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128 ||
        typeof body.attestationId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(body.attestationId)
      )
        throw invalid();
      res.json(await enrollment.associate(req.params.hostId, body));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/promote",
    guarded(async (req, res) => {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      const body = req.body;
      const keys = [
        "revision",
        "receiptId",
        "idempotencyKey",
        "configurationApplied",
        "restartedBeforeCheck",
      ];
      if (
        !(record(body, keys) || record(body, [...keys, "modeDeclared"])) ||
        !Number.isSafeInteger(body.revision) ||
        body.revision < 2 ||
        typeof body.receiptId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(body.receiptId) ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128 ||
        body.configurationApplied !== true ||
        body.restartedBeforeCheck !== true ||
        (body.modeDeclared !== undefined && body.modeDeclared !== true)
      )
        throw invalid();
      res.json(await enrollment.promote(req.params.hostId, body));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/withdraw",
    guarded(async (req, res) => {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      if (
        !record(req.body, ["revision", "commandKey"]) ||
        !Number.isSafeInteger(req.body.revision) ||
        req.body.revision < 2 ||
        typeof req.body.commandKey !== "string" ||
        !req.body.commandKey ||
        req.body.commandKey.length > 128
      )
        throw invalid();
      res.json(await enrollment.withdraw(req.params.hostId, req.body));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts/:hostId/reauthorize",
    guarded(async (req, res) => {
      if (!enrollment)
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry enrollment is not available in this authority mode",
        );
      const body = req.body;
      if (
        !record(body, [
          "revision",
          "policyGeneration",
          "receiptId",
          "idempotencyKey",
        ]) ||
        !Number.isSafeInteger(body.revision) ||
        body.revision < 1 ||
        !Number.isSafeInteger(body.policyGeneration) ||
        body.policyGeneration < 1 ||
        typeof body.receiptId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(body.receiptId) ||
        typeof body.idempotencyKey !== "string" ||
        !body.idempotencyKey ||
        body.idempotencyKey.length > 128
      )
        throw invalid();
      res.json(await enrollment.reauthorize(req.params.hostId, body));
    }),
  );
  app.post(
    "/admin/pds-registry/hosts",
    guarded(async (req, res) => {
      if (!keyring)
        throw new HttpError(
          503,
          "InvalidRequest",
          "Registry staging is not configured",
        );
      const body = req.body;
      if (
        !record(body, [
          "host",
          "credentials",
          "expectedRevision",
          "idempotencyKey",
        ]) ||
        !(
          record(body.host, [
            "hostId",
            "serviceDid",
            "publicUrl",
            "internalUrl",
            "order",
          ]) ||
          record(body.host, [
            "hostId",
            "serviceDid",
            "publicUrl",
            "internalUrl",
            "order",
            "stagedIncomingMigration",
          ])
        ) ||
        (body.host.stagedIncomingMigration !== undefined &&
          typeof body.host.stagedIncomingMigration !== "boolean") ||
        // Any subset of the two secrets, including none for a mode-only
        // successor; the store requires both for an unassociated host.
        body.credentials === null ||
        typeof body.credentials !== "object" ||
        Array.isArray(body.credentials) ||
        !Object.keys(body.credentials).every((key) =>
          ["outboundPassword", "inboundToken"].includes(key),
        ) ||
        ![
          body.host.hostId,
          body.host.serviceDid,
          body.host.publicUrl,
          body.host.internalUrl,
          body.idempotencyKey,
          ...Object.values(body.credentials),
        ].every(
          (value) =>
            typeof value === "string" &&
            value.length > 0 &&
            value.length <= 2048,
        ) ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(body.host.hostId) ||
        !isValidDid(body.host.serviceDid) ||
        !Number.isSafeInteger(body.host.order) ||
        !Number.isSafeInteger(body.expectedRevision) ||
        body.expectedRevision < 0
      )
        throw invalid();
      const { outboundPassword, inboundToken } = body.credentials;
      const reserved = [config.adminPassword].filter(
        (value) => typeof value === "string" && value.length > 0,
      );
      const supplied = [outboundPassword, inboundToken].filter(
        (value) => value !== undefined,
      );
      if (
        (outboundPassword !== undefined &&
          inboundToken !== undefined &&
          equalSecret(outboundPassword, inboundToken)) ||
        reserved.some((value) =>
          supplied.some((secret) => equalSecret(value, secret)),
        )
      )
        throw new HttpError(
          409,
          "OperationConflict",
          "Registry credential conflicts with existing authority",
        );
      const staged = await registry.stageHostWithCredentials(
        { host: body.host, credentials: body.credentials },
        body.expectedRevision,
        body.idempotencyKey,
      );
      res.status(200).json({ staged });
    }),
  );
}

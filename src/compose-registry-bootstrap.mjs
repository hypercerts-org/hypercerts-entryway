import { randomUUID } from "node:crypto";
import express from "express";
import { HttpError } from "./http/http-error.mjs";
import { canonicalBasic } from "./http/authorization-scheme.js";
import { equalSecret } from "./secret-equality.js";
import {
  createAdminAuthFailureGuard,
  instanceStatus,
  operatorStatusAuthorized,
  readInstanceLocator,
} from "./http/instance-status.js";
import { requestFailureEvent } from "./logging/request-event.js";
import { bodyParserFailure } from "./http/body-parser-failure.js";
import { createPdsHealthSweep } from "./database/drizzle/pds-health-sweep.js";
import { createPdsHealthIncidents } from "./database/drizzle/pds-health-incidents.js";
import { createMailOutbox } from "./database/drizzle/mail-outbox.js";
import { createMailFeature } from "./mail/create-mail.js";
import { createSmtpMailTransport } from "./mail/smtp.js";
import { createPdsHealthStore } from "./database/drizzle/pds-health.js";
import { createPdsHealthSampler } from "./pds/registry-health-sampler.mjs";
import { createPdsPlacement } from "./database/drizzle/pds-placement.js";
import { createPdsLifecycle } from "./database/drizzle/pds-lifecycle.js";
import { createAuthorityPhase } from "./database/drizzle/authority-phase.js";
import { snapshotPdsRegistryVerifier } from "./pds/registry-targets.mjs";
import { createPdsEnrollment } from "./database/drizzle/pds-registry-enrollment.js";
import {
  createPdsImportStore,
  importHostAdmitsAccount,
} from "./database/drizzle/pds-import.js";
import { createAccountStorage } from "./database/drizzle/account-storage.js";
import { createPdsRegistry } from "./database/drizzle/pds-registry.js";
import { readRetirementBlockers } from "./database/drizzle/pds-retirement-blockers.js";
import { createPdsOutboundCheckStore } from "./database/drizzle/pds-registry-checks.js";
import { pdsRegistryKeyStatus } from "./database/pds-registry-bootstrap.js";
import { pdsPublicTrust } from "./features/pds-registry/trust.mjs";
import { mountPdsRegistryRoutes } from "./features/pds-registry/routes.mjs";
import { mountAdminFeature } from "./features/admin/index.js";
import { mountBrandAssets } from "./ui/brand-assets.js";
import { createAdminKeyStore } from "./database/drizzle/admin-keys.js";
import { createAdminStore } from "./database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "./database/drizzle/operator-groups.js";
import { createRuntimeSettingsStore } from "./database/drizzle/runtime-settings-store.js";
import { createResendWebhookSettings } from "./database/drizzle/resend-webhook-settings.js";
import { createAccountDirectory } from "./database/drizzle/account-directory.js";
import { createHandleDomainUsage } from "./database/drizzle/handle-domain-usage.js";
import { createPdsKeyRotationStore } from "./database/drizzle/pds-key-rotation.js";
import { checkPdsOutbound } from "./pds/registry-check.mjs";
import { readImportAccountInfos } from "./pds/import-account-infos.js";
import { validateRegistryServingConfiguration } from "./pds/registry-serving-config.mjs";
import {
  createConfigFingerprint,
  keyringCheckValue,
  readApplicationIdentity,
  secretCheckValue,
} from "./http/config-fingerprint.js";
import { trustedClientIds } from "./features/oauth-authorization/trusted-clients.mjs";

/** Sandbox test machinery, never deployment configuration: only when
 * ENTRYWAY_TEST_CLIENT is exactly "1" does the serving app also host the
 * synthetic OAuth test client on the client origin, limited to the origins of
 * the hosts associated at start. Any other value, including unset, returns
 * undefined and mounts nothing. Consent and session checks are unchanged. */
export async function sandboxTestClientOption(env, placement) {
  if (env.ENTRYWAY_TEST_CLIENT !== "1") return undefined;
  const resources = await placement.associatedResources();
  return {
    pdsOrigins: [
      ...new Set(resources.map((resource) => new URL(resource.url).origin)),
    ],
  };
}

export function createRegistryBootstrap({
  config,
  db,
  lifecycle,
  registryKeyring,
  registryTargets,
  healthContacts,
  workerId,
  adminOAuthAdapter,
  adminHandleResolver,
  instanceLocator = readInstanceLocator({}),
  application = readApplicationIdentity({}),
  adminUcanSigner,
}) {
  registryTargets = snapshotPdsRegistryVerifier(registryTargets);
  let trust;
  try {
    trust = pdsPublicTrust(config);
  } catch (error) {
    // Before activation the trust settings may still be unusable; the
    // fingerprint then reports no signing identifiers.
    if (error?.message !== "PdsTrustConfigurationUnavailable") throw error;
    trust = undefined;
  }
  const configFingerprint = createConfigFingerprint({
    application,
    schema: db.schemaIdentity,
    keyring: registryKeyring && {
      activeKeyId: registryKeyring.activeKeyId,
      keyChecks: new Map(
        [...registryKeyring.keys].map(([id, key]) => [
          id,
          keyringCheckValue(id, key),
        ]),
      ),
    },
    verifier: registryTargets,
    trust,
    plcRecoveryKeyDid: config.plcRecoveryKeyDid,
    adminUcanDid: adminUcanSigner?.did() ?? null,
    secretChecks: {
      dpop: secretCheckValue("dpop", config.dpopSecret),
      session: secretCheckValue("session", config.betterAuthSecret),
    },
    trustedClientIds: trustedClientIds(config),
    healthContacts,
  });
  const app = express();
  app.disable("x-powered-by");
  // Match the serving app: one ingress hop supplies the client address.
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.locals.operationId = randomUUID();
    res.setHeader("x-request-id", res.locals.operationId);
    next();
  });
  const adminAuthGuard = createAdminAuthFailureGuard(db);
  const readyAuthGuard = createAdminAuthFailureGuard(db, {
    scope: "ready-auth-ip:bootstrap",
    limit: 60,
    windowMs: 15 * 60_000,
  });
  app.get("/_health", (_req, res) =>
    res.json({ status: "ok", role: "registry-bootstrap" }),
  );
  app.get(
    "/_readyz",
    lifecycle.readinessWithProbe((timeout) => db.probeBootstrap(timeout)),
  );
  // Operator diagnostics stay reachable even when the bootstrap node is
  // draining, activated out of bootstrap, or disconnected from the database.
  app.get("/_ready", async (req, res, next) => {
    try {
      res.setHeader("x-entryway-instance", lifecycle.instanceId);
      res.set("Cache-Control", "no-store");
      const life = lifecycle.status();
      // Probe database connectivity with the bounded probe timeout BEFORE
      // touching the pooled auth-failure guard so a real PostgreSQL outage
      // cannot stall /_ready past DATABASE_PROBE_TIMEOUT_MS.
      const dbOk = await db.probe(life.probeTimeoutMs).catch(() => false);
      try {
        await readyAuthGuard.assertAllowed(req, { dbAvailable: dbOk });
      } catch (error) {
        if (error instanceof HttpError && error.status === 429) {
          if (error.retryAfterSeconds)
            res.set("Retry-After", String(error.retryAfterSeconds));
          return res.status(429).send("Too Many Requests");
        }
        throw error;
      }
      if (
        !operatorStatusAuthorized(
          req.get("authorization"),
          config.adminPassword,
        )
      ) {
        await readyAuthGuard.recordFailure(req, { dbAvailable: dbOk });
        return res.sendStatus(401);
      }
      const bootstrapOk = dbOk
        ? await db.probeBootstrap(life.probeTimeoutMs).catch(() => false)
        : false;
      const authorityPhase = dbOk ? await phase.read().catch(() => null) : null;
      const ready = dbOk && life.initialized && !life.leaving && !life.unusable;
      const base = {
        instance: instanceStatus({
          instanceId: lifecycle.instanceId,
          deploymentMode: config.database.mode,
          locator: instanceLocator,
        }),
        fingerprint: configFingerprint("bootstrap"),
        authorityPhase,
      };
      if (ready && bootstrapOk) return res.json(base);
      const reason = life.draining
        ? "draining"
        : life.withdrawing
          ? "withdrawing"
          : life.unusable
            ? (life.unusableReason ?? "keyring-unavailable")
            : !life.initialized
              ? "initializing"
              : !dbOk
                ? "database-unavailable"
                : "bootstrap-inactive";
      res.status(503).json({
        status: life.leaving ? "draining" : "unavailable",
        reason,
        dependencies: {
          database: {
            status: dbOk ? "ready" : "unavailable",
            backend: config.database.backend,
          },
          keyring: {
            status: life.unusable ? "unusable" : "ready",
          },
        },
        ...base,
      });
    } catch (error) {
      next(error);
    }
  });
  app.use(lifecycle.admission);
  mountBrandAssets(app);
  app.use("/admin/pds-registry", express.json({ limit: "64kb" }));
  app.use("/admin/pds-registry", (error, _req, _res, next) => {
    if (error.type === "entity.parse.failed")
      return next(
        new HttpError(400, "InvalidRequest", "Invalid registry request"),
      );
    return next(error);
  });
  const admin = async (req) => {
    await adminAuthGuard.assertAllowed(req);
    const basicCredentials = Buffer.from(
      `admin:${config.adminPassword}`,
    ).toString("base64");
    const expected = `Basic ${basicCredentials}`;
    if (!equalSecret(canonicalBasic(req.headers.authorization), expected)) {
      await adminAuthGuard.recordFailure(req);
      throw new HttpError(
        401,
        "AuthRequired",
        "Administrator credentials required",
      );
    }
  };
  const registry = createPdsRegistry(db, registryKeyring, () =>
    pdsPublicTrust(config),
  );
  const checks = createPdsOutboundCheckStore(
    db,
    () => pdsPublicTrust(config),
    (revision) => registryTargets?.policyFor(revision),
  );
  const enrollment = createPdsEnrollment(db, registry, checks);
  const placement = createPdsPlacement(
    db,
    () => pdsPublicTrust(config),
    (revision) => registryTargets?.policyFor(revision),
    registryKeyring,
  );
  const outbox = createMailOutbox(db);
  const incidents = createPdsHealthIncidents(db, outbox, healthContacts);
  const health = createPdsHealthStore(db, incidents);
  const pdsLifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => pdsPublicTrust(config),
    (revision) => registryTargets?.policyFor(revision),
  );
  const phase = createAuthorityPhase(db, pdsLifecycle, () =>
    validateRegistryServingConfiguration(
      config,
      registryKeyring,
      registryTargets,
    ),
  );
  // Only the serving app passes this to `show`. Before activation, retirement
  // follows the bootstrap rule, which this report does not describe.
  const retirement = (hostId) => readRetirementBlockers(db, hostId);
  const sweep = createPdsHealthSweep(db, incidents);
  // Startup refuses a keyring that lacks a referenced key. Another node can
  // create that state later, so a multi-node process checks again while it runs.
  const checkRegistryKeys = async () => {
    const status = await pdsRegistryKeyStatus(db, registryKeyring);
    if (status.missingCount === 0) return;
    lifecycle.markUnusable();
    console.error(
      JSON.stringify({
        event: "registry.keyring.unavailable",
        code: "PdsRegistryKeyUnavailable",
        missingCount: status.missingCount,
        referencedKeyIds: status.referencedKeyIds,
        instanceId: lifecycle.instanceId,
        ...instanceLocator,
      }),
    );
  };
  const sweepHealth = () => sweep.run();
  sweepHealth.stop = () => sweep.stop();
  const mail = createMailFeature({
    outbox,
    workerId,
    transport: createSmtpMailTransport(config.mail),
  });
  const processHealthNotices = async () => {
    await incidents.reconcile();
    await mail.retryHealthPending();
    await incidents.reconcile();
  };
  const sampleHealth = createPdsHealthSampler({
    registry,
    health,
    verifier: registryTargets,
    ...config.pdsHealth,
  });
  const adminStore = createAdminStore(db);
  const runtimeSettingsStore = createRuntimeSettingsStore(db);
  const pdsImport = createPdsImportStore(
    db,
    createAccountStorage(db, importHostAdmitsAccount(db)),
  );
  const verifyPdsImportBatch = ({
    hostId,
    revision,
    serviceDid,
    publicUrl,
    internalUrl,
    accounts,
  }) =>
    readImportAccountInfos({
      placement,
      registryVerifier: registryTargets,
      readHostEligibility: () => registry.readHost(hostId),
      hostId,
      revision,
      serviceDid,
      publicUrl,
      internalUrl,
      accounts,
    });
  const keyRotation = createPdsKeyRotationStore(db, registryKeyring);
  const seedAdmin = async () => {
    if (config.adminSeedDid)
      await adminStore.seedInitialAdmin(config.adminSeedDid);
  };
  mountAdminFeature({
    app,
    config,
    adminStore,
    operatorGroups: createOperatorGroupStore(db),
    adminKeys: createAdminKeyStore(db),
    adminUcanSigner,
    runtimeSettingsStore,
    resendWebhook: createResendWebhookSettings(db, registryKeyring),
    basicAuthGuard: adminAuthGuard,
    trust: () => pdsPublicTrust(config),
    keyring: registryKeyring,
    registry,
    enrollment,
    health,
    incidents,
    phase,
    keyStatus: () => pdsRegistryKeyStatus(db, registryKeyring),
    checks,
    pdsImport,
    keyRotation,
    handleDomainUsage: createHandleDomainUsage(db),
    accountDirectory: createAccountDirectory(db),
    verifyPdsImportBatch,
    outboundCheck: (revision, password) =>
      checkPdsOutbound(revision, config.issuer, password, registryTargets),
    ...(adminOAuthAdapter ? { oauthAdapter: adminOAuthAdapter } : {}),
    ...(adminHandleResolver ? { handleResolver: adminHandleResolver } : {}),
  });
  mountPdsRegistryRoutes({
    app,
    config,
    admin,
    keyring: registryKeyring,
    registry,
    enrollment,
    health,
    incidents,
    phase,
    keyStatus: () => pdsRegistryKeyStatus(db, registryKeyring),
    checks,
    outboundCheck: (revision, password) =>
      checkPdsOutbound(revision, config.issuer, password, registryTargets),
  });
  app.use((_req, res) =>
    res.status(404).json({ error: "NotFound", message: "Unknown endpoint" }),
  );
  // eslint-disable-next-line no-unused-vars -- Express requires four arguments.
  app.use((thrown, req, res, _next) => {
    const error = bodyParserFailure(thrown);
    const status = Number(error.status ?? error.statusCode ?? 500);
    const failure = requestFailureEvent(status, error, res.locals.operationId);
    console.error(JSON.stringify(failure));
    if (
      Number.isInteger(error?.retryAfterSeconds) &&
      error.retryAfterSeconds > 0
    )
      res.set("Retry-After", String(error.retryAfterSeconds));
    res.status(status >= 400 && status < 600 ? status : 500).json({
      error: failure.code,
      message:
        status < 500
          ? error.message
          : "The operation could not be completed. Retry or inspect service logs.",
    });
  });
  return {
    app,
    db,
    config,
    registryKeyring,
    sampleHealth,
    processHealthNotices,
    sweepHealth,
    checkRegistryKeys,
    registry,
    checks,
    enrollment,
    health,
    incidents,
    placement,
    phase,
    pdsLifecycle,
    retirement,
    registryTargets,
    configFingerprint,
    adminStore,
    pdsImport,
    keyRotation,
    verifyPdsImportBatch,
    seedAdmin,
  };
}

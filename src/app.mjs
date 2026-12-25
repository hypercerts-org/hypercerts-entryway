import { createActiveDidTransferStore } from "./database/drizzle/active-did-transfer.js";
import { createPdsDrainStore } from "./database/drizzle/pds-drain.js";
import { createPdsRetention } from "./database/drizzle/pds-retention.js";
import { HttpError } from "./http/http-error.mjs";
import { mountChangePasswordRoute } from "./features/account-settings/change-password-route.js";
import { createAccountInfo } from "./features/account-settings/account-info.js";
import { mountOperationRecoveryRoutes } from "./features/account-settings/operation-recovery-routes.js";
import { randomUUID } from "node:crypto";
import express from "express";
import { createAccounts } from "./compose-accounts.mjs";
import { createAccountAccess } from "./accounts/account-access.mjs";
import { createOAuth } from "./features/oauth-authorization/provider.mjs";
import { mountXrpc } from "./compose-protocol.mjs";
import { mountAccountUi } from "./compose-account-ui.mjs";
import { page } from "./ui/html.mjs";
import { renderAccountChooser, renderNotice } from "#entryway-ssr/ui";
import { createLegacy } from "./oauth/legacy-credentials.mjs";
import { createAccountSecurity } from "./compose-account-security.mjs";
import { createProtocolOperations } from "./compose-protocol-operations.mjs";
import { createAccountMigration } from "./features/pds-migration/move-between-pds.mjs";
import { requestFailureEvent } from "./logging/request-event.js";
import { bodyParserFailure } from "./http/body-parser-failure.js";
import {
  createAdminAuthFailureGuard,
  gateOperatorReadyRequest,
  instanceStatus,
  readInstanceLocator,
  resolveReadinessReason,
  withDeadline,
} from "./http/instance-status.js";
import { createIncomingArrival } from "./compose-incoming-arrival.mjs";
import { checkPdsOutbound } from "./pds/registry-check.mjs";
import {
  pdsRegistryKeyStatus,
  pdsRegistryTrustStatus,
} from "./database/pds-registry-bootstrap.js";
import { mountPdsRegistryRoutes } from "./features/pds-registry/routes.mjs";
import { pdsPublicTrust } from "./features/pds-registry/trust.mjs";
import { createHostDrainer } from "./features/pds-registry/drain-hosts.js";
import { createKeyRotator } from "./features/pds-registry/rotate-keys.js";
import { isTakenDown } from "./accounts/takedown.js";
import { createAccountTakedown } from "./features/account-takedown/set-takedown.js";
import { createContentTakedown } from "./features/account-takedown/content-takedown.js";
import { createAccountInfoClient } from "./pds/account-info.js";
import { createTakedownClient } from "./pds/account-takedown.js";
import { createContentTakedownClient } from "./pds/content-takedown.js";
import { createRepositoryReader } from "./pds/repository-reader.js";
import { PlcError } from "./plc/errors.js";
import { readSignedHead } from "./plc/observations.js";
import { registryPlcEndpoint } from "./plc/policy.js";
import { Secp256k1MigrationPlcSigner } from "./plc/signing.js";
import {
  createAdminAccountActions,
  createAdminInvites,
} from "./compose-admin-accounts.mjs";
import { mountAdminFeature } from "./features/admin/index.js";
import { mountBrandAssets } from "./ui/brand-assets.js";
import { mountPreviewRoutes } from "./features/preview/routes.js";
import { ADMIN_MESSAGE_BODY_LIMIT } from "./mail/admin-message.mjs";
import { mountResendWebhook } from "./mail/resend-webhook.js";
import { renderCodeForm, renderEmailForm } from "#entryway-ssr/email-login";
import { renderSignup } from "#entryway-ssr/account-registration";
import { renderRecovery } from "#entryway-ssr/account-recovery";
import { renderConsentPage } from "./features/oauth-authorization/consent.mjs";
import { createAccountDirectory } from "./database/drizzle/account-directory.js";
import { createSpacesMigrationStore } from "./database/drizzle/spaces-migration.js";
import { createSpacesMigrationClient } from "./pds/spaces-migration-client.js";
import { createKemPublisher } from "./features/spaces-migration/publish-kem.js";
import { createSpacesMigrationWorker } from "./features/spaces-migration/worker.js";
import { createHandleDomainUsage } from "./database/drizzle/handle-domain-usage.js";
import { createAdminKeyStore } from "./database/drizzle/admin-keys.js";
import { createAdminStore } from "./database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "./database/drizzle/operator-groups.js";
import { createRuntimeSettingsStore } from "./database/drizzle/runtime-settings-store.js";
import { createResendWebhookSettings } from "./database/drizzle/resend-webhook-settings.js";
import { readOtpPolicy } from "./accounts/otp-policy.js";
import { mountIncomingRoutes } from "./features/external-migration/routes.js";
import { validateRegistryServingConfiguration } from "./pds/registry-serving-config.mjs";

export async function createApp({
  config,
  db,
  mail,
  lifecycle,
  registryKeyring,
  registryTargets,
  registryRuntime,
  testClient,
  adminOAuthAdapter,
  adminHandleResolver,
  instanceLocator = readInstanceLocator({}),
  adminUcanSigner,
}) {
  if (
    !registryRuntime ||
    registryRuntime.db !== db ||
    registryRuntime.config !== config ||
    registryRuntime.registryKeyring !== registryKeyring ||
    !registryKeyring ||
    !registryRuntime.registryTargets ||
    (await registryRuntime.phase.read()).phase !== "registry-serving"
  )
    throw new Error("RegistryServingUnavailable");
  await validateRegistryServingConfiguration(
    config,
    registryKeyring,
    registryRuntime.registryTargets,
  );
  registryTargets = registryRuntime.registryTargets;
  const spacesMigrationStore = createSpacesMigrationStore(db);
  const spacesMigrationConfig = config.spacesMigration ?? {
    enabled: true,
    publishIntervalMs: 4_500,
    jitterWindowMs: 86_400_000,
  };
  let spacesMigration;
  const unparkSpacesMigration = async (did, pdsId) => {
    await spacesMigrationStore.unpark(did, pdsId);
    spacesMigration?.wake();
  };
  const enqueueSpacesMigration = async (did, pdsId) => {
    await spacesMigrationStore.enqueue({
      did,
      pdsId,
      priority: 1,
      reopenOnHostChange: true,
    });
    await spacesMigrationStore.bumpPriority(did, pdsId);
    spacesMigration?.wake();
  };
  const accounts = await createAccounts({
    db,
    config,
    workerId: lifecycle?.instanceId,
    placement: registryRuntime.placement,
    registryVerifier: registryTargets,
    onAccountReactivated: unparkSpacesMigration,
  });
  const accountDirectory = createAccountDirectory(db);
  const spacesMigrationClient = await createSpacesMigrationClient({
    serviceDid: config.serviceDid,
    jwtJwk: config.jwtJwk,
    placement: accounts.placement,
    registryVerifier: accounts.registryVerifier,
  });
  const publishKem = createKemPublisher({
    db,
    custody: accounts.custody,
    config,
    get: (did) => accounts.get(did),
    pdsFor: (row) => accounts.pdsFor(row),
    placement: accounts.placement,
    registryVerifier: accounts.registryVerifier,
    journal: (op) => accounts.journal(op),
    serialized: (did, perform, intent) =>
      accounts.serialized(did, perform, intent),
    assertNoMigration: (did) => accounts.assertNoMigration(did),
    plcClient: accounts.plcClient,
    observeCustody: (did) => accounts.observeCustody(did),
    plcSigner: accounts.plcSigner,
    ownership: accounts.ownership,
    spacesMigrationClient,
  });
  spacesMigration = createSpacesMigrationWorker({
    store: spacesMigrationStore,
    publishKem,
    listAssociatedHostIds: async () =>
      (await accounts.associatedPds()).map((host) => host.id),
    readHostHealth: (hostId) => registryRuntime.health.status(hostId),
    listActiveAccounts: (hostIds, limit, before) =>
      accountDirectory.list({ hostIds, status: "active", limit, before }),
    owner: lifecycle?.instanceId ?? "entryway",
    ...spacesMigrationConfig,
    shouldStop: () => lifecycle?.isLeaving() ?? false,
  });
  const accountAccess = createAccountAccess(accounts.storage);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use((_req, res, next) => {
    res.locals.operationId = randomUUID();
    res.setHeader("x-request-id", res.locals.operationId);
    next();
  });
  const adminAuthGuard = createAdminAuthFailureGuard(db);
  const readyAuthGuard = createAdminAuthFailureGuard(db, {
    scope: "ready-auth-ip:serving",
    limit: 60,
    windowMs: 15 * 60_000,
  });
  app.get("/_health", (_req, res) =>
    res.json({
      status: "ok",
      role: "entryway",
    }),
  );
  // Operator readiness diagnostics stay reachable even when the node is
  // draining, unready, or has lost its database connection, while still
  // returning HTTP 503 whenever the node cannot admit traffic.
  app.get("/_ready", async (req, res, next) => {
    try {
      if (req.hostname !== new URL(config.issuer).hostname)
        return res.sendStatus(404);
      if (lifecycle?.instanceId)
        res.setHeader("x-entryway-instance", lifecycle.instanceId);
      res.set("Cache-Control", "no-store");
      const life = lifecycle?.status();
      const probeTimeoutMs = life?.probeTimeoutMs ?? 2_000;
      const gate = await gateOperatorReadyRequest(req, res, {
        db,
        adminPassword: config.adminPassword,
        readyAuthGuard,
        probeTimeoutMs,
      });
      if (!gate.authorized) return;
      const { dbOk } = gate;
      const ready =
        dbOk &&
        (!life || (life.initialized && !life.leaving && !life.unusable));
      const reason = ready
        ? null
        : resolveReadinessReason(life, dbOk, "unavailable");
      let statusLabel = "ready";
      if (!ready) statusLabel = life?.leaving ? "draining" : "unavailable";
      const [pending, diagnostics, authorityPhase, trustStatus] = dbOk
        ? await withDeadline(
            Promise.all([
              db.pendingCounts().catch(() => null),
              db.diagnosticsSummary().catch(() => null),
              registryRuntime.phase.read().catch(() => null),
              pdsRegistryTrustStatus(db, pdsPublicTrust(config)).catch(
                () => null,
              ),
            ]),
            probeTimeoutMs,
            [null, null, null, null],
          )
        : [null, null, null, null];
      res.status(ready ? 200 : 503).json({
        status: statusLabel,
        reason,
        schema: db.schema,
        pending,
        dependencies: {
          database: {
            status: dbOk ? "ready" : "unavailable",
            backend: config.database.backend,
          },
          keyring: {
            status: life?.unusable ? "unusable" : "ready",
          },
          pdsFleet: diagnostics?.pdsFleet ?? null,
          mail: diagnostics
            ? { mode: config.mail?.mode ?? "unconfigured", ...diagnostics.mail }
            : {
                mode: config.mail?.mode ?? "unconfigured",
                status: "unavailable",
              },
        },
        recovery: diagnostics?.recovery ?? null,
        custody: {
          accountBinding: true,
          managedMigration: true,
          externalMigration: {
            operatorFixtureConfigured: Boolean(
              process.env.SOURCE_FIXTURE_URL &&
              process.env.SOURCE_FIXTURE_TOKEN_FILE,
            ),
          },
          trustMismatchedHostIds: trustStatus?.mismatchedHostIds ?? null,
        },
        instance: instanceStatus({
          instanceId: lifecycle?.instanceId,
          deploymentMode: config.database.mode,
          locator: instanceLocator,
        }),
        fingerprint: registryRuntime.configFingerprint("registry-serving"),
        authorityPhase,
      });
    } catch (error) {
      next(error);
    }
  });
  if (lifecycle) {
    app.get("/_readyz", lifecycle.readiness);
    app.use(lifecycle.admission);
  }
  app.get("/.well-known/atproto-did", async (req, res, next) => {
    try {
      const account = await accounts.get(req.hostname);
      if (
        !account ||
        ["deleted", "provisioning", "departed"].includes(account.status) ||
        isTakenDown(account)
      )
        return res.sendStatus(404);
      res.type("text/plain").send(account.did);
    } catch (error) {
      next(error);
    }
  });
  mountChangePasswordRoute({ app });
  app.get("/.well-known/did.json", (_req, res) =>
    res.json({
      "@context": ["https://www.w3.org/ns/did/v1"],
      id: config.serviceDid,
      service: [
        {
          id: "#entryway",
          type: "AtprotoEntryway",
          serviceEndpoint: config.issuer,
        },
      ],
    }),
  );
  // Client origin is a separate application, hosted here only for the spike.
  // It must never expose entryway auth/account routes under its hostname.
  const clientRouter = express.Router();
  if (testClient) {
    const { mountClient } =
      await import("../tests/fixtures/synthetic-client.mjs");
    await mountClient({ app: clientRouter, db, config, ...testClient });
  }
  app.use((req, res, next) => {
    if (req.hostname === new URL(config.clientUrl).hostname)
      return clientRouter(req, res, () => res.sendStatus(404));
    if (req.hostname !== new URL(config.issuer).hostname)
      return res.sendStatus(404);
    next();
  });
  const SPACES_XRPC_PATH =
    /^\/xrpc\/com\.atproto\.(?:space|memberspace)\.[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)*$/;
  const SPACES_NOT_IMPLEMENTED_MESSAGE =
    "Spaces endpoints are not served by Entryway; send requests to the account's PDS origin.";
  const refuseSpacesOrigin = (req, res, next) => {
    if (!SPACES_XRPC_PATH.test(req.path)) return next();
    const failure = requestFailureEvent(
      501,
      { error: "MethodNotImplemented" },
      res.locals.operationId,
    );
    console.error(JSON.stringify(failure));
    return res.status(501).json({
      error: "MethodNotImplemented",
      message: SPACES_NOT_IMPLEMENTED_MESSAGE,
    });
  };
  app.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    return refuseSpacesOrigin(req, res, next);
  });
  const runtimeSettingsStore = createRuntimeSettingsStore(db);
  const resendWebhook = createResendWebhookSettings(db, registryKeyring);
  // Mounted before any body parser: the signature covers the raw bytes. The
  // route answers 404 until an administrator enables it.
  mountResendWebhook({
    app,
    sender: config.mail.sender,
    readSecret: () => resendWebhook.readActiveSecret(),
  });
  mountBrandAssets(app);
  const oauth = await createOAuth({
    app,
    db,
    config,
    accounts,
    accountAccess,
    mail,
    runtimeSettingsStore,
    onSpaceTokenIssued: async (did) => {
      const account = await accounts.get(did);
      if (!account?.pdsId) return;
      await spacesMigrationStore.bumpPriority(did, account.pdsId);
      spacesMigration?.wake();
    },
  });
  const legacy = await createLegacy({ db, config, accounts });
  const security = await createAccountSecurity({
    db,
    config,
    accounts,
    accountAccess,
    oauth,
    legacy,
    mail,
  });
  const pdsAdmin = {
    placement: accounts.placement,
    registryVerifier: accounts.registryVerifier,
  };
  const recordEvent = (event) => db.set("security:events", randomUUID(), event);
  const accountTakedown = createAccountTakedown({
    db,
    storage: accounts.storage,
    get: (id) => accounts.get(id),
    pdsFor: (row) => accounts.pdsFor(row),
    pds: createTakedownClient(pdsAdmin),
    serialized: (did, perform, intent) =>
      accounts.serialized(did, perform, intent),
    assertNoMigration: (did) => accounts.assertNoMigration(did),
    unfinishedMoveTarget: (did) => accounts.unfinishedMoveTarget(did),
    revokeAccount: (did, options) => security.revokeAccount(did, options),
    recordEvent,
    onTakedownReversed: unparkSpacesMigration,
  });
  const contentTakedown = createContentTakedown({
    db,
    get: (did) => accounts.get(did),
    pdsFor: (row) => accounts.pdsFor(row),
    pds: createContentTakedownClient(pdsAdmin),
    recordEvent,
    unfinishedMoveTarget: (did) => accounts.unfinishedMoveTarget(did),
  });
  const protocolOperations = await createProtocolOperations({
    plcMail: mail,
    db,
    config,
    accounts,
  });
  await accounts.setProvisionPolicy({
    reserve: protocolOperations.reserveInvite,
    complete: protocolOperations.completeInvite,
  });
  // One drain store serves the worker, the operator's commands and the status
  // read, and answers for the move: inside the admission of each new drain
  // move, the move asks it whether the run still admits that move. The worker
  // is the only caller of a drain's move; an administrator's move of one
  // account needs no run.
  const drains = createPdsDrainStore(db, registryRuntime.pdsLifecycle);
  const migration = await createAccountMigration({
    custody: accounts.custody,
    transfers: createActiveDidTransferStore(db),
    db,
    config,
    accounts,
    placement: accounts.placement,
    registryVerifier: accounts.registryVerifier,
    legacy,
    security,
    authorizeDrainMove: ({ drainId, did, transferId }) =>
      drains.assertAdmitted(drainId, did, transferId),
    onMoveCompleted: enqueueSpacesMigration,
  });
  const sourceReadable = (id) => registryRuntime.pdsLifecycle.readable(id);
  async function destinationEligible(hostId) {
    try {
      return (await registryRuntime.pdsLifecycle.candidates(hostId)).some(
        (host) => host.hostId === hostId,
      );
    } catch (error) {
      if (error.message === "PdsLifecycleIneligible") return false;
      throw error;
    }
  }
  // The operator's view of a host's drain: its latest run, and for an active
  // run whether moves can start right now. The gate is asked when the status
  // is read; nothing about it is stored. The run and the gate are read in one
  // transaction, so the authority lock is taken once.
  function drainStatus(hostId) {
    return db.transact(async () => {
      const run = await drains.read(hostId);
      if (run?.state !== "active") return { drain: run, gate: null };
      return {
        drain: run,
        gate: {
          sourceReadable: await sourceReadable(hostId),
          destinationEligible: await destinationEligible(run.targetHostId),
        },
      };
    });
  }
  const drainHosts = createHostDrainer({
    hosts: () => registryRuntime.registry.listHosts(),
    drains,
    move: (input) => migration.moveForDrain(input),
    transferStatus: (id) => migration.transferStatus(id),
    abandon: (id) => migration.abandonUnstarted(id),
    sourceReadable,
    destinationEligible,
    observeDeparture: (did, options) => accounts.observeDeparture(did, options),
  });
  // The library sets no timeout, and a hung send would hold the worker forever.
  const PLC_SEND_TIMEOUT_MS = 15_000;
  const rotateKeys = createKeyRotator({
    rotations: registryRuntime.keyRotation,
    async endpointOf(hostId) {
      const host = await registryRuntime.registry.readHost(hostId);
      const revision =
        host?.activeRevision == null
          ? undefined
          : await registryRuntime.registry.readHostRevision(
              hostId,
              host.activeRevision,
            );
      if (!revision) throw new Error("PdsHostRevisionUnavailable");
      return registryPlcEndpoint(
        revision.publicUrl,
        revision.stagedIncomingMigration,
      );
    },
    async pdsSigner(hostId, keyVersion) {
      const hex = await registryRuntime.keyRotation.readKey(hostId, keyVersion);
      return hex
        ? Secp256k1MigrationPlcSigner.fromHex(hex, "pds-plc-rotation")
        : undefined;
    },
    hotSigner: accounts.plcSigner,
    recoveryKey: config.plcRecoveryKeyDid,
    async isOnHost(did, hostId) {
      const row = await accounts.get(did);
      return (
        row?.pdsId === hostId &&
        (row.status === "active" || row.status === "deactivated")
      );
    },
    assertNoMigration: (did) => accounts.assertNoMigration(did),
    readHead: (did) => readSignedHead(accounts.plcClient, did),
    async send(did, operation) {
      let timer;
      try {
        await Promise.race([
          accounts.plcClient.sendOperation(did, operation),
          new Promise((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new PlcError(
                    "CustodyEvidenceUnavailable",
                    "The PLC directory did not answer in time",
                  ),
                ),
              PLC_SEND_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    serialized: (did, perform, intent) =>
      accounts.serialized(did, perform, intent),
    assertActive: () => accounts.ownership.assertActive(),
    shouldStop: () => lifecycle?.isLeaving() ?? false,
  });
  let repairPromise;
  const reconcile = () => {
    if (!repairPromise)
      repairPromise = (async () => [
        ...(await security.reconcileDeletions()),
        ...(await migration.reconcile()),
        ...(await accounts.reconcile()),
        ...(await accountTakedown.reconcile()),
      ])().finally(() => {
        repairPromise = null;
      });
    return repairPromise;
  };
  mountAccountUi({
    app,
    db,
    accounts,
    accountAccess,
    oauth,
    config,
    legacy,
    security,
    migration,
    rateLimit: protocolOperations.rateLimit,
  });
  // The first parser to read a body decides its limit.
  app.post(
    [
      "/xrpc/com.atproto.admin.sendEmail",
      "/xrpc/org.hypercerts.entryway.admin.sendAccountEmail",
    ],
    express.json({ limit: ADMIN_MESSAGE_BODY_LIMIT }),
  );
  const jsonParser = express.json({ limit: "64kb" });
  app.use((req, res, next) =>
    SPACES_XRPC_PATH.test(req.path) ? next() : jsonParser(req, res, next),
  );
  app.use("/admin/pds-registry", (error, _req, _res, next) => {
    if (error.type === "entity.parse.failed")
      return next(
        new HttpError(400, "InvalidRequest", "Invalid registry request"),
      );
    return next(error);
  });
  mountOperationRecoveryRoutes({
    app,
    config,
    ownership: accounts.ownership,
    diagnostics: db,
    adminAuthGuard,
  });
  const incoming = await createIncomingArrival({
    db,
    config,
    accounts,
    legacy,
    oauth,
    onArrivalActivated: enqueueSpacesMigration,
  });
  mountIncomingRoutes({
    app,
    issuer: config.issuer,
    incoming,
    oauth,
    rateLimit: protocolOperations.rateLimit,
    otpPolicy: () => readOtpPolicy(runtimeSettingsStore),
  });
  const adminStore = registryRuntime.adminStore ?? createAdminStore(db);
  const adminKeys = createAdminKeyStore(db);
  const { admin, adminKeyAccess } = await mountXrpc({
    app,
    incoming,
    db,
    config,
    accounts,
    accountAccess,
    oauth,
    legacy,
    security,
    protocolOperations,
    migration,
    accountTakedown,
    contentTakedown,
    forwardRepositoryRead: createRepositoryReader({
      ...pdsAdmin,
      maxBytes: config.migrationMaxBytes ?? 256 * 1024 * 1024,
      stopping: lifecycle?.drainSignal,
    }),
    accountInfo: createAccountInfo({
      accounts,
      accountDirectory,
      readAccountInfos: createAccountInfoClient(pdsAdmin),
      readInviteFacts: protocolOperations.readInviteFacts,
    }),
    adminKeys,
    adminUcanSigner,
    consoleRoleOf: (did) => adminStore.consoleRoleOf(did),
    reconcile,
    adminAuthGuard,
  });
  if (config.adminSeedDid)
    await adminStore.seedInitialAdmin(config.adminSeedDid);
  const retention = createPdsRetention(db);
  const drainApi = {
    start: (hostId, request) => drains.start(hostId, request),
    status: drainStatus,
    cancel: (hostId, drainId, expectedVersion) =>
      drains.cancel(hostId, drainId, expectedVersion),
  };
  mountAdminFeature({
    app,
    config,
    adminStore,
    operatorGroups: createOperatorGroupStore(db),
    adminKeys,
    adminKeyAccess,
    adminUcanSigner,
    runtimeSettingsStore,
    resendWebhook,
    basicAuthGuard: adminAuthGuard,
    trust: () => pdsPublicTrust(config),
    keyring: registryKeyring,
    registry: registryRuntime.registry,
    enrollment: registryRuntime.enrollment,
    health: registryRuntime.health,
    incidents: registryRuntime.incidents,
    retirement: registryRuntime.retirement,
    drain: drainApi,
    phase: registryRuntime.phase,
    keyStatus: () => pdsRegistryKeyStatus(db, registryKeyring),
    checks: registryRuntime.checks,
    retention,
    pdsImport: registryRuntime.pdsImport,
    keyRotation: registryRuntime.keyRotation,
    handleDomainUsage: createHandleDomainUsage(db),
    accountActions: createAdminAccountActions({
      db,
      accounts,
      security,
      protocolOperations,
      accountTakedown,
      migration,
      pdsLifecycle: registryRuntime.pdsLifecycle,
    }),
    invites: createAdminInvites({ db, protocolOperations }),
    accountDirectory,
    accountCredentials: async (did) => {
      const [devices, tokens, grants, sessions, apps] = await Promise.all([
        oauth.stores.listDeviceAccounts({ did }),
        oauth.stores.listAccountTokens(did),
        oauth.stores.listAccountGrants(did),
        legacy.listSessions(did),
        legacy.listAppPasswords(did),
      ]);
      return {
        devices: devices.length,
        oauthSessions: tokens.length,
        oauthGrants: grants.length,
        passwordSessions: sessions.length,
        appPasswords: apps.passwords.length,
      };
    },
    pendingExternalAttempt: (resource) =>
      accounts.ownership.pendingExternal(resource),
    verifyPdsImportBatch: registryRuntime.verifyPdsImportBatch,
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
    registry: registryRuntime.registry,
    enrollment: registryRuntime.enrollment,
    health: registryRuntime.health,
    incidents: registryRuntime.incidents,
    retirement: registryRuntime.retirement,
    drain: drainApi,
    phase: registryRuntime.phase,
    keyStatus: () => pdsRegistryKeyStatus(db, registryKeyring),
    checks: registryRuntime.checks,
    retention,
    outboundCheck: (revision, password) =>
      checkPdsOutbound(revision, config.issuer, password, registryTargets),
  });
  mountPreviewRoutes({
    app,
    isPreviewEnabled: async () =>
      (await runtimeSettingsStore.getSetting("previewRoutesEnabled")) === true,
    isTrustedClient: oauth.isTrustedClient,
    clientMetadataResolver: oauth.clientMetadataResolver,
    clientEmailRenderer: oauth.clientEmailRenderer,
    renderers: {
      emailForm: renderEmailForm,
      codeForm: renderCodeForm,
      signup: renderSignup,
      recovery: renderRecovery,
      chooser: renderAccountChooser,
      consent: renderConsentPage,
    },
  });
  app.get("/", (_req, res) =>
    page(
      res,
      "Your identity, your data",
      renderNotice({
        details: ["Sign in or create an account with Certified."],
        action: { href: "/login", label: "Sign in" },
        links: [{ href: "/account", label: "Account settings" }],
      }).body,
      200,
      { layout: "standalone" },
    ),
  );
  app.use(refuseSpacesOrigin);
  app.use((_req, res) =>
    res.status(404).json({ error: "NotFound", message: "Unknown endpoint" }),
  );
  // eslint-disable-next-line no-unused-vars -- Express requires four-argument error middleware.
  app.use((thrown, req, res, _next) => {
    const error = bodyParserFailure(thrown);
    // Avoid logging requests, credentials, codes, email addresses, or token bodies.
    const status = Number(error.status ?? error.statusCode ?? 500);
    const failure = requestFailureEvent(status, error, res.locals.operationId);
    console.error(JSON.stringify(failure));
    // Authority-lock contention clears within seconds; tell clients to retry.
    if (failure.code === "AuthorityBusy") res.set("Retry-After", "1");
    else if (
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
  return { app, reconcile, drainHosts, rotateKeys, spacesMigration };
}

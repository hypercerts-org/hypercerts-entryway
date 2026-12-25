import { mkdirSync } from "node:fs";
import { loadConfig } from "./config.mjs";
import { createApp } from "./app.mjs";
import {
  createRegistryBootstrap,
  sandboxTestClientOption,
} from "./compose-registry-bootstrap.mjs";
import { openDatabase } from "./database/connection.js";
import { createMailFeature } from "./mail/create-mail.js";
import { createMailOutbox } from "./database/drizzle/mail-outbox.js";
import { createSmtpMailTransport } from "./mail/smtp.js";
import { createLifecycle } from "./http/lifecycle.js";
import { readInstanceLocator } from "./http/instance-status.js";
import { readApplicationIdentity } from "./http/config-fingerprint.js";
import { UcanRootSigner } from "./http/ucan/root-signer.js";
import { loadPdsRegistryVerifier } from "./pds/registry-targets.mjs";
import { loadPdsHealthContacts } from "./mail/pds-health-contacts.js";
import {
  bootstrapPdsRegistryKeyring,
  verifyAuthorityIdentity,
} from "./database/pds-registry-bootstrap.js";
import { createOAuthExpiry } from "./database/drizzle/oauth-state-rows.js";

// The key leaves the configuration here, so nothing that receives `config`
// can read it.
const { adminUcanSigningKey, ...config } = await loadConfig();
const adminUcanSigner =
  adminUcanSigningKey && (await UcanRootSigner.fromHex(adminUcanSigningKey));
const dataDir = process.env.STATE_DIRECTORY ?? "/data";
mkdirSync(dataDir, { recursive: true });
const db = await openDatabase(config.database);
let registryKeyring, registryTargets, healthContacts;
try {
  ({ keyring: registryKeyring } = await bootstrapPdsRegistryKeyring(
    db,
    process.env.PDS_REGISTRY_KEYRING_FILE,
  ));
  await verifyAuthorityIdentity(db, {
    issuer: config.issuer,
    serviceDid: config.serviceDid,
  });
  healthContacts = await loadPdsHealthContacts(
    process.env.PDS_HEALTH_CONTACTS_FILE,
  );
  registryTargets = await loadPdsRegistryVerifier(
    process.env.PDS_REGISTRY_TARGETS_FILE,
    process.env.PDS_REGISTRY_CA_FILE,
  );
} catch (error) {
  await db.close();
  throw error;
}
const lifecycle = createLifecycle({
  probe: db.probe,
  configuration: config.lifecycle,
});
const instanceLocator = readInstanceLocator(process.env);
let fingerprint;
let app,
  reconcile,
  drainHosts,
  rotateKeys,
  spacesMigration,
  mail,
  sampleHealth,
  processHealthNotices,
  sweepHealth,
  checkRegistryKeys;
{
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring,
    registryTargets,
    healthContacts,
    workerId: lifecycle.instanceId,
    instanceLocator,
    application: readApplicationIdentity(process.env),
    adminUcanSigner,
  });
  ({ sampleHealth, processHealthNotices, sweepHealth, checkRegistryKeys } =
    runtime);
  await runtime.seedAdmin();
  const serving = (await runtime.phase.read()).phase !== "bootstrap";
  fingerprint = runtime.configFingerprint(
    serving ? "registry-serving" : "bootstrap",
  );
  if (!serving) app = runtime.app;
  else {
    mail = createMailFeature({
      workerId: lifecycle.instanceId,
      outbox: createMailOutbox(db),
      transport: createSmtpMailTransport(config.mail),
    });
    const created = await createApp({
      config,
      db,
      mail,
      lifecycle,
      registryKeyring,
      registryTargets,
      registryRuntime: runtime,
      // Sandbox test client only (ENTRYWAY_TEST_CLIENT=1); never set it in a
      // deployment.
      testClient: await sandboxTestClientOption(process.env, runtime.placement),
      instanceLocator,
      adminUcanSigner,
    });
    ({ app, reconcile, drainHosts, rotateKeys, spacesMigration } = created);
  }
}
lifecycle.initialize();
const server = app.listen(Number(process.env.PORT ?? 3000), "0.0.0.0", () =>
  console.log(
    JSON.stringify({
      event: "entryway.started",
      issuer: config.issuer,
      instanceId: lifecycle.instanceId,
      deploymentMode: config.database.mode,
      databaseBackend: config.database.backend,
      ...instanceLocator,
      fingerprint,
    }),
  ),
);
const runWorker = (name, work) => {
  void lifecycle.runWorker(name, work).catch(() => {
    console.error(
      JSON.stringify({
        event: "worker.failed",
        worker: name,
        code: "WorkerFailed",
      }),
    );
  });
};
// Shared durable claims protect independent processes. Local tracking coalesces
// scheduling and lets shutdown wait for admitted work, including SMTP delivery.
let repairTimer,
  drainTimer,
  rotationTimer,
  spacesMigrationTimer,
  mailTimer,
  expiryTimer,
  healthTimer,
  healthNoticeTimer,
  healthSweepTimer,
  keyringTimer;
if (sweepHealth) {
  runWorker("pds-health-sweep", sweepHealth);
  healthSweepTimer = setInterval(
    () => runWorker("pds-health-sweep", sweepHealth),
    config.pdsHealth.intervalMs,
  ).unref();
}
if (processHealthNotices) {
  runWorker("pds-health-notices", processHealthNotices);
  healthNoticeTimer = setInterval(
    () => runWorker("pds-health-notices", processHealthNotices),
    config.pdsHealth.intervalMs,
  ).unref();
}
if (sampleHealth) {
  runWorker("pds-health", sampleHealth);
  healthTimer = setInterval(
    () => runWorker("pds-health", sampleHealth),
    config.pdsHealth.intervalMs,
  ).unref();
}
// One process cannot fall behind itself; only several nodes can disagree
// about the registry keyring.
if (config.database.mode === "multi-node") {
  runWorker("registry-keyring", checkRegistryKeys);
  keyringTimer = setInterval(
    () => runWorker("registry-keyring", checkRegistryKeys),
    config.pdsHealth.intervalMs,
  ).unref();
}
if (mail) {
  runWorker("mail", () => mail.retryPending());
  repairTimer = setInterval(
    () => runWorker("reconciliation", reconcile),
    30_000,
  ).unref();
  runWorker("pds-drain", drainHosts);
  drainTimer = setInterval(
    () => runWorker("pds-drain", drainHosts),
    30_000,
  ).unref();
  runWorker("plc-key-rotation", rotateKeys);
  rotationTimer = setInterval(
    () => runWorker("plc-key-rotation", rotateKeys),
    30_000,
  ).unref();
  if (spacesMigration && config.spacesMigration.enabled) {
    const runSpacesMigration = () =>
      runWorker("spaces-kem-migration", spacesMigration.runPass);
    spacesMigration.setWake(runSpacesMigration);
    runSpacesMigration();
    spacesMigrationTimer = setInterval(runSpacesMigration, 5_000).unref();
  }
  mailTimer = setInterval(
    () => runWorker("mail", () => mail.retryPending()),
    30_000,
  ).unref();
  const removeExpired = createOAuthExpiry(db, lifecycle.isLeaving);
  runWorker("oauth-expiry", removeExpired);
  expiryTimer = setInterval(
    () => runWorker("oauth-expiry", removeExpired),
    60_000,
  ).unref();
}
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // stop() reports draining at once and keeps serving for
    // SHUTDOWN_WITHDRAWAL_MS; workers stop being scheduled below.
    clearInterval(repairTimer);
    clearInterval(drainTimer);
    clearInterval(rotationTimer);
    clearInterval(spacesMigrationTimer);
    spacesMigration?.stop();
    clearInterval(mailTimer);
    clearInterval(expiryTimer);
    clearInterval(healthTimer);
    clearInterval(healthNoticeTimer);
    clearInterval(healthSweepTimer);
    clearInterval(keyringTimer);
    sampleHealth?.stop();
    sweepHealth?.stop();
    void lifecycle
      .stop(server, () => db.close())
      .then((outcome) => {
        console.log(
          JSON.stringify({
            event: "entryway.stopped",
            outcome,
            instanceId: lifecycle.instanceId,
            ...instanceLocator,
          }),
        );
        // Deadline exit never marks durable work complete or frees its admission.
        process.exit(outcome === "complete" ? 0 : 1);
      })
      .catch(() => {
        console.error(
          JSON.stringify({
            event: "entryway.stop.failed",
            code: "ShutdownFailed",
          }),
        );
        process.exit(1);
      });
  });

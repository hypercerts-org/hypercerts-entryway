import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { Secp256k1Keypair } from "@atproto/crypto";
import { testDatabaseConfiguration } from "./database-fixture.mjs";
import { testLifecycleConfiguration } from "./lifecycle-fixture.mjs";
import { seedRegistry } from "./registry-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { createApp } from "../../dist/src/app.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";

export const applicationIssuer = "https://entryway.example.test";

/**
 * The real application assembly (registration order, composition, error
 * handling) over a real database and a seeded registry of two PDS hosts.
 * Nothing is stubbed but outbound mail delivery, which goes to `transport`.
 *
 * `cleanup` registers a callback to run when the caller is done: pass
 * `t.after` or a function that records it. `probe(timeout, db)` replaces the
 * lifecycle's readiness probe, which by default asks the database. Returns the pieces
 * a test needs, and `listen(app)` to serve an Express app on a free port.
 * `configuration` is spread last into the process configuration, so a test can
 * override any setting. `startNode` assembles the application once more on the
 * same database, as another node of the deployment does.
 */
export async function assembleApplication({
  cleanup,
  transport,
  probe,
  seedOptions = {},
  instanceLocator,
  configuration = {},
  adminUcanSigner,
}) {
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      { format: "jwk" },
    ),
    alg: "ES256K",
  };
  const pds = (id) => ({
    id,
    url: `https://${id}.example.test/`,
    internalUrl: `https://${id}.example.test/`,
    did: `did:web:${id}.example.test`,
    adminPassword: randomBytes(16).toString("hex"),
  });
  const hosts = [pds("pds1"), pds("pds2")];
  const config = {
    issuer: applicationIssuer,
    serviceDid: "did:web:entryway.example.test",
    clientUrl: "https://client.example.test",
    handleDomains: [".example.test"],
    plcUrl: "https://plc.invalid",
    jwtJwk,
    jwtPublicHex: `04${Buffer.from(jwtJwk.x, "base64url").toString("hex")}${Buffer.from(jwtJwk.y, "base64url").toString("hex")}`,
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: offline.did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(16).toString("hex"),
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
    database: { backend: "sqlite", mode: "multi-node" },
    ...configuration,
  };
  const db = await openDatabase(await testDatabaseConfiguration());
  cleanup(() => db.close());
  const seeded = await seedRegistry(db, hosts, {
    trust: pdsPublicTrust(config),
    ...seedOptions,
  });
  const mail = createMailFeature({ outbox: createMailOutbox(db), transport });
  const lifecycle = createLifecycle({
    probe: (timeout) =>
      (probe ?? ((_, open) => open.probe(timeout)))(timeout, db),
    configuration: testLifecycleConfiguration,
  });
  lifecycle.initialize();
  const startNode = async () => {
    const shared = {
      config,
      db,
      lifecycle,
      registryKeyring: seeded.keyring,
      registryTargets: seeded.verifier,
      instanceLocator,
      adminUcanSigner,
    };
    const runtime = createRegistryBootstrap(shared);
    const { app } = await createApp({
      ...shared,
      mail,
      registryRuntime: runtime,
    });
    return { app, runtime };
  };
  const { app, runtime } = await startNode();
  const listen = async (served) => {
    const server = served.listen(0, "127.0.0.1");
    cleanup(() => new Promise((resolve) => server.close(resolve)));
    await once(server, "listening");
    return server;
  };
  return {
    app,
    runtime,
    config,
    hosts,
    db,
    seeded,
    mail,
    lifecycle,
    listen,
    startNode,
  };
}

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Secp256k1Keypair } from "@atproto/crypto";

const worker = fileURLToPath(
  new URL("../support/pds-qualification-startup-worker.mjs", import.meta.url),
);
const controllerError = "InvalidPdsQualificationControllerConfiguration";
const operatorError = "InvalidPdsQualificationOperatorsConfiguration";
const result = (status, challenge = false) => ({ status, challenge });

async function startupFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "qualification-startup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = (name) => join(directory, name);
  const save = async (name, value) => {
    const file = path(name);
    await writeFile(file, JSON.stringify(value), { mode: 0o600 });
    return file;
  };
  const clientKey = path("test-client.key");
  const clientCert = path("test-client.pem");
  // Startup only parses PEM and checks key correspondence. No controller is contacted.
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=entryway-startup-test",
      "-keyout",
      clientKey,
      "-out",
      clientCert,
    ],
    { stdio: "ignore", timeout: 5000 },
  );
  const pem = await readFile(clientCert, "utf8");
  const { publicKey } = generateKeyPairSync("ed25519");
  const recovery = await Secp256k1Keypair.create();
  const operator = `ewqo_${randomBytes(32).toString("hex")}`;
  const serviceConfig = await save("service.json", {
    pds: [],
    issuer: "https://startup.example.test",
    plcRecoveryKeyDid: recovery.did(),
    adminPassword: randomBytes(32).toString("base64url"),
  });
  const registryKeyring = await save("keyring.json", {
    activeKeyId: "test-key",
    keys: { "test-key": randomBytes(32).toString("base64") },
  });
  const controller = await save("controller.json", {
    endpoint: "https://controller.example.test",
    dialAddress: "192.0.2.1",
    ca: pem,
    clientCertificate: pem,
    clientPrivateKey: await readFile(clientKey, "utf8"),
    issuer: "test-controller",
    authorityId: "test-fleet",
    callerId: "test-entryway",
    signingKeys: {
      "test-key": publicKey.export({ type: "spki", format: "pem" }),
    },
    timeoutMs: 1000,
    hosts: [
      {
        hostId: "startup-host",
        deploymentId: "test-deployment",
        controllerEpoch: "test-epoch",
      },
    ],
  });
  const malformedController = await save("malformed-controller.json", {
    endpoint: "https://controller.example.test",
  });
  const operators = await save("operators.json", {
    "startup-host": createHash("sha256").update(operator).digest("hex"),
  });
  return {
    path,
    serviceConfig,
    registryKeyring,
    controller,
    malformedController,
    operators,
    operator,
  };
}

test("main composes controller and qualification operator startup without opening a listener", async (t) => {
  const fixture = await startupFixture(t);
  const run = (
    name,
    { mode = "registry-bootstrap", controller, operators },
  ) => {
    const child = spawnSync(process.execPath, [worker], {
      encoding: "utf8",
      timeout: 8000,
      env: {
        SERVICE_CONFIG_PATH: fixture.serviceConfig,
        STATE_DIRECTORY: fixture.path(name),
        DATABASE_BACKEND: "sqlite",
        AUTHORITY_MODE: mode,
        PDS_REGISTRY_KEYRING_FILE: fixture.registryKeyring,
        ...(controller
          ? { PDS_QUALIFICATION_CONTROLLER_FILE: controller }
          : {}),
        ...(operators ? { PDS_QUALIFICATION_OPERATORS_FILE: operators } : {}),
        STARTUP_FIXTURE_OPERATOR: fixture.operator,
      },
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    return { exit: child.status, observed: JSON.parse(child.stdout) };
  };
  const cases = [
    [
      "valid controller and operators: host authentication gates issuance; consumption is mounted",
      { controller: fixture.controller, operators: fixture.operators },
      {
        exit: 0,
        observed: {
          form: result(401, true),
          anonymousIssue: result(401),
          operatorIssue: result(400),
          consume: result(403),
        },
      },
    ],
    [
      "controller only: consumption is mounted and issuance is absent",
      { controller: fixture.controller },
      {
        exit: 0,
        observed: {
          form: result(404),
          anonymousIssue: result(404),
          operatorIssue: result(404),
          consume: result(403),
        },
      },
    ],
    [
      "controller outside registry mode: startup refuses controller configuration",
      { mode: "static", controller: fixture.controller },
      {
        exit: 1,
        observed: { startupError: controllerError },
      },
    ],
    [
      "operators without controller: startup refuses operator configuration",
      { operators: fixture.operators },
      {
        exit: 1,
        observed: { startupError: operatorError },
      },
    ],
    [
      "malformed controller file: startup refuses controller configuration",
      { controller: fixture.malformedController },
      {
        exit: 1,
        observed: { startupError: controllerError },
      },
    ],
  ];
  for (const [index, [name, settings, expected]] of cases.entries()) {
    let passed = false;
    await t.test(name, (caseContext) => {
      const observed = run(`case-${index}`, settings);
      caseContext.diagnostic(JSON.stringify(observed));
      assert.deepEqual(observed, expected);
      passed = true;
    });
    if (!passed) break;
  }
});

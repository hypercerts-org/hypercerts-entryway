import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfig,
  loadServiceConfiguration,
  loadOAuthClientPolicy,
  loadSmtpConfiguration,
  loadOperationLeaseConfiguration,
} from "../dist/src/config.mjs";
import { Secp256k1Keypair } from "@atproto/crypto";

test("OAuth client policy keeps file configuration when variables are unset", () => {
  assert.deepEqual(loadOAuthClientPolicy({}), {});
});

test("OAuth trusted clients are one comma-separated Entryway-wide list", () => {
  for (const [value, expected] of [
    [
      " https://a.example/client-metadata.json,,https://b.example/client-metadata.json ",
      [
        "https://a.example/client-metadata.json",
        "https://b.example/client-metadata.json",
      ],
    ],
    ["", []],
    [",", []],
  ])
    assert.deepEqual(
      loadOAuthClientPolicy({ OAUTH_TRUSTED_CLIENTS: value }).trustedClientIds,
      expected,
      JSON.stringify(value),
    );
});

test("trusted client entries that are not exact https client_id URLs fail startup without echoing them", () => {
  for (const entry of [
    "http://a.example/client-metadata.json",
    "a.example/client-metadata.json",
    "https://a.example/client-metadata.json,not-a-url-secret",
    "https://a.example",
    "https://A.example/client-metadata.json",
    "https://a.example:443/client-metadata.json",
    "https://a.example/client-metadata.json/",
    "https://user:pass@a.example/client-metadata.json",
    "https://a.example/client-metadata.json#x",
  ])
    assert.throws(
      () => loadOAuthClientPolicy({ OAUTH_TRUSTED_CLIENTS: entry }),
      (error) =>
        error.code === "InvalidOAuthClientPolicy" &&
        !error.message.includes("secret") &&
        !error.message.includes("a.example"),
      entry,
    );
});

test("operation lease keeps the built-in default when unset", () => {
  assert.deepEqual(loadOperationLeaseConfiguration({}), {});
});

test("operation lease renews within a quarter of a short lease", () => {
  assert.deepEqual(
    loadOperationLeaseConfiguration({ OPERATION_LEASE_MS: "15000" }),
    { leaseMs: 15_000, heartbeatMs: 3_750 },
  );
  assert.deepEqual(
    loadOperationLeaseConfiguration({ OPERATION_LEASE_MS: "600000" }),
    { leaseMs: 600_000, heartbeatMs: 30_000 },
  );
});

test("invalid operation leases fail startup with a stable code", () => {
  for (const value of ["", "abc", "4999", "600001", "15000.5"])
    assert.throws(
      () => loadOperationLeaseConfiguration({ OPERATION_LEASE_MS: value }),
      (error) => error.code === "InvalidOperationLeaseConfiguration",
      value,
    );
});

test("SMTP configuration preserves private capture and requires explicit private relays", () => {
  assert.deepEqual(loadSmtpConfiguration({}), {
    mode: "private",
    host: "mail-capture",
    port: 2525,
    sender: "Entryway sandbox <entryway@entryway.test>",
  });
  assert.equal(
    loadSmtpConfiguration({
      MAIL_SMTP_MODE: "private",
      MAIL_SMTP_HOST: "internal-relay",
    }).host,
    "internal-relay",
  );
  assert.throws(
    () => loadSmtpConfiguration({ MAIL_SMTP_HOST: "internal-relay" }),
    { code: "InvalidSmtpConfiguration" },
  );
});

test("SMTP TLS configuration requires complete credentials and never echoes values", () => {
  const valid = {
    MAIL_SMTP_MODE: "tls",
    MAIL_SMTP_HOST: "relay.example",
    MAIL_SMTP_PORT: "465",
    MAIL_SMTP_USER: "private-user",
    MAIL_SMTP_PASSWORD: "private-password",
    MAIL_FROM: "sender@example.test",
  };
  assert.equal(loadSmtpConfiguration(valid).mode, "tls");
  for (const invalid of [
    { ...valid, MAIL_SMTP_USER: "" },
    { ...valid, MAIL_SMTP_PASSWORD: "" },
    { ...valid, MAIL_SMTP_HOST: "" },
    { ...valid, MAIL_SMTP_PORT: "" },
    { ...valid, MAIL_FROM: "" },
    { ...valid, MAIL_FROM: "x\r\nbcc: secret" },
    { MAIL_SMTP_MODE: "private", MAIL_SMTP_USER: "private-user" },
    { MAIL_SMTP_MODE: "private", MAIL_SMTP_PASSWORD: "private-password" },
    { ...valid, MAIL_SMTP_MODE: "bad" },
  ])
    assert.throws(
      () => loadSmtpConfiguration(invalid),
      (error) =>
        error.code === "InvalidSmtpConfiguration" &&
        !/private|secret|example/.test(error.message),
    );
});

test("SMTP sender is exactly one supported mailbox", () => {
  const base = {
    MAIL_SMTP_MODE: "tls",
    MAIL_SMTP_HOST: "relay.example",
    MAIL_SMTP_PORT: "465",
    MAIL_SMTP_USER: "user",
    MAIL_SMTP_PASSWORD: "password",
  };
  for (const sender of [
    "sender@example.test",
    "Entryway Support <sender@example.test>",
    "alerts+ops@relay.example",
  ])
    assert.equal(
      loadSmtpConfiguration({ ...base, MAIL_FROM: sender }).sender,
      sender,
    );
  for (const sender of [
    "secret",
    "secret@",
    "@example.test",
    "a..b@example.test",
    "a@-example.test",
    "a@example..test",
    "a@example.test,b@example.test",
    "Name <a@example.test>, b@example.test",
    "a@example.test>",
    "Name <a@example.test",
    "Name\n<a@example.test>",
    "a\u0000@example.test",
    `${"a".repeat(65)}@example.test`,
    `a@${"b".repeat(64)}.test`,
  ])
    assert.throws(
      () => loadSmtpConfiguration({ ...base, MAIL_FROM: sender }),
      (error) =>
        error.code === "InvalidSmtpConfiguration" &&
        !error.message.includes(sender),
    );
});

const serviceVariables = {
  OAUTH_ISSUER_URL: "https://entryway.example.org",
  SERVICE_DID: "did:web:entryway.example.org",
  OAUTH_CLIENT_URL: "https://app.example.org",
  SERVICE_HANDLE_DOMAINS: ".users.example.org",
  PLC_DIRECTORY_URL: "https://plc.directory",
  JWT_SIGNING_KEY_JWK:
    '{"kty":"EC","crv":"secp256k1","x":"x-coordinate","y":"y-coordinate","d":"private-d","alg":"ES256K"}',
  JWT_PUBLIC_KEY_HEX: "02public",
  OAUTH_DPOP_SECRET: "dpop-private",
  PLC_ROTATION_KEY_HEX: "rotation-private",
  PLC_ROTATION_KEY_DID: "did:key:rotation",
  PLC_RECOVERY_KEY_DID: (await Secp256k1Keypair.create()).did(),
  BETTER_AUTH_SECRET: "auth-private",
  ADMIN_PASSWORD: "admin-private",
};
const serviceKeys = Object.keys(serviceVariables);
const withoutJwk = { ...serviceVariables };
delete withoutJwk.JWT_SIGNING_KEY_JWK;

/**
 * Let one test swap the service variables as often as it needs; the original
 * environment returns once, when the test ends.
 */
function serviceEnvironment(t) {
  const names = [
    "SERVICE_CONFIG_PATH",
    "INVITE_CODE_REQUIRED",
    "ADMIN_UCAN_SIGNING_KEY",
    "HISTORICAL_PLC_ROTATION_KEY_DIDS",
    "HISTORICAL_PLC_RECOVERY_KEY_DIDS",
    ...serviceKeys,
  ];
  const previous = Object.fromEntries(
    names.map((name) => [name, process.env[name]]),
  );
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return (env) => {
    for (const name of names) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  };
}

test("startup rejects obsolete static hosts and invalid administrator passwords", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-config-"));
  const path = join(directory, "config.json");
  const setEnvironment = serviceEnvironment(t);
  setEnvironment({ SERVICE_CONFIG_PATH: path });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const pds of [[], null, [{ id: "obsolete" }]]) {
    writeFileSync(path, JSON.stringify({ pds, adminPassword: "valid" }));
    await assert.rejects(loadConfig(), {
      code: "StaticPdsConfigurationUnsupported",
    });
  }
  for (const adminPassword of [undefined, "", "  ", "\ud800"]) {
    writeFileSync(path, JSON.stringify({ adminPassword }));
    await assert.rejects(loadConfig(), {
      code: "InvalidAdministratorConfiguration",
    });
  }
});

test("service configuration comes from variables alone", async (t) => {
  const setEnvironment = serviceEnvironment(t);
  setEnvironment(serviceVariables);
  const config = await loadConfig();
  assert.equal(config.issuer, "https://entryway.example.org");
  assert.equal(config.serviceDid, "did:web:entryway.example.org");
  assert.equal(config.clientUrl, "https://app.example.org");
  assert.deepEqual(config.handleDomains, [".users.example.org"]);
  assert.equal(config.plcUrl, "https://plc.directory");
  assert.equal(config.jwtJwk.alg, "ES256K");
  assert.equal(config.jwtPublicHex, "02public");
  assert.equal(config.plcRotationKeyHex, "rotation-private");
  assert.equal(config.plcRotationKeyDid, "did:key:rotation");
  assert.equal(config.plcRecoveryKeyDid, serviceVariables.PLC_RECOVERY_KEY_DID);
  assert.equal(config.dpopSecret, "dpop-private");
  assert.equal(config.betterAuthSecret, "auth-private");
  assert.equal(config.adminPassword, "admin-private");
  assert.equal(config.inviteCodeRequired, undefined);
  assert.equal(
    loadServiceConfiguration(
      { ...serviceVariables, INVITE_CODE_REQUIRED: "false" },
      { inviteCodeRequired: true },
    ).inviteCodeRequired,
    false,
  );
  assert.deepEqual(
    loadServiceConfiguration(
      {
        ...serviceVariables,
        SERVICE_HANDLE_DOMAINS: " , .a.example, ,.b.example,",
      },
      {},
    ).handleDomains,
    [".a.example", ".b.example"],
  );
});

test("the file sets the limits of a managed move, which have no variable", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-config-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "config.json");
  const limits = { migrationMaxBlobs: 5000, migrationMaxBytes: 1_073_741_824 };
  writeFileSync(path, JSON.stringify(limits));
  serviceEnvironment(t)({ SERVICE_CONFIG_PATH: path, ...serviceVariables });
  const { migrationMaxBlobs, migrationMaxBytes } = await loadConfig();
  assert.deepEqual({ migrationMaxBlobs, migrationMaxBytes }, limits);
});

test("a limit of a managed move that is no positive whole number stops startup without its value", () => {
  for (const key of ["migrationMaxBlobs", "migrationMaxBytes"])
    for (const value of ["5000", "5,000", 0, -5000, 5000.5, 2 ** 53, null, [1]])
      assert.throws(
        () => loadServiceConfiguration(serviceVariables, { [key]: value }),
        {
          code: "InvalidServiceConfiguration",
          message: `${key} must be a positive whole number`,
        },
        `${key} ${JSON.stringify(value)}`,
      );
});

test("a set variable replaces its file key and an unset one keeps it", () => {
  const file = {
    issuer: "https://file.example.org",
    serviceDid: "did:web:entryway.example.org",
    clientUrl: "https://app.example.org",
    handleDomains: [".file.example.org"],
    plcUrl: "https://plc.directory",
    jwtJwk: { kty: "file" },
    jwtPublicHex: "02public",
    plcRotationKeyHex: "rotation-private",
    plcRotationKeyDid: "did:key:rotation",
    plcRecoveryKeyDid: "did:key:recovery",
    dpopSecret: "dpop-private",
    betterAuthSecret: "auth-private",
    adminPassword: "admin-private",
    inviteCodeRequired: true,
    publicHandles: ["file.example.org"],
  };
  const merged = loadServiceConfiguration({}, file);
  assert.deepEqual(merged, file);
  assert.notEqual(merged, file);
  assert.deepEqual(
    loadServiceConfiguration(
      { OAUTH_ISSUER_URL: "https://variable.example.org" },
      file,
    ),
    { ...file, issuer: "https://variable.example.org" },
  );
  assert.deepEqual(loadServiceConfiguration({}, file), file);
});

test("invalid service variables fail with a stable code that names the variable and never the value", () => {
  const failures = [
    [
      { ...serviceVariables, JWT_SIGNING_KEY_JWK: "{not-json-private" },
      "JWT_SIGNING_KEY_JWK must be a JSON object",
    ],
    [
      { ...serviceVariables, JWT_SIGNING_KEY_JWK: '["array-private"]' },
      "JWT_SIGNING_KEY_JWK must be a JSON object",
    ],
    [
      { ...serviceVariables, JWT_SIGNING_KEY_JWK: "null" },
      "JWT_SIGNING_KEY_JWK must be a JSON object",
    ],
    [
      { ...serviceVariables, INVITE_CODE_REQUIRED: "yes-private" },
      "INVITE_CODE_REQUIRED must be exactly true or false",
    ],
    [
      { ...serviceVariables, INVITE_CODE_REQUIRED: "TRUE" },
      "INVITE_CODE_REQUIRED must be exactly true or false",
    ],
    [
      { ...serviceVariables, INVITE_CODE_REQUIRED: "" },
      "INVITE_CODE_REQUIRED must be exactly true or false",
    ],
  ];
  for (const [env, message] of failures) {
    assert.throws(
      () => loadServiceConfiguration(env, {}),
      (error) =>
        error.code === "InvalidServiceConfiguration" &&
        error.message === message,
      message,
    );
  }
  const withoutRecovery = { ...serviceVariables };
  delete withoutRecovery.PLC_RECOVERY_KEY_DID;
  const withoutPublicKeyAndIssuer = {
    ...serviceVariables,
    OAUTH_ISSUER_URL: "",
  };
  delete withoutPublicKeyAndIssuer.JWT_PUBLIC_KEY_HEX;
  for (const [env, names] of [
    [withoutRecovery, "PLC_RECOVERY_KEY_DID"],
    [withoutPublicKeyAndIssuer, "OAUTH_ISSUER_URL, JWT_PUBLIC_KEY_HEX"],
    [withoutJwk, "JWT_SIGNING_KEY_JWK"],
    [
      { ...serviceVariables, SERVICE_HANDLE_DOMAINS: " , ," },
      "SERVICE_HANDLE_DOMAINS",
    ],
  ]) {
    assert.throws(
      () => loadServiceConfiguration(env, {}),
      (error) =>
        error.code === "InvalidServiceConfiguration" &&
        error.message === `Missing or empty required variables: ${names}`,
      names,
    );
  }
  assert.doesNotThrow(() => loadServiceConfiguration(serviceVariables, {}));
});

test("startup without a configuration file requires every service variable", async (t) => {
  const setEnvironment = serviceEnvironment(t);
  setEnvironment({
    ...serviceVariables,
    JWT_SIGNING_KEY_JWK: "{secret-value",
  });
  await assert.rejects(loadConfig(), (error) => {
    assert.equal(error.code, "InvalidServiceConfiguration");
    assert.ok(!error.message.includes("secret-value"));
    return true;
  });
  setEnvironment(withoutJwk);
  await assert.rejects(loadConfig(), {
    code: "InvalidServiceConfiguration",
    message: "Missing or empty required variables: JWT_SIGNING_KEY_JWK",
  });
  setEnvironment({ ADMIN_PASSWORD: "admin-private" });
  await assert.rejects(loadConfig(), { code: "InvalidServiceConfiguration" });
});
test("a configuration file that is not a JSON object fails without quoting it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-config-"));
  const path = join(directory, "config.json");
  const setEnvironment = serviceEnvironment(t);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const content of [
    '{"adminPassword": "file-private-token",',
    "null",
    '"file-private-token"',
  ]) {
    writeFileSync(path, content);
    setEnvironment({ SERVICE_CONFIG_PATH: path, ...serviceVariables });
    await assert.rejects(loadConfig(), (error) => {
      assert.equal(error.code, "InvalidServiceConfiguration");
      assert.equal(
        error.message,
        "The file named by SERVICE_CONFIG_PATH must be a JSON object",
      );
      assert.ok(!error.message.includes("file-private-token"));
      assert.ok(!error.message.includes(path));
      return true;
    });
  }
});

test("a missing configuration file fails without quoting its path", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "entryway-config-"));
  const path = join(directory, "absent.json");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const setEnvironment = serviceEnvironment(t);
  setEnvironment({ SERVICE_CONFIG_PATH: path, ...serviceVariables });
  await assert.rejects(loadConfig(), (error) => {
    assert.equal(error.code, "InvalidServiceConfiguration");
    assert.equal(
      error.message,
      "The file named by SERVICE_CONFIG_PATH cannot be read",
    );
    assert.ok(!error.message.includes(path));
    assert.ok(!error.message.includes("ENOENT"));
    return true;
  });
});

test("historical PLC rotation and recovery keys parse from env and validate JSON arrays without echoing values", async (t) => {
  const [rotA, rotB, recA] = await Promise.all([
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
  ]);
  const setEnvironment = serviceEnvironment(t);

  // Valid comma-separated env vars trim whitespace and ignore empty entries.
  setEnvironment({
    ...serviceVariables,
    HISTORICAL_PLC_ROTATION_KEY_DIDS: ` ${rotA.did()} , , ${rotB.did()} , `,
    HISTORICAL_PLC_RECOVERY_KEY_DIDS: `  ${recA.did()} , `,
  });
  const fromEnv = await loadConfig();
  assert.deepEqual(fromEnv.historicalPlcRotationKeyDids, [
    rotA.did(),
    rotB.did(),
  ]);
  assert.deepEqual(fromEnv.historicalPlcRecoveryKeyDids, [recA.did()]);

  // Empty comma-separated env var yields an empty array cleanly.
  setEnvironment({
    ...serviceVariables,
    HISTORICAL_PLC_ROTATION_KEY_DIDS: " , ",
    HISTORICAL_PLC_RECOVERY_KEY_DIDS: "",
  });
  const emptyEnv = await loadConfig();
  assert.deepEqual(emptyEnv.historicalPlcRotationKeyDids, []);
  assert.deepEqual(emptyEnv.historicalPlcRecoveryKeyDids, []);

  // Malformed did:key in env fails closed without echoing the raw value.
  for (const field of [
    "HISTORICAL_PLC_ROTATION_KEY_DIDS",
    "HISTORICAL_PLC_RECOVERY_KEY_DIDS",
  ]) {
    setEnvironment({
      ...serviceVariables,
      [field]: `${rotA.did()},not-a-valid-secret-key`,
    });
    await assert.rejects(loadConfig(), (error) => {
      assert.equal(error.code, "InvalidServiceConfiguration");
      assert.ok(!error.message.includes("not-a-valid-secret-key"));
      assert.ok(!error.message.includes(rotA.did()));
      return true;
    });
  }

  // SERVICE_CONFIG_PATH JSON arrays validate cleanly; non-arrays and invalid elements fail closed.
  const directory = mkdtempSync(join(tmpdir(), "entryway-config-hist-"));
  const path = join(directory, "config.json");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  writeFileSync(
    path,
    JSON.stringify({
      historicalPlcRotationKeyDids: [rotA.did()],
      historicalPlcRecoveryKeyDids: [recA.did()],
    }),
  );
  setEnvironment({ SERVICE_CONFIG_PATH: path, ...serviceVariables });
  const fromFile = await loadConfig();
  assert.deepEqual(fromFile.historicalPlcRotationKeyDids, [rotA.did()]);
  assert.deepEqual(fromFile.historicalPlcRecoveryKeyDids, [recA.did()]);

  for (const field of [
    "historicalPlcRotationKeyDids",
    "historicalPlcRecoveryKeyDids",
  ]) {
    for (const invalidValue of [
      "secret-single-string",
      { secret: rotA.did() },
      null,
      42,
      [rotA.did(), "secret-bad-key"],
      [123],
    ]) {
      writeFileSync(path, JSON.stringify({ [field]: invalidValue }));
      setEnvironment({ SERVICE_CONFIG_PATH: path, ...serviceVariables });
      await assert.rejects(loadConfig(), (error) => {
        assert.equal(error.code, "InvalidServiceConfiguration");
        assert.ok(!error.message.includes("secret"));
        assert.ok(!error.message.includes(rotA.did()));
        return true;
      });
    }
  }
});

test("an unusable private-network client metadata URL fails configuration load", () => {
  const load = (PRIVATE_NETWORK_CLIENT_METADATA_URL) =>
    loadServiceConfiguration(
      { ...serviceVariables, PRIVATE_NETWORK_CLIENT_METADATA_URL },
      {},
    );
  for (const value of [
    "http://a.example/oauth-client-metadata.json",
    "https://a.example/.well-known/oauth-client-metadata",
    "https://a.example/oauth-client-metadata.json?url=secret",
    "https://a.example/oauth-client-metadata.json#secret",
    "https://user:secret@a.example/oauth-client-metadata.json",
    "not-a-url-secret",
  ])
    assert.throws(
      () => load(value),
      (error) =>
        error.code === "InvalidServiceConfiguration" &&
        error.message.includes("PRIVATE_NETWORK_CLIENT_METADATA_URL") &&
        !error.message.includes("secret"),
      value,
    );
  const url = "https://a.example/oauth-client-metadata.json";
  assert.equal(load(url).privateNetworkClientMetadataUrl, url);
  assert.equal(load("").privateNetworkClientMetadataUrl, undefined);
});

test("the UCAN signing key is optional, and one that cannot sign stops startup without its value", async (t) => {
  const setEnvironment = serviceEnvironment(t);
  const load = (key) => {
    setEnvironment({ ...serviceVariables, ADMIN_UCAN_SIGNING_KEY: key });
    return loadConfig();
  };
  const key = "1a".repeat(32);
  assert.equal((await load(key)).adminUcanSigningKey, key);
  for (const unset of [undefined, ""])
    assert.ok(!("adminUcanSigningKey" in (await load(unset))));
  for (const malformed of [
    "1a".repeat(31),
    "1a".repeat(33),
    "zz".repeat(32),
    ` ${key}`,
    `${key}\n`,
    "00".repeat(32),
    // The order of the group.
    "fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
  ])
    await assert.rejects(load(malformed), {
      code: "InvalidServiceConfiguration",
      message:
        "ADMIN_UCAN_SIGNING_KEY must be a secp256k1 private key of 64 hexadecimal characters",
    });
  for (const value of [null, 1, [key], { key }])
    assert.throws(
      () =>
        loadServiceConfiguration(serviceVariables, {
          adminUcanSigningKey: value,
        }),
      { code: "InvalidServiceConfiguration" },
    );
});

test("the UCAN signing key is no other signing key", async () => {
  const keypair = await Secp256k1Keypair.create({ exportable: true });
  const bytes = Buffer.from(await keypair.export());
  const load = (variables) =>
    loadServiceConfiguration(
      {
        ...serviceVariables,
        ADMIN_UCAN_SIGNING_KEY: bytes.toString("hex").toUpperCase(),
        ...variables,
      },
      {},
    );
  load({});
  const jwk = JSON.parse(serviceVariables.JWT_SIGNING_KEY_JWK);
  for (const variables of [
    { PLC_ROTATION_KEY_DID: keypair.did() },
    { PLC_RECOVERY_KEY_DID: keypair.did() },
    {
      JWT_SIGNING_KEY_JWK: JSON.stringify({
        ...jwk,
        d: bytes.toString("base64url"),
      }),
    },
  ])
    assert.throws(() => load(variables), {
      code: "InvalidServiceConfiguration",
      message:
        "ADMIN_UCAN_SIGNING_KEY must differ from the JWT signing key and the PLC keys",
    });
});

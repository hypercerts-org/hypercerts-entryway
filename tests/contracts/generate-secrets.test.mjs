import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Secp256k1Keypair } from "@atproto/crypto";
import { loadServiceConfiguration } from "../../dist/src/config.mjs";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { validateRegistryServingConfiguration } from "../../dist/src/pds/registry-serving-config.mjs";

const script = fileURLToPath(
  new URL("../../scripts/generate-secrets.mjs", import.meta.url),
);
const declared = [
  "JWT_SIGNING_KEY_JWK",
  "JWT_PUBLIC_KEY_HEX",
  "PLC_ROTATION_KEY_HEX",
  "PLC_ROTATION_KEY_DID",
  "PLC_RECOVERY_KEY_DID",
  "OAUTH_DPOP_SECRET",
  "BETTER_AUTH_SECRET",
  "ADMIN_PASSWORD",
  "ADMIN_UCAN_SIGNING_KEY",
  "PDS_REGISTRY_KEYRING",
];

function runGenerator() {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const parse = (output) =>
    Object.fromEntries(
      output
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const equals = line.indexOf("=");
          assert.ok(equals > 0, line);
          return [line.slice(0, equals), line.slice(equals + 1)];
        }),
    );
  return { variables: parse(result.stdout), stderr: result.stderr };
}

test("generated secrets configure a serving registry and keep the recovery key offline", async () => {
  const { variables, stderr } = runGenerator();
  assert.deepEqual(Object.keys(variables), declared);
  for (const [name, value] of Object.entries(variables))
    assert.ok(value && !value.includes("\n"), `${name} is one non-empty line`);
  assert.match(variables.PDS_REGISTRY_KEYRING, /"activeKeyId":"key-\d{4}"/);
  const keyring = parsePdsRegistryKeyring(
    JSON.parse(variables.PDS_REGISTRY_KEYRING),
  );
  const config = loadServiceConfiguration(
    {
      ...variables,
      OAUTH_ISSUER_URL: "https://entryway.example.org",
      SERVICE_DID: "did:web:entryway.example.org",
      OAUTH_CLIENT_URL: "https://app.example.org",
      SERVICE_HANDLE_DOMAINS: ".users.example.org",
      PLC_DIRECTORY_URL: "https://plc.directory",
      INVITE_CODE_REQUIRED: "true",
    },
    {},
  );
  await validateRegistryServingConfiguration(config, keyring, {});
  assert.equal(typeof config.jwtJwk, "object");
  assert.equal(config.jwtJwk.alg, "ES256K");
  assert.deepEqual(config.handleDomains, [".users.example.org"]);
  assert.equal(config.inviteCodeRequired, true);

  const [notice, recoveryKeyHex] = stderr.trim().split("\n");
  assert.match(notice, /store it offline; never set it on the service/);
  assert.match(recoveryKeyHex, /^[0-9a-f]{64}$/);
  const recovery = await Secp256k1Keypair.import(
    Buffer.from(recoveryKeyHex, "hex"),
  );
  assert.equal(recovery.did(), config.plcRecoveryKeyDid);
  assert.notEqual(config.plcRecoveryKeyDid, config.plcRotationKeyDid);
  assert.ok(!JSON.stringify(variables).includes(recoveryKeyHex));
});

test("a JWT public key from another key pair does not pass the serving check", async () => {
  const { variables } = runGenerator();
  const config = loadServiceConfiguration(
    {
      ...variables,
      JWT_PUBLIC_KEY_HEX: (await Secp256k1Keypair.create()).publicKeyStr("hex"),
      OAUTH_ISSUER_URL: "https://entryway.example.org",
      SERVICE_DID: "did:web:entryway.example.org",
      OAUTH_CLIENT_URL: "https://app.example.org",
      SERVICE_HANDLE_DOMAINS: ".users.example.org",
      PLC_DIRECTORY_URL: "https://plc.directory",
    },
    {},
  );
  await assert.rejects(
    validateRegistryServingConfiguration(
      config,
      parsePdsRegistryKeyring(JSON.parse(variables.PDS_REGISTRY_KEYRING)),
      {},
    ),
    { message: "RegistrySigningKeyConflict" },
  );
});

test("each run generates fresh secrets", async () => {
  const first = runGenerator().variables;
  const second = runGenerator().variables;
  for (const name of declared) assert.notEqual(first[name], second[name], name);
});

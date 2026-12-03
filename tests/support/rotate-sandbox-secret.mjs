// Sandbox secret rotation for the registry rotation gate; runs in the
// configure service, the only one that mounts /config, /fixture and every
// PDS configuration read-write. It changes the fixture's source of truth
// (/fixture/hosts.json), the PDS runtime configuration and the registry
// keyring file; applying a rotation to the authority is the operator CLI's job
// (registry-admin.mjs). Prints only ids.
//
//   outbound <host>   new PDS admin password (32 random bytes, hex)
//   inbound <host>    new callback token (32 random bytes, base64url)
//   keyring-add       new key sandbox-<n>, made the active key; prints its id
//   keyring-retire <keyId>   drops a non-active key from the keyring file
//
// `outbound` and `inbound` first copy the current secret to
// /fixture/previous-<host>-<kind> (mode 0600) for the credential probe; the
// target's exit trap deletes it. A later configure run reproduces each PDS
// configuration from /fixture/hosts.json and keeps the keyring file.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

const hostsPath = process.env.REGISTRY_FIXTURE_HOSTS ?? "/fixture/hosts.json";
const keyringPath = "/config/registry-keyring.json";
const SECRETS = {
  outbound: {
    field: "adminPassword",
    generate: () => randomBytes(32).toString("hex"),
    valid: (value) => /^[0-9a-f]{64}$/.test(value),
  },
  inbound: {
    field: "callbackToken",
    generate: () => randomBytes(32).toString("base64url"),
    // Same shape configure.mjs requires of a callback token.
    valid: (value) => /^[A-Za-z0-9_-]{43}$/.test(value),
  },
};

/** Atomic private write: temporary file in the same directory, then rename. */
async function replaceFile(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

async function rotateHostSecret(kind, hostId) {
  const secret = SECRETS[kind];
  assert.match(hostId ?? "", /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
  const hosts = JSON.parse(await readFile(hostsPath, "utf8"));
  const host = hosts.find((item) => item.id === hostId);
  assert.ok(host, "UnknownFixtureHost");
  await writeFile(`/fixture/previous-${hostId}-${kind}`, host[secret.field], {
    mode: 0o600,
  });
  const replacement = secret.generate();
  assert.ok(secret.valid(replacement), "InvalidGeneratedSecret");
  const taken = hosts.flatMap((item) => [
    item.adminPassword,
    item.callbackToken,
  ]);
  assert.ok(!taken.includes(replacement), "SecretCollision");
  host[secret.field] = replacement;
  const runtimePath = `/${hostId}-config/config.json`;
  const runtime = JSON.parse(await readFile(runtimePath, "utf8"));
  const [runtimeHost] = runtime.pds;
  assert.equal(runtimeHost.id, hostId);
  runtimeHost[secret.field] = replacement;
  await replaceFile(hostsPath, JSON.stringify(hosts, null, 2));
  await replaceFile(runtimePath, JSON.stringify(runtime, null, 2) + "\n");
  console.log(`rotated ${kind} secret for ${hostId}`);
}

async function addKey() {
  const keyring = JSON.parse(await readFile(keyringPath, "utf8"));
  const numbers = Object.keys(keyring.keys).map((id) =>
    Number(/^sandbox-(\d+)$/.exec(id)?.[1] ?? 0),
  );
  const keyId = `sandbox-${Math.max(0, ...numbers) + 1}`;
  keyring.keys[keyId] = randomBytes(32).toString("base64");
  keyring.activeKeyId = keyId;
  await replaceFile(keyringPath, JSON.stringify(keyring));
  console.log(`keyring active ${keyId}`);
}

async function retireKey(keyId) {
  const keyring = JSON.parse(await readFile(keyringPath, "utf8"));
  assert.ok(keyring.keys[keyId], "UnknownKeyId");
  assert.notEqual(keyring.activeKeyId, keyId, "ActiveKeyCannotBeRetired");
  delete keyring.keys[keyId];
  await replaceFile(keyringPath, JSON.stringify(keyring));
  console.log(`keyring retired ${keyId}`);
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === "outbound" || command === "inbound")
    await rotateHostSecret(command, argument);
  else if (command === "keyring-add") await addKey();
  else if (command === "keyring-retire") await retireKey(argument);
  else throw new Error("InvalidArguments");
} catch (error) {
  console.error(`rotate-sandbox-secret failed: ${error.message}`);
  process.exitCode = 1;
}

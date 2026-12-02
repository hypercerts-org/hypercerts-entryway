import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Secp256k1Keypair } from "@atproto/crypto";

const configPath = process.env.SERVICE_CONFIG_PATH || "/config/config.json";
let config;
const publicMode = process.env.PUBLIC_NETWORK_MODE === "true";
if (publicMode) {
  for (const key of [
    "OAUTH_ISSUER_URL",
    "OAUTH_CLIENT_URL",
    "PDS1_URL",
    "PDS2_URL",
  ]) {
    const value = process.env[key];
    if (!value)
      throw new Error(
        `${key} is required in public mode; use the launcher or its saved public.env`,
      );
    const url = new URL(value);
    if (url.protocol !== "https:" || value !== url.origin)
      throw new Error(
        `${key} must be an HTTPS origin without credentials, paths, queries, fragments, or a trailing slash`,
      );
  }
  const origins = [
    "OAUTH_ISSUER_URL",
    "OAUTH_CLIENT_URL",
    "PDS1_URL",
    "PDS2_URL",
  ].map((key) => process.env[key]);
  if (new Set(origins).size !== 4)
    throw new Error(
      "Public entryway, client, and both PDS origins must be distinct",
    );
}
await mkdir(dirname(configPath), { recursive: true });
const issuer = process.env.OAUTH_ISSUER_URL || "https://entryway.test";
const clientUrl =
  process.env.OAUTH_CLIENT_URL || "https://client.entryway.example.com";
const pdsUrls = [
  process.env.PDS1_URL || "https://pds1.entryway.test",
  process.env.PDS2_URL || "https://pds2.entryway.test",
];
const serviceDid = (url) =>
  `did:web:${new URL(url).host.replaceAll(":", "%3A")}`;
// Transitional sandbox authority toggle (deleted with the static mode):
// "registry" persists the sandbox hosts only in the fixture file, configures
// the registry keyring and verifier files, and leaves the service
// configuration without host entries for the bootstrapped registry.
if (
  process.env.ENTRYWAY_SANDBOX_AUTHORITY !== undefined &&
  !["static", "registry"].includes(process.env.ENTRYWAY_SANDBOX_AUTHORITY)
)
  throw new Error("ENTRYWAY_SANDBOX_AUTHORITY must be static or registry");
const registryAuthority = process.env.ENTRYWAY_SANDBOX_AUTHORITY === "registry";
const hostsPath = "/fixture/hosts.json";
await mkdir(dirname(hostsPath), { recursive: true, mode: 0o755 });
let hosts;
let persisted = false;
try {
  config = JSON.parse(await readFile(configPath, "utf8"));
  persisted = true;
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (persisted) {
  if (
    process.env.OAUTH_ISSUER_URL &&
    (config.issuer !== issuer || config.clientUrl !== clientUrl)
  ) {
    throw new Error(
      "Persisted identities use different public URLs. Keep the current tunnel processes or start a fresh Compose project; do not silently rewrite live DIDs.",
    );
  }
  if (registryAuthority) {
    try {
      hosts = JSON.parse(await readFile(hostsPath, "utf8"));
    } catch {
      throw new Error(
        "Persisted sandbox hosts are missing; start a fresh Compose project",
      );
    }
    if (
      !Array.isArray(hosts) ||
      hosts.length !== pdsUrls.length ||
      hosts.some((host, i) => host.url !== pdsUrls[i])
    )
      throw new Error(
        "Persisted identities use different public URLs. Keep the current tunnel processes or start a fresh Compose project; do not silently rewrite live DIDs.",
      );
  } else {
    if (
      config.pds.length !== pdsUrls.length ||
      config.pds.some((p, i) => p.url !== pdsUrls[i])
    ) {
      throw new Error(
        "Persisted identities use different public URLs. Keep the current tunnel processes or start a fresh Compose project; do not silently rewrite live DIDs.",
      );
    }
    hosts = config.pds;
  }
  console.log("Reusing persisted spike identity and credentials");
} else {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const jwtJwk = { ...privateKey.export({ format: "jwk" }), alg: "ES256K" };
  const jwtKey = await Secp256k1Keypair.import(
    Buffer.from(jwtJwk.d, "base64url"),
  );
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  // Qualification uses a public offline reference only. Its private material
  // is neither persisted nor mounted into the application containers.
  const offline = await Secp256k1Keypair.create();
  hosts = await Promise.all(
    ["pds1", "pds2"].map(async (id, i) => {
      const plcKey = await Secp256k1Keypair.create({ exportable: true });
      return {
        id,
        ...(id === "pds1" && process.env.ENTRYWAY_LATE_CUTOVER === "1"
          ? { stagedIncomingMigration: true }
          : {}),
        url: pdsUrls[i],
        internalUrl: `http://${id}:3000`,
        did: serviceDid(pdsUrls[i]),
        adminPassword: randomBytes(32).toString("hex"),
        callbackToken: randomBytes(32).toString("base64url"),
        jwtSecret: randomBytes(32).toString("hex"),
        plcRotationKeyHex: Buffer.from(await plcKey.export()).toString("hex"),
      };
    }),
  );
  config = {
    version: 1,
    issuer,
    serviceDid: serviceDid(issuer),
    clientUrl,
    handleDomains: process.env.SERVICE_HANDLE_DOMAINS?.split(",") || [
      ".entryway.test",
    ],
    publicHandles: publicMode
      ? [new URL(issuer).hostname, new URL(clientUrl).hostname]
      : undefined,
    plcUrl: process.env.PLC_DIRECTORY_URL || "http://plc:2582",
    jwtJwk,
    jwtPublicHex: jwtKey.publicKeyStr("hex"),
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: offline.did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(32).toString("hex"),
    pds: registryAuthority ? [] : hosts,
  };
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
  // Fixture-only host secrets on a volume no product container mounts; still
  // restrict to the owner like every other credential-bearing file.
  await writeFile(hostsPath, JSON.stringify(hosts, null, 2), { mode: 0o600 });
  console.log("Generated persisted spike identity and credentials");
}

// A reused sandbox configuration receives its own callback secret per PDS.
let updatedCallbackSecrets = false;
for (const host of hosts) {
  if (
    typeof host.callbackToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(host.callbackToken) ||
    host.callbackToken === config.adminPassword ||
    hosts.some(
      (other) =>
        host.callbackToken === other.adminPassword ||
        (other !== host && host.callbackToken === other.callbackToken),
    )
  ) {
    host.callbackToken = randomBytes(32).toString("base64url");
    updatedCallbackSecrets = true;
  }
}
if (updatedCallbackSecrets) {
  if (!registryAuthority) config.pds = hosts;
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
}

// Sandbox host facts for test and browser containers. This fixture volume is
// never mounted in the entryway or PDS containers, so hosts reach the product
// only through the configured authority.
await writeFile(hostsPath, JSON.stringify(hosts, null, 2), { mode: 0o600 });
// writeFile only applies the mode at creation; tighten files a previous
// version of this script may have written world-readable.
await chmod(hostsPath, 0o600);

// Registry authority inputs on the entryway config volume. The keyring is
// written once so a reused project keeps its stored credential key. The empty
// target placeholder lets the authority start before prepare-registry.mjs
// records the real dial addresses for the TLS gateway.
const registryDirectory = dirname(configPath);
if (!existsSync(`${registryDirectory}/registry-keyring.json`))
  await writeFile(
    `${registryDirectory}/registry-keyring.json`,
    JSON.stringify({
      activeKeyId: "sandbox",
      keys: { sandbox: randomBytes(32).toString("base64") },
    }),
    { mode: 0o600 },
  );
if (!existsSync(`${registryDirectory}/registry-targets.json`))
  await writeFile(`${registryDirectory}/registry-targets.json`, "{}", {
    mode: 0o600,
  });
if (!existsSync(`${registryDirectory}/health-contacts.json`))
  await writeFile(
    `${registryDirectory}/health-contacts.json`,
    JSON.stringify({
      fleet: `fleet-${randomBytes(8).toString("hex")}@example.test`,
      hosts: {},
    }),
    { mode: 0o600 },
  );

// Each stock PDS receives only its own runtime configuration and no Entryway global secret.
for (const host of hosts) {
  const directory = `/${host.id}-config`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const {
    issuer,
    serviceDid,
    jwtPublicHex,
    plcRotationKeyDid,
    handleDomains,
    plcUrl,
  } = config;
  await writeFile(
    `${directory}/config.json`,
    JSON.stringify(
      {
        issuer,
        serviceDid,
        jwtPublicHex,
        plcRotationKeyDid,
        handleDomains,
        plcUrl,
        pds: [host],
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
}

// Export only public authority metadata to the isolated source fixture. Its
// bearer token is a separate local test secret, never part of Entryway config.
if (process.env.SOURCE_FIXTURE_PUBLIC_DIR) {
  await mkdir(process.env.SOURCE_FIXTURE_PUBLIC_DIR, {
    recursive: true,
    mode: 0o755,
  });
  await writeFile(
    `${process.env.SOURCE_FIXTURE_PUBLIC_DIR}/target-rotation-key`,
    `${config.plcRotationKeyDid}\n`,
    { mode: 0o644 },
  );
}
if (process.env.SOURCE_FIXTURE_TOKEN_DIR) {
  await mkdir(process.env.SOURCE_FIXTURE_TOKEN_DIR, {
    recursive: true,
    mode: 0o700,
  });
  try {
    await writeFile(
      `${process.env.SOURCE_FIXTURE_TOKEN_DIR}/source-fixture-token`,
      `${randomBytes(32).toString("hex")}\n`,
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

// Persisted configuration can contain credential-bearing URLs. Keep startup
// diagnostics independent of configuration values, including public projections.
console.log("Sandbox identity configuration ready");

import { createECDH } from "node:crypto";
import { readFileSync } from "node:fs";
import { formatDidKey, SECP256K1_JWT_ALG } from "@atproto/crypto";
import { isValidDid } from "@atproto/syntax";
import { publicRotationKey } from "./plc/policy.js";
import { parseConfiguredHistoricalPlcKeys } from "./plc/departure-key-policy.js";
import { loadLifecycleConfiguration } from "./http/lifecycle.js";

export async function loadConfig() {
  // The file is optional: without SERVICE_CONFIG_PATH every setting comes from
  // variables.
  const file =
    process.env.SERVICE_CONFIG_PATH === undefined
      ? {}
      : readServiceConfigurationFile(process.env.SERVICE_CONFIG_PATH);
  if (Object.hasOwn(file, "pds")) {
    const error = new Error("StaticPdsConfigurationUnsupported");
    error.code = "StaticPdsConfigurationUnsupported";
    throw error;
  }
  const config = loadServiceConfiguration(process.env, file);
  // Only a public reference enters runtime configuration. This says nothing
  // about independent private custody, backup or operational recoverability.
  publicRotationKey(config.plcRecoveryKeyDid);
  parseConfiguredHistoricalPlcKeys(
    config.historicalPlcRotationKeyDids,
    "HISTORICAL_PLC_ROTATION_KEY_DIDS",
    invalidServiceConfiguration,
  );
  parseConfiguredHistoricalPlcKeys(
    config.historicalPlcRecoveryKeyDids,
    "HISTORICAL_PLC_RECOVERY_KEY_DIDS",
    invalidServiceConfiguration,
  );
  Object.assign(config, loadOAuthClientPolicy(process.env));
  config.mail = loadSmtpConfiguration(process.env);
  config.database = loadDatabaseConfiguration(process.env);
  config.lifecycle = loadLifecycleConfiguration(process.env);
  config.operationLease = loadOperationLeaseConfiguration(process.env);
  config.pdsHealth = loadPdsHealthConfiguration(process.env);
  config.spacesMigration = loadSpacesMigrationConfiguration(process.env);
  return config;
}

/** Variables that map one-to-one onto service configuration keys. */
const serviceVariables = {
  OAUTH_ISSUER_URL: "issuer",
  SERVICE_DID: "serviceDid",
  OAUTH_CLIENT_URL: "clientUrl",
  PLC_DIRECTORY_URL: "plcUrl",
  JWT_PUBLIC_KEY_HEX: "jwtPublicHex",
  PLC_ROTATION_KEY_HEX: "plcRotationKeyHex",
  PLC_ROTATION_KEY_DID: "plcRotationKeyDid",
  PLC_RECOVERY_KEY_DID: "plcRecoveryKeyDid",
  OAUTH_DPOP_SECRET: "dpopSecret",
  BETTER_AUTH_SECRET: "betterAuthSecret",
  ADMIN_PASSWORD: "adminPassword",
  ADMIN_SEED_DID: "adminSeedDid",
  ADMIN_UCAN_SIGNING_KEY: "adminUcanSigningKey",
};
// The password has its own check and error; the others are optional.
const notRequired = new Set([
  "ADMIN_PASSWORD",
  "ADMIN_SEED_DID",
  "ADMIN_UCAN_SIGNING_KEY",
]);
const requiredVariables = Object.keys(serviceVariables).filter(
  (name) => !notRequired.has(name),
);

/**
 * Merge service configuration variables over the optional configuration
 * file. A set variable replaces its key; an unset one keeps the file value.
 * Errors use stable codes, name the variable and never include its value.
 */
export function loadServiceConfiguration(env, file) {
  const config = { ...file };
  for (const [name, key] of Object.entries(serviceVariables))
    if (env[name] !== undefined) config[key] = env[name];
  if (env.PDS_ROTATION_KEY_DIR !== undefined)
    config.pdsRotationKeyDir = env.PDS_ROTATION_KEY_DIR;
  if (env.SERVICE_HANDLE_DOMAINS !== undefined)
    config.handleDomains = parseCommaSeparated(env.SERVICE_HANDLE_DOMAINS);
  if (env.HISTORICAL_PLC_ROTATION_KEY_DIDS !== undefined)
    config.historicalPlcRotationKeyDids = parseCommaSeparated(
      env.HISTORICAL_PLC_ROTATION_KEY_DIDS,
    );
  if (env.HISTORICAL_PLC_RECOVERY_KEY_DIDS !== undefined)
    config.historicalPlcRecoveryKeyDids = parseCommaSeparated(
      env.HISTORICAL_PLC_RECOVERY_KEY_DIDS,
    );
  if (env.JWT_SIGNING_KEY_JWK !== undefined)
    config.jwtJwk = parseJwtSigningKeyJwk(env.JWT_SIGNING_KEY_JWK);
  if (env.INVITE_CODE_REQUIRED !== undefined)
    config.inviteCodeRequired = parseInviteCodeRequired(
      env.INVITE_CODE_REQUIRED,
    );
  if (env.PRIVATE_NETWORK_CLIENT_METADATA_URL)
    config.privateNetworkClientMetadataUrl =
      env.PRIVATE_NETWORK_CLIENT_METADATA_URL;
  assertValidPrivateNetworkClientMetadataUrl(
    config.privateNetworkClientMetadataUrl,
  );
  assertValidMoveLimits(config);
  assertValidAdministratorPassword(config.adminPassword);
  const adminSeedDid = normalizeAdminSeedDid(config.adminSeedDid);
  if (adminSeedDid !== undefined) config.adminSeedDid = adminSeedDid;
  else delete config.adminSeedDid;
  const missing = findMissingServiceVariables(config);
  if (missing.length)
    throw invalidServiceConfiguration(
      `Missing or empty required variables: ${missing.join(", ")}`,
    );
  if (config.adminUcanSigningKey === "") delete config.adminUcanSigningKey;
  else if (config.adminUcanSigningKey !== undefined)
    assertValidAdminUcanSigningKey(config);
  return config;
}

function assertValidAdminUcanSigningKey(config) {
  const hex = config.adminUcanSigningKey;
  const key = createECDH("secp256k1");
  try {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("Not a key");
    key.setPrivateKey(hex, "hex");
  } catch {
    throw invalidServiceConfiguration(
      "ADMIN_UCAN_SIGNING_KEY must be a secp256k1 private key of 64 hexadecimal characters",
    );
  }
  // Its signatures must never pass for those of another authority.
  const did = formatDidKey(SECP256K1_JWT_ALG, key.getPublicKey());
  const { d } = config.jwtJwk;
  if (
    did === config.plcRotationKeyDid ||
    did === config.plcRecoveryKeyDid ||
    (typeof d === "string" &&
      Buffer.from(d, "base64url").equals(Buffer.from(hex, "hex")))
  )
    throw invalidServiceConfiguration(
      "ADMIN_UCAN_SIGNING_KEY must differ from the JWT signing key and the PLC keys",
    );
}

function parseCommaSeparated(value) {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseJwtSigningKeyJwk(raw) {
  let jwk;
  try {
    jwk = JSON.parse(raw);
  } catch {
    throw invalidServiceConfiguration(
      "JWT_SIGNING_KEY_JWK must be a JSON object",
    );
  }
  if (!isPlainObject(jwk))
    throw invalidServiceConfiguration(
      "JWT_SIGNING_KEY_JWK must be a JSON object",
    );
  return jwk;
}

function parseInviteCodeRequired(raw) {
  if (raw !== "true" && raw !== "false")
    throw invalidServiceConfiguration(
      "INVITE_CODE_REQUIRED must be exactly true or false",
    );
  return raw === "true";
}

// Checked at load, so a bootstrap node refuses the value before activation.
function assertValidPrivateNetworkClientMetadataUrl(value) {
  if (!value) return;
  const url = URL.parse(value);
  if (
    url?.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/oauth-client-metadata.json"
  )
    throw invalidServiceConfiguration(
      "PRIVATE_NETWORK_CLIENT_METADATA_URL must be an https URL with path /oauth-client-metadata.json and no credentials, query or fragment",
    );
}

// Checked at load: a move reads its limits only after it has deactivated the account.
function assertValidMoveLimits(config) {
  for (const key of [
    "migrationMaxBlobs",
    "migrationMaxBytes",
    "migrationMaxSpaces",
  ])
    if (
      Object.hasOwn(config, key) &&
      !(Number.isSafeInteger(config[key]) && config[key] > 0)
    )
      throw invalidServiceConfiguration(
        `${key} must be a positive whole number`,
      );
}

function assertValidAdministratorPassword(adminPassword) {
  if (
    typeof adminPassword !== "string" ||
    !adminPassword.trim() ||
    !adminPassword.isWellFormed()
  ) {
    const error = new Error("Invalid administrator password configuration");
    error.code = "InvalidAdministratorConfiguration";
    throw error;
  }
}

function normalizeAdminSeedDid(adminSeedDid) {
  if (adminSeedDid === undefined || adminSeedDid === "") return undefined;
  if (typeof adminSeedDid !== "string") {
    const error = new Error("Invalid administrator seed DID configuration");
    error.code = "InvalidAdministratorConfiguration";
    throw error;
  }
  const trimmed = adminSeedDid.trim();
  if (!trimmed || !isValidDid(trimmed)) {
    const error = new Error("Invalid administrator seed DID configuration");
    error.code = "InvalidAdministratorConfiguration";
    throw error;
  }
  return trimmed;
}

function findMissingServiceVariables(config) {
  const missing = requiredVariables.filter(
    (name) =>
      typeof config[serviceVariables[name]] !== "string" ||
      !config[serviceVariables[name]],
  );
  if (!isPlainObject(config.jwtJwk)) missing.push("JWT_SIGNING_KEY_JWK");
  if (!Array.isArray(config.handleDomains) || !config.handleDomains.length)
    missing.push("SERVICE_HANDLE_DOMAINS");
  return missing;
}
function invalidServiceConfiguration(message) {
  const error = new Error(message);
  error.code = "InvalidServiceConfiguration";
  return error;
}

/** An OS or parser message can quote the file, so it never leaves this function. */
function readServiceConfigurationFile(path) {
  let content;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw invalidServiceConfiguration(
      "The file named by SERVICE_CONFIG_PATH cannot be read",
    );
  }
  let file;
  try {
    file = JSON.parse(content);
  } catch {
    throw invalidServiceConfiguration(
      "The file named by SERVICE_CONFIG_PATH must be a JSON object",
    );
  }
  if (!isPlainObject(file))
    throw invalidServiceConfiguration(
      "The file named by SERVICE_CONFIG_PATH must be a JSON object",
    );
  return file;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Optional OPERATION_LEASE_MS overrides the 120-second shared-operation claim.
 * A shorter lease lets an operator recover a crashed owner sooner, at the cost
 * of more renewal writes. Renewal stays at 30 seconds or a quarter of the
 * lease, whichever is shorter, so it always runs before expiry.
 */
export function loadOperationLeaseConfiguration(env) {
  if (env.OPERATION_LEASE_MS === undefined) return {};
  const leaseMs = Number(env.OPERATION_LEASE_MS);
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 600_000) {
    const error = new Error(
      "OPERATION_LEASE_MS must be an integer from 5000 to 600000",
    );
    error.code = "InvalidOperationLeaseConfiguration";
    throw error;
  }
  return { leaseMs, heartbeatMs: Math.min(30_000, Math.floor(leaseMs / 4)) };
}

/**
 * Entryway-wide OAuth client trust. Entryway is the authorization server for
 * every PDS behind it, so one list applies to all of them; a PDS's own
 * PDS_OAUTH_TRUSTED_CLIENTS is never consulted. Unset variables keep the
 * values from the service configuration file. A set OAUTH_TRUSTED_CLIENTS
 * replaces that list and the built-in default; an empty value trusts no client.
 * Invalid values fail startup with a stable code and never echo the value.
 */
export function loadOAuthClientPolicy(env) {
  const policy = {};
  if (env.OAUTH_TRUSTED_CLIENTS !== undefined) {
    policy.trustedClientIds = env.OAUTH_TRUSTED_CLIENTS.split(",")
      .map((clientId) => clientId.trim())
      .filter(Boolean);
    if (!policy.trustedClientIds.every(isExactClientIdUrl))
      throw invalidOAuthClientPolicy(
        "OAUTH_TRUSTED_CLIENTS must be comma-separated https client metadata URLs",
      );
  }
  return policy;
}

function isExactClientIdUrl(value) {
  try {
    // Trust is exact string equality with the client_id, so reject entries
    // that parse but could never match (normalised host, port or path).
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.href === value &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname !== "/" &&
      !url.pathname.endsWith("/")
    );
  } catch {
    return false;
  }
}

function invalidOAuthClientPolicy(message) {
  const error = new Error(message);
  error.code = "InvalidOAuthClientPolicy";
  return error;
}

/** Explicit supported database/deployment combinations. Errors contain no URL. */
export function loadDatabaseConfiguration(env) {
  const backend = env.DATABASE_BACKEND ?? "sqlite";
  const mode = env.DEPLOYMENT_MODE ?? "single-node";
  const invalid = () => {
    const error = new Error("Invalid database deployment configuration");
    error.code = "InvalidDatabaseConfiguration";
    throw error;
  };
  if (
    !["sqlite", "postgresql"].includes(backend) ||
    !["single-node", "multi-node"].includes(mode) ||
    (backend === "sqlite" && mode === "multi-node")
  )
    invalid();
  const postgresOnly = [
    "DATABASE_POOL_MAX",
    "DATABASE_LOCK_WAIT_MS",
    "DATABASE_STATEMENT_TIMEOUT_MS",
    "DATABASE_TRANSACTION_IDLE_MS",
  ];
  if (backend === "sqlite") {
    if (
      env.DATABASE_URL ||
      postgresOnly.some((name) => env[name] !== undefined)
    )
      invalid();
    return {
      backend,
      mode,
      path: `${env.STATE_DIRECTORY ?? "/data"}/account-authority.sqlite`,
    };
  }
  try {
    if (
      !["postgres:", "postgresql:"].includes(new URL(env.DATABASE_URL).protocol)
    )
      invalid();
  } catch {
    invalid();
  }
  const bounded = (name, fallback, min, max) => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isSafeInteger(value) || value < min || value > max) invalid();
    return value;
  };
  return {
    backend,
    mode,
    url: env.DATABASE_URL,
    poolMax: bounded("DATABASE_POOL_MAX", 10, 2, 100),
    lockWaitMs: bounded("DATABASE_LOCK_WAIT_MS", 15_000, 100, 120_000),
    statementTimeoutMs: bounded(
      "DATABASE_STATEMENT_TIMEOUT_MS",
      30_000,
      1_000,
      600_000,
    ),
    transactionIdleMs: bounded(
      "DATABASE_TRANSACTION_IDLE_MS",
      30_000,
      1_000,
      600_000,
    ),
  };
}

/** SMTP credentials and addresses are never included in configuration errors. */
export function loadSmtpConfiguration(env) {
  const invalid = () => {
    const error = new Error("Invalid SMTP configuration");
    error.code = "InvalidSmtpConfiguration";
    throw error;
  };
  const mode = env.MAIL_SMTP_MODE ?? "private";
  const host = env.MAIL_SMTP_HOST ?? (mode === "private" ? "mail-capture" : "");
  const portValue = env.MAIL_SMTP_PORT ?? (mode === "private" ? "2525" : "");
  const port = Number(portValue);
  const sender =
    env.MAIL_FROM ??
    (mode === "private" ? "Entryway sandbox <entryway@entryway.test>" : "");
  if (
    !["private", "tls"].includes(mode) ||
    !host.trim() ||
    /\s/.test(host) ||
    !/^\d+$/.test(portValue) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !isSmtpSender(sender)
  )
    invalid();
  if (mode === "private") {
    if (
      (host !== "mail-capture" && env.MAIL_SMTP_MODE !== "private") ||
      env.MAIL_SMTP_USER !== undefined ||
      env.MAIL_SMTP_PASSWORD !== undefined
    )
      invalid();
    return { mode, host, port, sender };
  }
  if (!env.MAIL_SMTP_USER?.trim() || !env.MAIL_SMTP_PASSWORD?.trim()) invalid();
  return {
    mode,
    host,
    port,
    sender,
    user: env.MAIL_SMTP_USER,
    password: env.MAIL_SMTP_PASSWORD,
  };
}

// Accept one ASCII dot-atom mailbox, optionally preceded by a plain display name.
function isSmtpSender(value) {
  const match =
    /^(?:[A-Za-z0-9][A-Za-z0-9 ._-]* <)?([A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(>)?$/.exec(
      value,
    );
  if (!match || value.includes("<") !== (match[3] === ">")) return false;
  const [, local, domain] = match;
  return (
    local.length <= 64 &&
    local.length + domain.length + 1 <= 254 &&
    domain.split(".").every((label) => label.length <= 63)
  );
}

/** Scheduler cadence and per-request deadline; defaults are operational starting points. */
export function loadPdsHealthConfiguration(env) {
  const intervalMs =
    env.PDS_HEALTH_INTERVAL_MS === undefined
      ? 10_000
      : Number(env.PDS_HEALTH_INTERVAL_MS);
  const timeoutMs =
    env.PDS_HEALTH_TIMEOUT_MS === undefined
      ? 3_000
      : Number(env.PDS_HEALTH_TIMEOUT_MS);
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1_000 ||
    intervalMs > 600_000 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 10_000 ||
    2 * intervalMs + timeoutMs >= 45_000
  )
    throw new Error("InvalidPdsHealthConfiguration");
  return { intervalMs, timeoutMs };
}

/** Backfill enablement and fleet-wide pacing bounds for Spaces KEM publication. */
export function loadSpacesMigrationConfiguration(env) {
  const invalid = () => {
    const error = new Error("InvalidSpacesMigrationConfiguration");
    error.code = "InvalidSpacesMigrationConfiguration";
    throw error;
  };
  let enabled = true;
  if (env.SPACES_MIGRATION_PUBLISH_ENABLED !== undefined) {
    if (
      env.SPACES_MIGRATION_PUBLISH_ENABLED !== "true" &&
      env.SPACES_MIGRATION_PUBLISH_ENABLED !== "false"
    )
      invalid();
    enabled = env.SPACES_MIGRATION_PUBLISH_ENABLED === "true";
  }
  const parseBoundedInt = (raw, fallback, min, max) => {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw)) invalid();
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
      invalid();
    return parsed;
  };
  return {
    enabled,
    publishIntervalMs: parseBoundedInt(
      env.SPACES_MIGRATION_PUBLISH_INTERVAL_MS,
      4_500,
      0,
      3_600_000,
    ),
    jitterWindowMs: parseBoundedInt(
      env.SPACES_MIGRATION_JITTER_WINDOW_MS,
      86_400_000,
      0,
      604_800_000,
    ),
  };
}

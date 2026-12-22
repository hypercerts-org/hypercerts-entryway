import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  MANIFEST_FORMAT_VERSION,
  computeManifestDigest,
  expectedAppPasswordSalt,
  isValidAtprotoScryptHash,
  isValidIsoDatetime,
  normalizeAppPasswordName,
  projectCanonicalAccount,
  sha256Hex,
  validateHttpUrl,
} from "./export-pds-accounts.mjs";

const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_BATCH_SIZE = 50;
const MAX_BATCH_BYTES = 56 * 1024;
const MAX_APP_PASSWORDS = 50;
const MAX_COMMAND_KEY_LENGTH = 128;
const MAX_RETRIES = 5;
const MIN_RETRY_SECONDS = 1;
const MAX_RETRY_SECONDS = 60;
// A 50-account batch is one account-info read plus five waves of takedown reads
// (15s limit each) on the server, so it can legitimately outlast 30 seconds.
const HTTP_TIMEOUT_MS = 120_000;
const ADMIN_NSID_PREFIX = "xrpc/org.hypercerts.entryway.admin.";

export class ImportScriptError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ImportScriptError";
    this.details = details;
  }
}

export function buildCommandKey(
  hostId,
  revision,
  manifestDigest,
  explicitCommandKey,
) {
  if (explicitCommandKey !== undefined) {
    if (
      typeof explicitCommandKey !== "string" ||
      explicitCommandKey.length === 0 ||
      explicitCommandKey.length > MAX_COMMAND_KEY_LENGTH
    ) {
      throw new Error("--command-key must be 1..128 characters");
    }
    return explicitCommandKey;
  }
  const candidate = `pds-import:${hostId}:${revision}:${manifestDigest.slice(0, 16)}`;
  if (candidate.length <= MAX_COMMAND_KEY_LENGTH) {
    return candidate;
  }
  const digest = sha256Hex(`${hostId}:${revision}:${manifestDigest}`).slice(
    0,
    32,
  );
  return `pds-import:${digest}`;
}

export function buildCompleteCommandKey(commandKey) {
  const candidate = `${commandKey}:complete`;
  if (candidate.length <= MAX_COMMAND_KEY_LENGTH) {
    return candidate;
  }
  return `pds-import-complete:${sha256Hex(commandKey).slice(0, 32)}`;
}

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (typeof headerValue !== "string" || headerValue.trim().length === 0) {
    return MIN_RETRY_SECONDS * 1000;
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return (
      Math.min(MAX_RETRY_SECONDS, Math.max(MIN_RETRY_SECONDS, seconds)) * 1000
    );
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const deltaSeconds = Math.ceil((targetMs - nowMs) / 1000);
    return (
      Math.min(MAX_RETRY_SECONDS, Math.max(MIN_RETRY_SECONDS, deltaSeconds)) *
      1000
    );
  }
  return MIN_RETRY_SECONDS * 1000;
}

function isValidProjectedAccount(item) {
  return (
    typeof item.did === "string" &&
    item.did.length > 0 &&
    typeof item.handle === "string" &&
    item.handle.length > 0 &&
    typeof item.email === "string" &&
    item.email.length > 0 &&
    (item.emailConfirmedAt === null ||
      typeof item.emailConfirmedAt === "string") &&
    (item.status === "active" || item.status === "deactivated") &&
    typeof item.createdAt === "string" &&
    item.createdAt.length > 0 &&
    (item.takenDown === undefined || item.takenDown === true)
  );
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectAppPasswordEntry(entry, did, expectedSalt, seenNames) {
  if (!isPlainObject(entry)) {
    throw new Error(`Invalid appPasswords entry for account ${did}`);
  }
  const name = normalizeAppPasswordName(entry.name, seenNames, did);
  if (!isValidIsoDatetime(entry.createdAt)) {
    throw new Error(`Invalid appPasswords createdAt for account ${did}`);
  }
  if (typeof entry.privileged !== "boolean") {
    throw new Error(`Invalid appPasswords privileged flag for account ${did}`);
  }
  if (
    !isValidAtprotoScryptHash(entry.passwordScrypt) ||
    !entry.passwordScrypt.startsWith(`${expectedSalt}:`)
  ) {
    throw new Error(`Invalid appPasswords passwordScrypt for account ${did}`);
  }
  return {
    name,
    passwordScrypt: entry.passwordScrypt,
    createdAt: entry.createdAt,
    privileged: entry.privileged,
  };
}

export function projectImportAccount(item) {
  const projected = projectCanonicalAccount(item);
  if (!isValidProjectedAccount(projected)) {
    throw new Error("Export file contains an invalid account record");
  }
  if (item.passwordScrypt !== undefined) {
    if (!isValidAtprotoScryptHash(item.passwordScrypt)) {
      throw new Error(
        `Invalid passwordScrypt hash for account ${projected.did}`,
      );
    }
    projected.passwordScrypt = item.passwordScrypt;
  }
  if (item.appPasswords !== undefined) {
    if (
      !Array.isArray(item.appPasswords) ||
      item.appPasswords.length > MAX_APP_PASSWORDS
    ) {
      throw new Error(`Invalid appPasswords list for account ${projected.did}`);
    }
    const expectedSalt = expectedAppPasswordSalt(projected.did);
    const seenNames = new Set();
    projected.appPasswords = item.appPasswords.map((entry) =>
      projectAppPasswordEntry(entry, projected.did, expectedSalt, seenNames),
    );
  }
  return projected;
}

export function validateManifestPayload(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Export file is not valid JSON");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.accounts) ||
    typeof parsed.manifestDigest !== "string" ||
    !SHA256_HEX_RE.test(parsed.manifestDigest)
  ) {
    throw new Error(
      "Export file must contain an accounts array and 64-char hex manifestDigest",
    );
  }
  if (parsed.manifestVersion !== MANIFEST_FORMAT_VERSION) {
    throw new Error(
      `Unsupported export manifestVersion ${JSON.stringify(parsed.manifestVersion)}; this importer supports version ${MANIFEST_FORMAT_VERSION}`,
    );
  }
  const accounts = parsed.accounts.map((item) => {
    const projected = projectImportAccount(item);
    if (!isValidProjectedAccount(projected)) {
      throw new Error("Export file contains an invalid account record");
    }
    return projected;
  });
  const computedDigest = computeManifestDigest(accounts);
  if (computedDigest !== parsed.manifestDigest) {
    throw new Error("Manifest digest mismatch");
  }
  if (accounts.length === 0) {
    throw new Error(
      "Export manifest contains 0 accounts; empty stock PDSes must use empty-stock mode",
    );
  }
  return { manifestDigest: computedDigest, accounts };
}

function measureBatchBytes(hostId, importId, dryRun, accounts) {
  return Buffer.byteLength(
    JSON.stringify({ hostId, importId, dryRun, accounts }),
    "utf8",
  );
}

export function chunkImportAccounts({
  hostId,
  importId,
  dryRun,
  accounts,
  batchSize = MAX_BATCH_SIZE,
}) {
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_BATCH_SIZE
  ) {
    throw new Error(`batchSize must be between 1 and ${MAX_BATCH_SIZE}`);
  }
  const chunks = [];
  let current = [];

  for (const account of accounts) {
    const candidate = [...current, account];
    const exceedsCount = candidate.length > batchSize;
    const exceedsBytes =
      measureBatchBytes(hostId, importId, dryRun, candidate) > MAX_BATCH_BYTES;

    if (!exceedsCount && !exceedsBytes) {
      current = candidate;
      continue;
    }
    if (current.length === 0) {
      throw new Error(
        `Single account item for ${account.did} exceeds maximum batch payload size of ${MAX_BATCH_BYTES} bytes`,
      );
    }
    chunks.push(current);
    if (
      measureBatchBytes(hostId, importId, dryRun, [account]) > MAX_BATCH_BYTES
    ) {
      throw new Error(
        `Single account item for ${account.did} exceeds maximum batch payload size of ${MAX_BATCH_BYTES} bytes`,
      );
    }
    current = [account];
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function extractSafeIssueList(entries) {
  if (!Array.isArray(entries)) {
    return undefined;
  }
  return entries.map((entry) => {
    const issue = {
      did:
        entry && typeof entry === "object" && typeof entry.did === "string"
          ? entry.did
          : null,
      code:
        entry && typeof entry === "object" && typeof entry.code === "string"
          ? entry.code
          : "UnknownError",
    };
    if (
      entry &&
      typeof entry === "object" &&
      Number.isSafeInteger(entry.index)
    ) {
      issue.index = entry.index;
    }
    return issue;
  });
}

function formatSafeHttpError(status, payload) {
  const safeError = {
    status,
    error:
      payload && typeof payload.error === "string"
        ? payload.error
        : "HttpError",
    message:
      payload && typeof payload.message === "string"
        ? payload.message
        : `Admin XRPC request failed with HTTP ${status}`,
  };
  const mismatches = extractSafeIssueList(payload?.mismatches);
  if (mismatches) {
    safeError.mismatches = mismatches;
  }
  const conflicts = extractSafeIssueList(payload?.conflicts);
  if (conflicts) {
    safeError.conflicts = conflicts;
  }
  return safeError;
}

function buildXrpcUrl(baseUrl, method) {
  const baseWithSlash = baseUrl.toString().endsWith("/")
    ? baseUrl.toString()
    : `${baseUrl.toString()}/`;
  return new URL(`${ADMIN_NSID_PREFIX}${method}`, baseWithSlash);
}

export async function postAdminXrpc({
  baseUrl,
  method,
  authorization,
  body,
  fetchImpl = fetch,
  sleepImpl = delay,
}) {
  const url = buildXrpcUrl(baseUrl, method);
  const serialized = JSON.stringify(body);

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization,
      },
      body: serialized,
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => {});
      await sleepImpl(parseRetryAfterMs(retryAfter));
      continue;
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const details = formatSafeHttpError(response.status, payload);
      throw new ImportScriptError(details.message, details);
    }
    return payload;
  }
  throw new ImportScriptError("Exceeded maximum 429 retries", {
    status: 429,
    error: "RateLimitExceeded",
  });
}

function toSafeIssue(item) {
  if (!item) {
    return null;
  }
  if (item.outcome !== "conflict" && item.outcome !== "invalid") {
    return null;
  }
  const did = typeof item.did === "string" ? item.did : "";
  const code = typeof item.errorCode === "string" ? item.errorCode : "Conflict";
  return { did, code };
}

function collectResultIssues(results) {
  if (!Array.isArray(results)) {
    return [];
  }
  const issues = [];
  for (const item of results) {
    const issue = toSafeIssue(item);
    if (issue) {
      issues.push(issue);
    }
  }
  return issues;
}

function collectBatchIssues(response) {
  const issues = [];
  if (response?.verified === false) {
    const mismatches = extractSafeIssueList(response.mismatches) ?? [];
    if (mismatches.length === 0) {
      issues.push({ did: "", code: "PdsImportVerificationFailed" });
    } else {
      issues.push(...mismatches);
    }
  }
  issues.push(...collectResultIssues(response?.results));
  return issues;
}

function validateImportInputs({
  entrywayUrl,
  hostId,
  revision,
  adminPassword,
  batchSize,
}) {
  const parsedUrl = validateHttpUrl(entrywayUrl, "--entryway-url");
  if (typeof hostId !== "string" || !HOST_ID_RE.test(hostId)) {
    throw new Error(
      "--host-id must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/",
    );
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("--revision must be a positive integer");
  }
  if (typeof adminPassword !== "string" || adminPassword.length === 0) {
    throw new Error("Admin password must be non-empty");
  }
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_BATCH_SIZE
  ) {
    throw new Error(`--batch-size must be between 1 and ${MAX_BATCH_SIZE}`);
  }
  return parsedUrl;
}

async function startImportSession({
  baseUrl,
  authorization,
  hostId,
  revision,
  exportDigest,
  expectedAccountCount,
  trustUnconfirmedEmails,
  commandKey,
  fetchImpl,
  sleepImpl,
}) {
  const session = await postAdminXrpc({
    baseUrl,
    method: "startPdsImport",
    authorization,
    body: {
      hostId,
      revision,
      exportDigest,
      expectedAccountCount,
      trustUnconfirmedEmails,
      commandKey,
    },
    fetchImpl,
    sleepImpl,
  });
  if (!session || typeof session.id !== "string" || session.id.length === 0) {
    throw new ImportScriptError("startPdsImport returned an invalid session", {
      error: "InvalidSession",
    });
  }
  return session;
}

async function runImportBatches({
  baseUrl,
  authorization,
  hostId,
  importId,
  dryRun,
  chunks,
  fetchImpl,
  sleepImpl,
}) {
  let importedCount = 0;
  const collectedIssues = [];

  for (const chunk of chunks) {
    const batchResult = await postAdminXrpc({
      baseUrl,
      method: "importPdsAccountBatch",
      authorization,
      body: {
        hostId,
        importId,
        dryRun,
        accounts: chunk,
      },
      fetchImpl,
      sleepImpl,
    });
    if (typeof batchResult?.importedCount === "number") {
      importedCount += batchResult.importedCount;
    }
    const batchIssues = collectBatchIssues(batchResult);
    if (batchIssues.length > 0) {
      collectedIssues.push(...batchIssues);
      if (!dryRun) {
        throw new ImportScriptError(
          "Batch import returned verification or conflict failures",
          {
            status: 409,
            error: "PdsImportBatchFailed",
            issues: collectedIssues,
          },
        );
      }
    }
  }

  return { importedCount, collectedIssues };
}

function buildDryRunSummary({
  hostId,
  revision,
  session,
  batches,
  collectedIssues,
}) {
  if (collectedIssues.length > 0) {
    throw new ImportScriptError(
      "Dry run reported verification mismatches or account conflicts",
      {
        dryRun: true,
        verified: false,
        issues: collectedIssues,
      },
    );
  }
  return {
    hostId,
    revision,
    importId: session.id,
    dryRun: true,
    batches,
    importedCount: 0,
    verified: true,
    state: typeof session.state === "string" ? session.state : "open",
  };
}

async function completeImportSession({
  baseUrl,
  authorization,
  hostId,
  revision,
  importId,
  completeCommandKey,
  batches,
  importedCount,
  fetchImpl,
  sleepImpl,
}) {
  const completedSession = await postAdminXrpc({
    baseUrl,
    method: "completePdsImport",
    authorization,
    body: {
      hostId,
      importId,
      commandKey: completeCommandKey,
    },
    fetchImpl,
    sleepImpl,
  });
  const finalCount =
    typeof completedSession?.importedCount === "number"
      ? completedSession.importedCount
      : importedCount;
  const finalState =
    typeof completedSession?.state === "string"
      ? completedSession.state
      : "completed";
  return {
    hostId,
    revision,
    importId,
    dryRun: false,
    batches,
    importedCount: finalCount,
    verified: true,
    state: finalState,
  };
}

export async function runImport({
  entrywayUrl,
  hostId,
  revision,
  filePath,
  adminPassword,
  batchSize = MAX_BATCH_SIZE,
  trustUnconfirmedEmails = false,
  dryRun = false,
  commandKey,
  fetchImpl = fetch,
  sleepImpl = delay,
}) {
  const parsedUrl = validateImportInputs({
    entrywayUrl,
    hostId,
    revision,
    adminPassword,
    batchSize,
  });

  const rawManifest = readFileSync(filePath, "utf8");
  const { manifestDigest, accounts } = validateManifestPayload(rawManifest);
  const resolvedCommandKey = buildCommandKey(
    hostId,
    revision,
    manifestDigest,
    commandKey,
  );
  const authorization = `Basic ${Buffer.from(`admin:${adminPassword}`).toString("base64")}`;

  const session = await startImportSession({
    baseUrl: parsedUrl,
    authorization,
    hostId,
    revision,
    exportDigest: manifestDigest,
    expectedAccountCount: accounts.length,
    trustUnconfirmedEmails,
    commandKey: resolvedCommandKey,
    fetchImpl,
    sleepImpl,
  });

  if (session.state === "completed" && !dryRun) {
    return {
      hostId,
      revision,
      importId: session.id,
      dryRun: false,
      batches: 0,
      importedCount:
        typeof session.importedCount === "number"
          ? session.importedCount
          : accounts.length,
      verified: true,
      state: "completed",
      alreadyCompleted: true,
    };
  }

  const chunks = chunkImportAccounts({
    hostId,
    importId: session.id,
    dryRun,
    accounts,
    batchSize,
  });

  const { importedCount, collectedIssues } = await runImportBatches({
    baseUrl: parsedUrl,
    authorization,
    hostId,
    importId: session.id,
    dryRun,
    chunks,
    fetchImpl,
    sleepImpl,
  });

  if (dryRun) {
    return buildDryRunSummary({
      hostId,
      revision,
      session,
      batches: chunks.length,
      collectedIssues,
    });
  }

  return completeImportSession({
    baseUrl: parsedUrl,
    authorization,
    hostId,
    revision,
    importId: session.id,
    completeCommandKey: buildCompleteCommandKey(resolvedCommandKey),
    batches: chunks.length,
    importedCount,
    fetchImpl,
    sleepImpl,
  });
}

const VALUE_FLAGS = new Set([
  "--entryway-url",
  "--host-id",
  "--revision",
  "--file",
  "--admin-password-env",
  "--batch-size",
  "--command-key",
]);

const BOOLEAN_FLAGS = new Set(["--trust-unconfirmed-emails", "--dry-run"]);

function readFlagValue(argv, index, rawArg) {
  const eqIdx = rawArg.indexOf("=");
  if (eqIdx !== -1) {
    return {
      flag: rawArg.slice(0, eqIdx),
      value: rawArg.slice(eqIdx + 1),
      nextIndex: index,
    };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing value for ${rawArg}`);
  }
  return { flag: rawArg, value, nextIndex: index + 1 };
}

function parsePositiveIntFlag(raw, flagName) {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flagName} must be a positive integer`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flagName} must be a positive safe integer`);
  }
  return parsed;
}

function applyImportFlag(argv, index, values, booleans) {
  const arg = argv[index];
  if (BOOLEAN_FLAGS.has(arg)) {
    booleans.add(arg);
    return index;
  }
  const eqIdx = arg.indexOf("=");
  const flagName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
  if (!VALUE_FLAGS.has(flagName)) {
    throw new Error(`Unknown flag: ${flagName}`);
  }
  const { flag, value, nextIndex } = readFlagValue(argv, index, arg);
  if (value.length === 0) {
    throw new Error(`Empty value for ${flag}`);
  }
  if (values.has(flag)) {
    throw new Error(`Duplicate flag: ${flag}`);
  }
  values.set(flag, value);
  return nextIndex;
}

export function parseImportArgs(argv) {
  const values = new Map();
  const booleans = new Set();
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    i = applyImportFlag(argv, i, values, booleans);
  }

  if (help) {
    return { help: true };
  }
  return validateImportOptions(values, booleans);
}

function validateImportOptions(values, booleans) {
  const entrywayUrl = values.get("--entryway-url");
  const hostId = values.get("--host-id");
  const rawRevision = values.get("--revision");
  const filePath = values.get("--file");
  if (!entrywayUrl || !hostId || !rawRevision || !filePath) {
    throw new Error(
      "--entryway-url, --host-id, --revision, and --file are required",
    );
  }
  const adminPasswordEnv =
    values.get("--admin-password-env") ?? "ADMIN_PASSWORD";
  if (!ENV_VAR_RE.test(adminPasswordEnv)) {
    throw new Error(
      "--admin-password-env must be a valid environment variable name",
    );
  }
  const revision = parsePositiveIntFlag(rawRevision, "--revision");
  const rawBatchSize = values.get("--batch-size");
  const batchSize =
    rawBatchSize !== undefined
      ? parsePositiveIntFlag(rawBatchSize, "--batch-size")
      : MAX_BATCH_SIZE;
  if (batchSize > MAX_BATCH_SIZE) {
    throw new Error(`--batch-size must be between 1 and ${MAX_BATCH_SIZE}`);
  }
  return {
    help: false,
    entrywayUrl,
    hostId,
    revision,
    filePath,
    adminPasswordEnv,
    batchSize,
    trustUnconfirmedEmails: booleans.has("--trust-unconfirmed-emails"),
    dryRun: booleans.has("--dry-run"),
    commandKey: values.get("--command-key"),
  };
}

function printImportUsage() {
  process.stdout.write(
    [
      "Usage:",
      "  node scripts/import-pds-accounts.mjs --entryway-url <url> --host-id <id> --revision <n> --file <export.json> [--admin-password-env ADMIN_PASSWORD] [--batch-size 50] [--trust-unconfirmed-emails] [--dry-run] [--command-key <key>]",
      "",
    ].join("\n"),
  );
}

async function runCli(argv) {
  const options = parseImportArgs(argv);
  if (options.help) {
    printImportUsage();
    return;
  }

  const adminPassword = new Map(Object.entries(process.env)).get(
    options.adminPasswordEnv,
  );
  if (!adminPassword) {
    throw new Error(
      `Missing Entryway admin password in environment variable ${options.adminPasswordEnv}`,
    );
  }

  const summary = await runImport({
    entrywayUrl: options.entrywayUrl,
    hostId: options.hostId,
    revision: options.revision,
    filePath: options.filePath,
    adminPassword,
    batchSize: options.batchSize,
    trustUnconfirmedEmails: options.trustUnconfirmedEmails,
    dryRun: options.dryRun,
    commandKey: options.commandKey,
  });

  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    const payload =
      error instanceof ImportScriptError
        ? {
            error: error.details?.error ?? "ImportFailed",
            message: error.message,
            ...(error.details ?? {}),
          }
        : {
            error: "ImportFailed",
            message: error instanceof Error ? error.message : "Import failed",
          };
    process.stderr.write(`${JSON.stringify(payload)}\n`);
    process.exitCode = 1;
  }
}

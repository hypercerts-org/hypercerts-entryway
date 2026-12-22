import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import Database from "better-sqlite3";
import { z } from "zod";

/** Version of the export file format that the importer accepts. */
export const MANIFEST_FORMAT_VERSION = 1;

const PLC_SUFFIX_RE = /^[a-z2-7]{24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACCOUNT_INFO_CHUNK_SIZE = 100;
const LIST_REPOS_LIMIT = 1000;
const HTTP_TIMEOUT_MS = 15_000;
// Entryway's stored-name and per-account limits (src/accounts/app-password-rules.ts).
const MAX_APP_PASSWORD_NAME_LENGTH = 64;
const MAX_APP_PASSWORDS = 50;
const ATPROTO_SCRYPT_HASH_RE = /^[0-9a-f]{32}:[0-9a-f]{128}$/;
const isoDatetimeSchema = z.iso.datetime({ offset: true });

// Every account is exported, whatever its state. LEFT JOIN keeps an actor
// without a login row visible, so it is reported instead of silently dropped.
const SQLITE_EXPORT_QUERY = `
  SELECT act.did, act.handle, a.email, a.emailConfirmedAt, act.createdAt, act.deactivatedAt, act.takedownRef
  FROM actor act
  LEFT JOIN account a ON a.did = act.did
  ORDER BY act.did ASC
`;

const SQLITE_EXPORT_WITH_PASSWORDS_QUERY = `
  SELECT act.did, act.handle, a.email, a.emailConfirmedAt, a.passwordScrypt, act.createdAt, act.deactivatedAt, act.takedownRef
  FROM actor act
  LEFT JOIN account a ON a.did = act.did
  ORDER BY act.did ASC
`;

const SQLITE_APP_PASSWORD_QUERY = `
  SELECT did, name, passwordScrypt, createdAt, privileged
  FROM app_password
  ORDER BY did ASC, createdAt ASC, name ASC
`;

function byKey([left], [right]) {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function unsupportedCanonicalValue(value) {
  throw new TypeError(
    `Canonical JSON values must be JSON-compatible, not ${typeof value}`,
  );
}

/** Key-sorted JSON matching src/plc/canonical.ts. */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${Array.from(value, (item, index) =>
      index in value
        ? canonicalJson(item)
        : unsupportedCanonicalValue(undefined),
    ).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .sort(byKey)
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  const text = typeof value === "bigint" ? undefined : JSON.stringify(value);
  return text ?? unsupportedCanonicalValue(value);
}

export function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function projectCanonicalAccount(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new TypeError("Account item must be a plain object");
  }
  return {
    did: item.did,
    handle: item.handle,
    email: item.email,
    emailConfirmedAt: item.emailConfirmedAt,
    status: item.status,
    createdAt: item.createdAt,
    // Only when present, so an export without takedowns keeps its digest.
    ...(item.takenDown !== undefined ? { takenDown: item.takenDown } : {}),
  };
}

/** Computes sha256(canonicalJson(accounts)) over the 6 canonical identity fields. */
export function computeManifestDigest(accounts) {
  if (!Array.isArray(accounts)) {
    throw new TypeError("accounts must be an array");
  }
  const canonicalAccounts = accounts.map(projectCanonicalAccount);
  return sha256Hex(canonicalJson(canonicalAccounts));
}

/** Matches src/accounts/rules.ts normalizeEmail exactly. */
export function normalizeEmail(email) {
  if (typeof email !== "string") {
    throw new Error("Provide a valid email address");
  }
  const normalized = email.trim().toLowerCase();
  if (normalized.length > 254 || !EMAIL_RE.test(normalized)) {
    throw new Error("Provide a valid email address");
  }
  return normalized;
}

export function isValidIsoDatetime(value) {
  return (
    typeof value === "string" &&
    isoDatetimeSchema.safeParse(value).success &&
    Number.isFinite(Date.parse(value))
  );
}

export function isValidAtprotoScryptHash(value) {
  return typeof value === "string" && ATPROTO_SCRYPT_HASH_RE.test(value);
}

export function expectedAppPasswordSalt(did) {
  return createHash("sha256")
    .update(did, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");
}

export function hasControlChars(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function normalizeAppPasswordName(rawName, seenNames, did) {
  // Names are left out of messages: they are the account holder's own text.
  const invalidName = () =>
    new Error(
      `Invalid app password name for account ${did}: Entryway stores names of 1 to ${MAX_APP_PASSWORD_NAME_LENGTH} characters, without control characters, after trimming surrounding spaces. Rename or revoke that app password in the PDS, then export again.`,
    );
  if (typeof rawName !== "string" || hasControlChars(rawName)) {
    throw invalidName();
  }
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_APP_PASSWORD_NAME_LENGTH) {
    throw invalidName();
  }
  if (seenNames.has(trimmed)) {
    throw new Error(
      `Duplicate app password name for account ${did}: two of its app passwords have the same name once surrounding spaces are trimmed, and Entryway keeps one per name. Rename or revoke one in the PDS, then export again.`,
    );
  }
  seenNames.add(trimmed);
  return trimmed;
}

function isValidWebDid(did) {
  try {
    const [authority, ...path] = did.slice(8).split(":");
    if (!authority || path.some((part) => !part)) {
      return false;
    }
    const decodedAuthority = decodeURIComponent(authority);
    const url = new URL(`https://${decodedAuthority}/`);
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return false;
    }
    const decodedPath = path.map((part) => decodeURIComponent(part));
    return !decodedPath.some(
      (part) => part.includes("/") || part === "." || part === "..",
    );
  } catch {
    return false;
  }
}

/** Matches src/database/drizzle/pds-import.ts isValidImportDid exactly. */
export function isValidImportDid(did) {
  if (typeof did !== "string" || !isValidDid(did)) {
    return false;
  }
  if (did.startsWith("did:plc:")) {
    return PLC_SUFFIX_RE.test(did.slice(8));
  }
  if (did.startsWith("did:web:")) {
    return isValidWebDid(did);
  }
  return false;
}

export function validateHttpUrl(rawUrl, flagName) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error(`${flagName} must be a non-empty HTTP(S) URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${flagName} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${flagName} must use http: or https:`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(
      `${flagName} must not contain credentials, query parameters, or fragments`,
    );
  }
  return parsed;
}

function tryNormalizeEmail(email) {
  try {
    return normalizeEmail(email);
  } catch {
    return null;
  }
}

function normalizeHandle(rawHandle) {
  if (typeof rawHandle !== "string") {
    return null;
  }
  const normalized = rawHandle.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized === "handle.invalid" ||
    !isValidHandle(normalized)
  ) {
    return null;
  }
  return normalized;
}

function normalizeConfirmationTimestamp(value) {
  if (value === null || value === undefined) {
    return { valid: true, value: null };
  }
  if (!isValidIsoDatetime(value)) {
    return { valid: false, value: null };
  }
  return { valid: true, value };
}

function normalizeAccountStatus(deactivatedAt) {
  if (deactivatedAt === null || deactivatedAt === undefined) {
    return { valid: true, status: "active" };
  }
  if (!isValidIsoDatetime(deactivatedAt)) {
    return { valid: false, status: "active" };
  }
  return { valid: true, status: "deactivated" };
}

function createEmptySummary() {
  return {
    total: 0,
    active: 0,
    deactivated: 0,
    takenDown: 0,
    confirmed: 0,
    unconfirmed: 0,
  };
}

/** Returns the manifest record, or the names of the fields Entryway cannot store. */
function evaluateCandidateRow(row) {
  const handle = normalizeHandle(row.handle);
  const email = tryNormalizeEmail(row.email);
  const confirmed = normalizeConfirmationTimestamp(row.emailConfirmedAt);
  const statusResult = normalizeAccountStatus(row.deactivatedAt);
  const invalid = [
    !isValidImportDid(row.did) && "did",
    !handle && "handle",
    !email && "email",
    !confirmed.valid && "emailConfirmedAt",
    !statusResult.valid && "deactivatedAt",
    !isValidIsoDatetime(row.createdAt) && "createdAt",
  ].filter(Boolean);
  if (invalid.length > 0) return { invalid };
  return {
    record: {
      did: row.did,
      handle,
      email,
      emailConfirmedAt: confirmed.value,
      status: statusResult.status,
      createdAt: row.createdAt,
      ...(row.takenDown === true || row.takedownRef != null
        ? { takenDown: true }
        : {}),
    },
  };
}

/** DIDs and field names only: the values are personal data. */
function assertEveryAccountExportable(unexportable) {
  if (unexportable.length === 0) return;
  const listed = unexportable
    .map(({ did, invalid }) => `${did} (${invalid.join(", ")})`)
    .join("; ");
  throw new Error(
    `${unexportable.length} account(s) cannot be imported, so nothing was exported. Repair them on the PDS, then export again: ${listed}`,
  );
}

function compareDidAscending(left, right) {
  if (left.did < right.did) return -1;
  return left.did > right.did ? 1 : 0;
}

function normalizeSqlitePrivileged(value) {
  if (value === 0 || value === false) return false;
  if (value === 1 || value === true) return true;
  return null;
}

function indexAppPasswordsByDid(rows) {
  const byDid = new Map();
  for (const row of rows) {
    let list = byDid.get(row.did);
    if (!list) {
      list = [];
      byDid.set(row.did, list);
    }
    list.push(row);
  }
  return byDid;
}

function validateAppPasswordRow(appRow, did, expectedSalt, seenNames) {
  const name = normalizeAppPasswordName(appRow.name, seenNames, did);
  if (!isValidIsoDatetime(appRow.createdAt)) {
    throw new Error(`Invalid app_password createdAt for account ${did}`);
  }
  const privileged = normalizeSqlitePrivileged(appRow.privileged);
  if (privileged === null) {
    throw new Error(`Invalid app_password privileged flag for account ${did}`);
  }
  if (
    !isValidAtprotoScryptHash(appRow.passwordScrypt) ||
    !appRow.passwordScrypt.startsWith(`${expectedSalt}:`)
  ) {
    throw new Error(`Invalid app_password passwordScrypt for account ${did}`);
  }
  return {
    name,
    passwordScrypt: appRow.passwordScrypt,
    createdAt: appRow.createdAt,
    privileged,
  };
}

function attachSqliteCredentials(
  record,
  row,
  { includePasswords, includeAppPasswords, appPasswordsByDid },
) {
  if (includePasswords) {
    if (!isValidAtprotoScryptHash(row.passwordScrypt)) {
      throw new Error(`Invalid passwordScrypt hash for account ${record.did}`);
    }
    record.passwordScrypt = row.passwordScrypt;
  }
  if (!includeAppPasswords) {
    return;
  }
  const appRows = appPasswordsByDid.get(record.did);
  if (!appRows || appRows.length === 0) {
    return;
  }
  if (appRows.length > MAX_APP_PASSWORDS) {
    throw new Error(
      `Account ${record.did} has ${appRows.length} app passwords: Entryway stores at most ${MAX_APP_PASSWORDS} per account. Revoke unused app passwords in the PDS, then export again.`,
    );
  }
  const expectedSalt = expectedAppPasswordSalt(record.did);
  const seenNames = new Set();
  record.appPasswords = appRows.map((appRow) =>
    validateAppPasswordRow(appRow, record.did, expectedSalt, seenNames),
  );
}

function finalizeExport({
  serviceDid,
  publicUrl,
  source,
  candidateRows,
  unexportable = [],
  includePasswords = false,
  includeAppPasswords = false,
  appPasswordsByDid = new Map(),
}) {
  const summary = createEmptySummary();
  const accounts = [];
  const rejected = [...unexportable];
  for (const row of candidateRows) {
    const { record, invalid } = evaluateCandidateRow(row);
    if (!record) {
      rejected.push({ did: row.did, invalid });
      continue;
    }
    attachSqliteCredentials(record, row, {
      includePasswords,
      includeAppPasswords,
      appPasswordsByDid,
    });
    accounts.push(record);
    if (record.status === "deactivated") summary.deactivated += 1;
    else summary.active += 1;
    if (record.takenDown) summary.takenDown += 1;
    if (record.emailConfirmedAt !== null) summary.confirmed += 1;
    else summary.unconfirmed += 1;
  }
  assertEveryAccountExportable(rejected);
  accounts.sort(compareDidAscending);
  summary.total = accounts.length;
  const manifestDigest = computeManifestDigest(accounts);
  return {
    manifestVersion: MANIFEST_FORMAT_VERSION,
    source,
    serviceDid,
    publicUrl,
    exportedAt: new Date().toISOString(),
    manifestDigest,
    summary,
    accounts,
  };
}

export function exportAccountsFromSqlite({
  sqlitePath,
  serviceDid,
  publicUrl,
  includePasswords = false,
  includeAppPasswords = false,
}) {
  if (!isValidImportDid(serviceDid)) {
    throw new Error("--service-did must be a valid did:plc or did:web DID");
  }
  const parsedPublicUrl = validateHttpUrl(publicUrl, "--public-url");
  const normalizedPublicUrl =
    parsedPublicUrl.pathname === "/"
      ? parsedPublicUrl.origin
      : parsedPublicUrl.toString();

  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  let rows;
  let appPasswordRows = [];
  try {
    const accountQuery = includePasswords
      ? SQLITE_EXPORT_WITH_PASSWORDS_QUERY
      : SQLITE_EXPORT_QUERY;
    rows = db.prepare(accountQuery).all();
    if (includeAppPasswords) {
      appPasswordRows = db.prepare(SQLITE_APP_PASSWORD_QUERY).all();
    }
  } finally {
    db.close();
  }

  return finalizeExport({
    serviceDid,
    publicUrl: normalizedPublicUrl,
    source: "sqlite",
    candidateRows: rows,
    includePasswords,
    includeAppPasswords,
    appPasswordsByDid: indexAppPasswordsByDid(appPasswordRows),
  });
}

async function fetchJson(fetchImpl, url, headers = {}) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `PDS request failed (${response.status}) for ${url.pathname}`,
    );
  }
  return response.json();
}

function buildUrlWithPath(baseUrl, pathnameAndQuery) {
  const baseWithSlash = baseUrl.toString().endsWith("/")
    ? baseUrl.toString()
    : `${baseUrl.toString()}/`;
  const relative = pathnameAndQuery.startsWith("/")
    ? pathnameAndQuery.slice(1)
    : pathnameAndQuery;
  return new URL(relative, baseWithSlash);
}

async function fetchAllRepoDids(fetchImpl, baseUrl) {
  const seenDids = new Set();
  const takenDown = new Set();
  const seenCursors = new Set();
  let cursor;

  while (true) {
    const query = new URLSearchParams({ limit: String(LIST_REPOS_LIMIT) });
    if (cursor) query.set("cursor", cursor);
    const url = buildUrlWithPath(
      baseUrl,
      `xrpc/com.atproto.sync.listRepos?${query.toString()}`,
    );
    const data = await fetchJson(fetchImpl, url);
    if (!Array.isArray(data?.repos)) {
      throw new Error("listRepos returned no repos array");
    }
    for (const repo of data.repos) {
      if (typeof repo?.did !== "string") {
        throw new Error("listRepos returned a repository without a DID");
      }
      seenDids.add(repo.did);
      if (repo.status === "takendown") takenDown.add(repo.did);
    }
    const nextCursor =
      typeof data.cursor === "string" && data.cursor.length > 0
        ? data.cursor
        : undefined;
    if (!nextCursor || data.repos.length === 0) break;
    if (seenCursors.has(nextCursor)) {
      throw new Error("listRepos repeated a cursor");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return { dids: [...seenDids], takenDown };
}

function indexAccountInfosByDid(infos) {
  const byDid = new Map();
  if (!Array.isArray(infos)) {
    return byDid;
  }
  for (const info of infos) {
    if (info && typeof info.did === "string") {
      byDid.set(info.did, info);
    }
  }
  return byDid;
}

function mapChunkToCandidateRows(chunk, byDid, unexportable, takenDown) {
  const rows = [];
  for (const did of chunk) {
    const info = byDid.get(did);
    if (!info) {
      unexportable.push({ did, invalid: ["no account info"] });
      continue;
    }
    rows.push({
      did: info.did,
      handle: info.handle,
      email: info.email,
      emailConfirmedAt: info.emailConfirmedAt ?? null,
      createdAt: info.indexedAt ?? info.createdAt,
      deactivatedAt: info.deactivatedAt ?? null,
      takenDown: takenDown.has(did),
    });
  }
  return rows;
}

async function fetchAccountInfosChunk({
  fetchImpl,
  baseUrl,
  authorization,
  chunk,
  unexportable,
  takenDown,
}) {
  const query = new URLSearchParams();
  for (const did of chunk) {
    query.append("dids", did);
  }
  const url = buildUrlWithPath(
    baseUrl,
    `xrpc/com.atproto.admin.getAccountInfos?${query.toString()}`,
  );
  const data = await fetchJson(fetchImpl, url, { authorization });
  const byDid = indexAccountInfosByDid(data?.infos);
  return mapChunkToCandidateRows(chunk, byDid, unexportable, takenDown);
}

async function fetchAccountInfosChunked({
  fetchImpl,
  baseUrl,
  authorization,
  dids,
  unexportable,
  takenDown,
}) {
  const candidateRows = [];
  for (let i = 0; i < dids.length; i += ACCOUNT_INFO_CHUNK_SIZE) {
    const chunk = dids.slice(i, i + ACCOUNT_INFO_CHUNK_SIZE);
    const rows = await fetchAccountInfosChunk({
      fetchImpl,
      baseUrl,
      authorization,
      chunk,
      unexportable,
      takenDown,
    });
    candidateRows.push(...rows);
  }
  return candidateRows;
}

export async function exportAccountsFromPdsHttp({
  pdsUrl,
  adminPassword,
  serviceDid,
  publicUrl,
  fetchImpl = fetch,
}) {
  const parsedPdsUrl = validateHttpUrl(pdsUrl, "--pds-url");
  if (typeof adminPassword !== "string" || adminPassword.length === 0) {
    throw new Error("PDS admin password must be non-empty");
  }
  const authorization = `Basic ${Buffer.from(`admin:${adminPassword}`).toString("base64")}`;

  let describeServerData;
  if (!serviceDid) {
    const describeUrl = buildUrlWithPath(
      parsedPdsUrl,
      "xrpc/com.atproto.server.describeServer",
    );
    describeServerData = await fetchJson(fetchImpl, describeUrl);
  }

  const resolvedServiceDid = serviceDid ?? describeServerData?.did;
  if (!isValidImportDid(resolvedServiceDid)) {
    throw new Error(
      "Resolved PDS serviceDid is not a valid did:plc or did:web",
    );
  }

  // --pds-url is usually an internal address, so the public URL is never inferred.
  const parsedPublicUrl = validateHttpUrl(publicUrl, "--public-url");
  const resolvedPublicUrl =
    parsedPublicUrl.pathname === "/"
      ? parsedPublicUrl.origin
      : parsedPublicUrl.toString();

  const unexportable = [];
  const repos = await fetchAllRepoDids(fetchImpl, parsedPdsUrl);
  const candidateRows = await fetchAccountInfosChunked({
    fetchImpl,
    baseUrl: parsedPdsUrl,
    authorization,
    dids: repos.dids,
    unexportable,
    takenDown: repos.takenDown,
  });

  return finalizeExport({
    serviceDid: resolvedServiceDid,
    publicUrl: resolvedPublicUrl,
    source: "pds-http",
    candidateRows,
    unexportable,
  });
}

export function writeExportFileAtomic(outPath, exportPayload) {
  const resolvedOut = resolve(outPath);
  const dir = dirname(resolvedOut);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(resolvedOut)}.tmp-${randomUUID()}`);
  const serialized = `${JSON.stringify(exportPayload, null, 2)}\n`;
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  let closed = false;
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, serialized, "utf8");
    closeSync(fd);
    closed = true;
    renameSync(tmpPath, resolvedOut);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup unlink error.
    }
    throw error;
  }
  return resolvedOut;
}

const VALUE_FLAGS = new Set([
  "--sqlite",
  "--pds-url",
  "--admin-password-env",
  "--service-did",
  "--public-url",
  "--out",
]);

const BOOLEAN_FLAGS = new Set([
  "--include-passwords",
  "--include-app-passwords",
]);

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

function storeExportFlag(argv, index, flags, booleans) {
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
  if (flags.has(flag)) {
    throw new Error(`Duplicate flag: ${flag}`);
  }
  flags.set(flag, value);
  return nextIndex;
}

export function parseExportArgs(argv) {
  const flags = new Map();
  const booleans = new Set();
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    i = storeExportFlag(argv, i, flags, booleans);
  }
  if (help) {
    return { help: true };
  }
  return validateExportOptions(flags, booleans);
}

function validateExportOptions(flags, booleans) {
  const sqlitePath = flags.get("--sqlite");
  const pdsUrl = flags.get("--pds-url");
  if ((sqlitePath && pdsUrl) || (!sqlitePath && !pdsUrl)) {
    throw new Error("Specify exactly one of --sqlite or --pds-url");
  }
  const includePasswords = booleans.has("--include-passwords");
  const includeAppPasswords = booleans.has("--include-app-passwords");
  if ((includePasswords || includeAppPasswords) && pdsUrl) {
    throw new Error(
      "--include-passwords and --include-app-passwords require --sqlite mode",
    );
  }
  const outPath = flags.get("--out");
  if (!outPath) {
    throw new Error("--out is required");
  }
  const serviceDid = flags.get("--service-did");
  const publicUrl = flags.get("--public-url");
  if (pdsUrl && !publicUrl) {
    throw new Error(
      "--pds-url mode requires --public-url (the PDS's public origin, not the internal --pds-url address)",
    );
  }
  if (sqlitePath) {
    if (!serviceDid || !publicUrl) {
      throw new Error(
        "--sqlite mode requires both --service-did and --public-url",
      );
    }
    if (flags.has("--admin-password-env")) {
      throw new Error("--admin-password-env is only valid with --pds-url");
    }
  }
  const adminPasswordEnv =
    flags.get("--admin-password-env") ?? "PDS_ADMIN_PASSWORD";
  if (!ENV_VAR_RE.test(adminPasswordEnv)) {
    throw new Error(
      "--admin-password-env must be a valid environment variable name",
    );
  }
  return {
    help: false,
    sqlitePath,
    pdsUrl,
    adminPasswordEnv,
    serviceDid,
    publicUrl,
    outPath,
    includePasswords,
    includeAppPasswords,
  };
}

function printExportUsage() {
  process.stdout.write(
    [
      "Usage:",
      "  node scripts/export-pds-accounts.mjs --sqlite <path> --service-did <did> --public-url <url> --out <path> [--include-passwords] [--include-app-passwords]",
      "  node scripts/export-pds-accounts.mjs --pds-url <url> --public-url <url> [--admin-password-env PDS_ADMIN_PASSWORD] [--service-did <did>] --out <path>",
      "",
      "Every account is exported, including deactivated, taken-down, pending-deletion and",
      "unconfirmed ones. A taken-down account is marked takenDown and stays taken down at",
      "Entryway after the import. If any account cannot be imported, the export fails and",
      "lists it. Review the export before importing.",
      "",
    ].join("\n"),
  );
}

async function runCli(argv) {
  const options = parseExportArgs(argv);
  if (options.help) {
    printExportUsage();
    return;
  }

  let result;
  if (options.sqlitePath) {
    result = exportAccountsFromSqlite({
      sqlitePath: options.sqlitePath,
      serviceDid: options.serviceDid,
      publicUrl: options.publicUrl,
      includePasswords: options.includePasswords,
      includeAppPasswords: options.includeAppPasswords,
    });
  } else {
    const adminPassword = new Map(Object.entries(process.env)).get(
      options.adminPasswordEnv,
    );
    if (!adminPassword) {
      throw new Error(
        `Missing PDS admin password in environment variable ${options.adminPasswordEnv}`,
      );
    }
    result = await exportAccountsFromPdsHttp({
      pdsUrl: options.pdsUrl,
      adminPassword,
      serviceDid: options.serviceDid,
      publicUrl: options.publicUrl,
    });
  }

  const out = writeExportFileAtomic(options.outPath, result);
  if (options.includePasswords || options.includeAppPasswords) {
    process.stderr.write(
      "WARNING: The exported file (mode 0600) contains password hashes. Keep it confidential and securely delete it after import.\n",
    );
  }
  const safeSummary = {
    out,
    serviceDid: result.serviceDid,
    publicUrl: result.publicUrl,
    manifestDigest: result.manifestDigest,
    summary: result.summary,
  };
  process.stdout.write(`${JSON.stringify(safeSummary, null, 2)}\n`);
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Export failed";
    process.stderr.write(
      `${JSON.stringify({ error: "ExportFailed", message })}\n`,
    );
    process.exitCode = 1;
  }
}

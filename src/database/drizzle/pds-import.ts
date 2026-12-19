import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { assertAccountShape, normalizeEmail } from "../../accounts/rules.js";
import type { AccountRow } from "../../accounts/types.js";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  hasExpectedAtprotoAppSalt,
  isValidAtprotoScryptHash,
} from "../../authentication/password-crypto.mjs";
import { canonicalJson } from "../../plc/canonical.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { serialize } from "../serialization.js";
import {
  PdsImportError,
  type PdsImportAccountInput,
  type PdsImportAccountStatus,
  type PdsImportAppPasswordInput,
  type PdsImportBatchInput,
  type PdsImportBatchResult,
  type PdsImportCommandInput,
  type PdsImportCounts,
  type PdsImportItemOutcome,
  type PdsImportSession,
  type PdsImportSessionState,
  type PdsImportStartInput,
  type PdsImportStatus,
  type PdsImportStore,
} from "../pds-import.port.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PLC_SUFFIX_RE = /^[a-z2-7]{24}$/;
const MAX_IDENTIFIER_LENGTH = 128;
const MAX_BATCH_SIZE = 100;
const MAX_APP_PASSWORDS = 50;
const MAX_APP_PASSWORD_NAME_LENGTH = 64;
const isoDatetimeSchema = z.iso.datetime({ offset: true });

interface StoredImportRequest {
  revision: number;
  exportDigest: string;
  expectedAccountCount: number;
  trustUnconfirmedEmails: boolean;
  completeCommandKey?: string;
  cancelCommandKey?: string;
}

interface ValidatedStartInput {
  revision: number;
  exportDigest: string;
  expectedAccountCount: number;
  trustUnconfirmedEmails: boolean;
  commandKey: string;
}

interface ValidatedCommandInput {
  importId: string;
  commandKey: string;
}

interface ValidatedImportItem {
  did: string;
  handle: string;
  email: string;
  emailConfirmedAt: string | null;
  status: PdsImportAccountStatus;
  createdAt: string;
  payloadDigest: string;
  passwordScrypt?: string | undefined;
  appPasswords?: readonly PdsImportAppPasswordInput[] | undefined;
}

interface QueuedImportWrite extends ValidatedImportItem {
  emailConfirmed: boolean;
  shouldBind: boolean;
}

interface AttestedExistingStock {
  exportDigest: string;
  expectedAccountCount: number;
  trustUnconfirmedEmails: boolean;
}

interface ImportWriteContext {
  hostId: string;
  sessionId: string;
  hostRevision: StoredRow<"pds_host_revisions">;
  now: number;
  userIdByEmail: Map<string, string>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_IDENTIFIER_LENGTH
  );
}

function assertIdentifier(value: unknown): string {
  if (!isIdentifier(value)) {
    throw new PdsImportError("InvalidPdsImportRequest");
  }
  return value;
}

function isSafePositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function isValidIsoDatetime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isoDatetimeSchema.safeParse(value).success &&
    Number.isFinite(Date.parse(value))
  );
}

function parseStoredImportRequest(raw: string): StoredImportRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PdsImportError("PdsImportConflict");
  }
  if (
    !isPlainObject(parsed) ||
    !isSafePositiveInt(parsed.revision) ||
    typeof parsed.exportDigest !== "string" ||
    !SHA256_HEX_RE.test(parsed.exportDigest) ||
    !isSafePositiveInt(parsed.expectedAccountCount) ||
    typeof parsed.trustUnconfirmedEmails !== "boolean"
  ) {
    throw new PdsImportError("PdsImportConflict");
  }
  if (
    (parsed.completeCommandKey !== undefined &&
      !isIdentifier(parsed.completeCommandKey)) ||
    (parsed.cancelCommandKey !== undefined &&
      !isIdentifier(parsed.cancelCommandKey))
  ) {
    throw new PdsImportError("PdsImportConflict");
  }
  const result: StoredImportRequest = {
    revision: parsed.revision,
    exportDigest: parsed.exportDigest,
    expectedAccountCount: parsed.expectedAccountCount,
    trustUnconfirmedEmails: parsed.trustUnconfirmedEmails,
  };
  if (typeof parsed.completeCommandKey === "string") {
    result.completeCommandKey = parsed.completeCommandKey;
  }
  if (typeof parsed.cancelCommandKey === "string") {
    result.cancelCommandKey = parsed.cancelCommandKey;
  }
  return result;
}

function serializeStoredImportRequest(request: StoredImportRequest): string {
  const payload: Record<string, unknown> = {
    revision: request.revision,
    exportDigest: request.exportDigest,
    expectedAccountCount: request.expectedAccountCount,
    trustUnconfirmedEmails: request.trustUnconfirmedEmails,
  };
  if (request.completeCommandKey !== undefined) {
    payload.completeCommandKey = request.completeCommandKey;
  }
  if (request.cancelCommandKey !== undefined) {
    payload.cancelCommandKey = request.cancelCommandKey;
  }
  return JSON.stringify(payload);
}

function parseSessionState(state: string): PdsImportSessionState {
  if (state === "open" || state === "completed" || state === "cancelled") {
    return state;
  }
  throw new PdsImportError("PdsImportConflict");
}

function toSession(row: StoredRow<"pds_host_imports">): PdsImportSession {
  return {
    id: row.id,
    hostId: row.host_id,
    revision: row.revision,
    exportDigest: row.export_digest,
    expectedCount: row.expected_count,
    importedCount: row.imported_count,
    trustUnconfirmedEmails: row.trust_unconfirmed_emails,
    state: parseSessionState(row.state),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function emptyCounts(): PdsImportCounts {
  return {
    imported: 0,
    confirmed: 0,
    unconfirmed: 0,
    bound: 0,
    unbound: 0,
    conflict: 0,
    invalid: 0,
  };
}

function aggregateImportCounts(
  rows: readonly StoredRow<"pds_host_import_items">[],
): PdsImportCounts {
  const counts = emptyCounts();
  for (const row of rows) {
    if (row.outcome === "imported") {
      counts.imported += 1;
      if (row.email_confirmed) counts.confirmed += 1;
      else counts.unconfirmed += 1;
      if (row.browser_bound) counts.bound += 1;
      else counts.unbound += 1;
    } else if (row.outcome === "conflict") {
      counts.conflict += 1;
    } else if (row.outcome === "invalid") {
      counts.invalid += 1;
    }
  }
  return counts;
}

function validateStartInput(
  hostId: string,
  input: PdsImportStartInput,
): ValidatedStartInput {
  assertIdentifier(hostId);
  if (
    !isPlainObject(input) ||
    !isSafePositiveInt(input.revision) ||
    typeof input.exportDigest !== "string" ||
    !SHA256_HEX_RE.test(input.exportDigest) ||
    !isSafePositiveInt(input.expectedAccountCount) ||
    (input.trustUnconfirmedEmails !== undefined &&
      typeof input.trustUnconfirmedEmails !== "boolean") ||
    !isIdentifier(input.commandKey)
  ) {
    throw new PdsImportError("InvalidPdsImportRequest");
  }
  return {
    revision: input.revision,
    exportDigest: input.exportDigest,
    expectedAccountCount: input.expectedAccountCount,
    trustUnconfirmedEmails: input.trustUnconfirmedEmails === true,
    commandKey: input.commandKey,
  };
}

function validateCommandInput(
  hostId: string,
  input: PdsImportCommandInput,
): ValidatedCommandInput {
  assertIdentifier(hostId);
  if (
    !isPlainObject(input) ||
    !isIdentifier(input.importId) ||
    !isIdentifier(input.commandKey)
  ) {
    throw new PdsImportError("InvalidPdsImportRequest");
  }
  return {
    importId: input.importId,
    commandKey: input.commandKey,
  };
}

function trackBatchIdentity(
  item: unknown,
  seenDids: Set<string>,
  seenHandles: Set<string>,
): void {
  if (!isPlainObject(item)) {
    return;
  }
  if (typeof item.did === "string" && item.did.length > 0) {
    if (seenDids.has(item.did)) {
      throw new PdsImportError("InvalidPdsImportRequest");
    }
    seenDids.add(item.did);
  }
  if (typeof item.handle === "string") {
    const normalizedHandle = item.handle.trim().toLowerCase();
    if (normalizedHandle.length > 0) {
      if (seenHandles.has(normalizedHandle)) {
        throw new PdsImportError("InvalidPdsImportRequest");
      }
      seenHandles.add(normalizedHandle);
    }
  }
}

function validateBatchInput(hostId: string, input: PdsImportBatchInput): void {
  assertIdentifier(hostId);
  if (
    !isPlainObject(input) ||
    !isIdentifier(input.importId) ||
    typeof input.dryRun !== "boolean" ||
    !Array.isArray(input.accounts) ||
    input.accounts.length < 1 ||
    input.accounts.length > MAX_BATCH_SIZE
  ) {
    throw new PdsImportError("InvalidPdsImportRequest");
  }
  const seenDids = new Set<string>();
  const seenHandles = new Set<string>();
  for (const item of input.accounts) {
    trackBatchIdentity(item, seenDids, seenHandles);
  }
}

function isValidWebDid(did: string): boolean {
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

function isValidImportDid(did: string): boolean {
  if (!isValidDid(did)) {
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

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateOptionalPasswordScrypt(
  value: unknown,
): { valid: true; value: string | undefined } | { valid: false } {
  if (value === undefined) {
    return { valid: true, value: undefined };
  }
  if (typeof value !== "string" || !isValidAtprotoScryptHash(value)) {
    return { valid: false };
  }
  return { valid: true, value };
}

function validateSingleAppPassword(
  did: string,
  app: unknown,
  seenNames: Set<string>,
): PdsImportAppPasswordInput | null {
  if (
    !isPlainObject(app) ||
    typeof app.name !== "string" ||
    !isValidIsoDatetime(app.createdAt) ||
    typeof app.privileged !== "boolean" ||
    typeof app.passwordScrypt !== "string" ||
    !isValidAtprotoScryptHash(app.passwordScrypt) ||
    !hasExpectedAtprotoAppSalt(did, app.passwordScrypt)
  ) {
    return null;
  }
  const trimmedName = app.name.trim();
  if (
    trimmedName.length < 1 ||
    app.name.length > MAX_APP_PASSWORD_NAME_LENGTH ||
    hasControlChar(app.name) ||
    seenNames.has(trimmedName)
  ) {
    return null;
  }
  seenNames.add(trimmedName);
  return {
    name: trimmedName,
    passwordScrypt: app.passwordScrypt,
    createdAt: app.createdAt,
    privileged: app.privileged,
  };
}

function validateOptionalAppPasswords(
  did: string,
  value: unknown,
):
  | { valid: true; value: readonly PdsImportAppPasswordInput[] | undefined }
  | { valid: false } {
  if (value === undefined) {
    return { valid: true, value: undefined };
  }
  if (!Array.isArray(value) || value.length > MAX_APP_PASSWORDS) {
    return { valid: false };
  }
  const seenNames = new Set<string>();
  const normalized: PdsImportAppPasswordInput[] = [];
  for (const app of value) {
    const parsed = validateSingleAppPassword(did, app, seenNames);
    if (!parsed) {
      return { valid: false };
    }
    normalized.push(parsed);
  }
  return { valid: true, value: normalized };
}

function validateImportItem(item: unknown): ValidatedImportItem | null {
  if (
    !isPlainObject(item) ||
    typeof item.did !== "string" ||
    !isValidImportDid(item.did) ||
    typeof item.handle !== "string" ||
    typeof item.email !== "string" ||
    (item.status !== "active" && item.status !== "deactivated") ||
    !isValidIsoDatetime(item.createdAt)
  ) {
    return null;
  }
  if (
    item.emailConfirmedAt !== null &&
    !isValidIsoDatetime(item.emailConfirmedAt)
  ) {
    return null;
  }
  const normalizedHandle = item.handle.trim().toLowerCase();
  if (
    normalizedHandle.length === 0 ||
    normalizedHandle === "handle.invalid" ||
    !isValidHandle(normalizedHandle)
  ) {
    return null;
  }
  let normalizedEmail: string;
  try {
    normalizedEmail = normalizeEmail(item.email);
  } catch {
    return null;
  }
  const passwordScrypt = validateOptionalPasswordScrypt(item.passwordScrypt);
  if (!passwordScrypt.valid) {
    return null;
  }
  const appPasswords = validateOptionalAppPasswords(
    item.did,
    item.appPasswords,
  );
  if (!appPasswords.valid) {
    return null;
  }
  const payloadDigest = createHash("sha256")
    .update(
      canonicalJson({
        did: item.did,
        handle: normalizedHandle,
        email: normalizedEmail,
        emailConfirmedAt: item.emailConfirmedAt,
        status: item.status,
        createdAt: item.createdAt,
      }),
    )
    .digest("hex");
  return {
    did: item.did,
    handle: normalizedHandle,
    email: normalizedEmail,
    emailConfirmedAt: item.emailConfirmedAt,
    status: item.status,
    createdAt: item.createdAt,
    payloadDigest,
    ...(passwordScrypt.value !== undefined
      ? { passwordScrypt: passwordScrypt.value }
      : {}),
    ...(appPasswords.value !== undefined
      ? { appPasswords: appPasswords.value }
      : {}),
  };
}

function parseAttestedExistingStock(raw: string): AttestedExistingStock {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PdsImportError("PdsImportConflict");
  }
  if (
    !isPlainObject(parsed) ||
    parsed.onboardingMode !== "existing-stock" ||
    typeof parsed.exportDigest !== "string" ||
    !SHA256_HEX_RE.test(parsed.exportDigest) ||
    !isSafePositiveInt(parsed.expectedAccountCount) ||
    typeof parsed.trustUnconfirmedEmails !== "boolean"
  ) {
    throw new PdsImportError("PdsImportConflict");
  }
  return {
    exportDigest: parsed.exportDigest,
    expectedAccountCount: parsed.expectedAccountCount,
    trustUnconfirmedEmails: parsed.trustUnconfirmedEmails,
  };
}

async function assertEligibleImportHost(
  db: DatabaseExecutor,
  hostId: string,
  revision: number,
): Promise<void> {
  const [host] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, hostId),
    limit: 1,
  });
  if (
    host?.association !== "associated" ||
    host.lifecycle === "retired" ||
    host.onboarding_mode !== "existing-stock" ||
    host.import_state !== "pending" ||
    host.active_revision !== revision
  ) {
    throw new PdsImportError("PdsImportConflict");
  }
}

async function verifyAttestedStart(
  db: DatabaseExecutor,
  hostId: string,
  validated: ValidatedStartInput,
): Promise<void> {
  const events = db.tables.pds_host_enrollment_events;
  const [associate] = await db.read("pds_host_enrollment_events", {
    where: and(
      eq(events.host_id, hostId),
      eq(events.revision, validated.revision),
      eq(events.kind, "associate"),
    ),
    orderBy: [desc(events.created_at), desc(events.id)],
    limit: 1,
  });
  if (!associate) {
    throw new PdsImportError("PdsImportConflict");
  }
  const [attest] = await db.read("pds_host_enrollment_events", {
    where: and(
      eq(events.id, associate.attestation_id),
      eq(events.host_id, hostId),
      eq(events.revision, validated.revision),
      eq(events.kind, "attest"),
    ),
    limit: 1,
  });
  if (!attest) {
    throw new PdsImportError("PdsImportConflict");
  }
  const attested = parseAttestedExistingStock(attest.result);
  if (
    attested.exportDigest !== validated.exportDigest ||
    attested.expectedAccountCount !== validated.expectedAccountCount ||
    attested.trustUnconfirmedEmails !== validated.trustUnconfirmedEmails
  ) {
    throw new PdsImportError("PdsImportDigestMismatch");
  }
}

async function findLatestSession(
  db: DatabaseExecutor,
  hostId: string,
): Promise<StoredRow<"pds_host_imports"> | null> {
  const imports = db.tables.pds_host_imports;
  const [openRow] = await db.read("pds_host_imports", {
    where: and(eq(imports.host_id, hostId), eq(imports.state, "open")),
    limit: 1,
  });
  if (openRow) return openRow;
  const [completedRow] = await db.read("pds_host_imports", {
    where: and(eq(imports.host_id, hostId), eq(imports.state, "completed")),
    orderBy: [
      desc(imports.completed_at),
      desc(imports.updated_at),
      desc(imports.id),
    ],
    limit: 1,
  });
  if (completedRow) return completedRow;
  const [cancelledRow] = await db.read("pds_host_imports", {
    where: and(eq(imports.host_id, hostId), eq(imports.state, "cancelled")),
    orderBy: [
      desc(imports.updated_at),
      desc(imports.created_at),
      desc(imports.id),
    ],
    limit: 1,
  });
  return cancelledRow ?? null;
}

async function checkArrivalConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<string | null> {
  const arrivals = db.tables.arrivals;
  const rows = await db.read("arrivals", {
    where: and(
      eq(arrivals.active, 1),
      isNotNull(arrivals.did_root),
      or(
        eq(arrivals.did, entry.did),
        eq(sql`lower(${arrivals.handle})`, entry.handle),
        eq(sql`lower(${arrivals.email})`, entry.email),
      ),
    ),
  });
  if (rows.length === 0) return null;
  if (rows.some((row) => row.did === entry.did)) return "IdentityConflict";
  if (rows.some((row) => row.email.trim().toLowerCase() === entry.email)) {
    return "EmailNotAvailable";
  }
  return "HandleNotAvailable";
}

async function checkReservationConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<string | null> {
  const reservations = db.tables.migration_reservations;
  const rows = await db.read("migration_reservations", {
    where: and(
      ne(reservations.state, "complete"),
      or(
        eq(reservations.did, entry.did),
        eq(sql`lower(${reservations.handle})`, entry.handle),
        eq(sql`lower(${reservations.email})`, entry.email),
      ),
    ),
  });
  if (rows.length === 0) return null;
  if (rows.some((row) => row.did === entry.did)) return "IdentityConflict";
  if (rows.some((row) => row.email.trim().toLowerCase() === entry.email)) {
    return "EmailNotAvailable";
  }
  return "HandleNotAvailable";
}

async function checkHandleConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<string | null> {
  const t = db.tables;
  const [handleClaims, handleAccounts] = await Promise.all([
    db.read("handle_claims", {
      where: eq(sql`lower(${t.handle_claims.handle})`, entry.handle),
      limit: 1,
    }),
    db.read("accounts", {
      where: eq(sql`lower(${t.accounts.handle})`, entry.handle),
      limit: 1,
    }),
  ]);
  if (
    (handleClaims[0] && handleClaims[0].did !== entry.did) ||
    (handleAccounts[0] && handleAccounts[0].did !== entry.did)
  ) {
    return "HandleNotAvailable";
  }
  return null;
}

async function checkEmailConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<string | null> {
  const t = db.tables;
  const [backupEmails, emailClaims] = await Promise.all([
    db.read("backup_emails", {
      where: eq(sql`lower(${t.backup_emails.email})`, entry.email),
      limit: 1,
    }),
    db.read("email_claims", {
      where: eq(sql`lower(${t.email_claims.email})`, entry.email),
    }),
  ]);
  if (backupEmails.length > 0) return "EmailNotAvailable";
  if (emailClaims.some((claim) => claim.purpose !== "primary")) {
    return "EmailNotAvailable";
  }
  const foreignPrimaryDids = [
    ...new Set(
      emailClaims
        .filter(
          (claim) => claim.did !== entry.did && claim.purpose === "primary",
        )
        .map((claim) => claim.did),
    ),
  ];
  if (foreignPrimaryDids.length === 0) return null;
  const departed = await db.read("accounts", {
    where: and(
      inArray(t.accounts.did, foreignPrimaryDids),
      eq(t.accounts.status, "departed"),
    ),
    limit: 1,
  });
  return departed.length > 0 ? "EmailNotAvailable" : null;
}

async function checkItemAuthorityConflicts(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<string | null> {
  const [existingAccount] = await db.read("accounts", {
    where: eq(db.tables.accounts.did, entry.did),
    limit: 1,
  });
  if (existingAccount) return "IdentityConflict";
  return (
    (await checkArrivalConflict(db, entry)) ??
    (await checkReservationConflict(db, entry)) ??
    (await checkHandleConflict(db, entry)) ??
    (await checkEmailConflict(db, entry))
  );
}

async function evaluateSingleItem(
  db: DatabaseExecutor,
  session: StoredRow<"pds_host_imports">,
  item: unknown,
): Promise<{ outcome: PdsImportItemOutcome; write: QueuedImportWrite | null }> {
  const didLabel =
    isPlainObject(item) && typeof item.did === "string" ? item.did : "";
  const validated = validateImportItem(item);
  if (!validated) {
    return {
      outcome: {
        did: didLabel,
        outcome: "invalid",
        emailConfirmed: false,
        browserBound: false,
        errorCode: "InvalidAccount",
      },
      write: null,
    };
  }
  const emailConfirmed = validated.emailConfirmedAt !== null;
  const shouldBind = emailConfirmed || session.trust_unconfirmed_emails;
  const itemsTable = db.tables.pds_host_import_items;
  const [existingItem] = await db.read("pds_host_import_items", {
    where: and(
      eq(itemsTable.import_id, session.id),
      eq(itemsTable.did, validated.did),
    ),
    limit: 1,
  });
  if (existingItem) {
    if (
      existingItem.outcome === "imported" &&
      existingItem.payload_digest === validated.payloadDigest
    ) {
      return {
        outcome: {
          did: validated.did,
          outcome: "already-imported",
          emailConfirmed: existingItem.email_confirmed,
          browserBound: existingItem.browser_bound,
          errorCode: null,
        },
        write: null,
      };
    }
    return {
      outcome: {
        did: validated.did,
        outcome: "conflict",
        emailConfirmed,
        browserBound: shouldBind,
        errorCode: "PdsImportPayloadMismatch",
      },
      write: null,
    };
  }
  const conflictCode = await checkItemAuthorityConflicts(db, validated);
  if (conflictCode !== null) {
    return {
      outcome: {
        did: validated.did,
        outcome: "conflict",
        emailConfirmed,
        browserBound: shouldBind,
        errorCode: conflictCode,
      },
      write: null,
    };
  }
  return {
    outcome: {
      did: validated.did,
      outcome: "imported",
      emailConfirmed,
      browserBound: shouldBind,
      errorCode: null,
    },
    write: {
      ...validated,
      emailConfirmed,
      shouldBind,
    },
  };
}

async function evaluateBatchItems(
  db: DatabaseExecutor,
  session: StoredRow<"pds_host_imports">,
  accounts: readonly PdsImportAccountInput[],
): Promise<{ results: PdsImportItemOutcome[]; toWrite: QueuedImportWrite[] }> {
  const results: PdsImportItemOutcome[] = [];
  const toWrite: QueuedImportWrite[] = [];
  for (const item of accounts) {
    const evaluated = await evaluateSingleItem(db, session, item);
    results.push(evaluated.outcome);
    if (evaluated.write !== null) {
      toWrite.push(evaluated.write);
    }
  }
  return { results, toWrite };
}

async function ensureBoundUser(
  db: DatabaseExecutor,
  email: string,
  userIdByEmail: Map<string, string>,
): Promise<string> {
  const cached = userIdByEmail.get(email);
  if (cached !== undefined) {
    return cached;
  }
  const userTable = db.tables.user;
  const [existing] = await db.read("user", {
    where: eq(sql`lower(${userTable.email})`, email),
    limit: 1,
  });
  let userId: string;
  if (!existing) {
    userId = randomUUID();
    const now = new Date();
    await db.insert("user", {
      id: userId,
      name: email,
      email,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    });
  } else {
    userId = existing.id;
    if (!existing.emailVerified) {
      await db.update(
        "user",
        { emailVerified: true, updatedAt: new Date() },
        eq(userTable.id, existing.id),
      );
    }
  }
  userIdByEmail.set(email, userId);
  return userId;
}

async function writeImportedCredentials(
  db: DatabaseExecutor,
  entry: QueuedImportWrite,
): Promise<void> {
  const appEntries = (entry.appPasswords ?? []).map((app) => ({
    namespace: "legacy:apps",
    key: `atproto-app:${entry.did}:${createHash("sha256").update(app.name, "utf8").digest("hex")}`,
    value: serialize({
      id: randomBytes(32).toString("base64url"),
      did: entry.did,
      name: app.name,
      createdAt: app.createdAt,
      privileged: app.privileged,
      format: ATPROTO_APP_SCRYPT_FORMAT,
      hash: app.passwordScrypt,
    }),
  }));
  if (entry.passwordScrypt === undefined && appEntries.length === 0) {
    return;
  }
  const existingPasswords =
    entry.passwordScrypt !== undefined
      ? await db.read("key_value_state", {
          where: and(
            eq(db.tables.key_value_state.namespace, "legacy:passwords"),
            eq(db.tables.key_value_state.key, entry.did),
          ),
          limit: 1,
        })
      : [];
  const existingApps =
    appEntries.length > 0
      ? await db.read("key_value_state", {
          where: and(
            eq(db.tables.key_value_state.namespace, "legacy:apps"),
            inArray(
              db.tables.key_value_state.key,
              appEntries.map((row) => row.key),
            ),
          ),
          limit: 1,
        })
      : [];
  if (existingPasswords.length > 0 || existingApps.length > 0) {
    throw new PdsImportError("PdsImportConflict");
  }
  if (entry.passwordScrypt !== undefined) {
    await db.insert("key_value_state", {
      namespace: "legacy:passwords",
      key: entry.did,
      value: serialize({
        hash: entry.passwordScrypt,
        format: ATPROTO_SCRYPT_FORMAT,
        revision: randomBytes(32).toString("base64url"),
        updatedAt: entry.createdAt,
      }),
    });
  }
  if (appEntries.length > 0) {
    await db.insert("key_value_state", appEntries);
  }
}

async function writeImportedItem(
  db: DatabaseExecutor,
  context: ImportWriteContext,
  entry: QueuedImportWrite,
  sequence: number,
): Promise<void> {
  const row: AccountRow = {
    did: entry.did,
    email: entry.email,
    emailVerified: entry.emailConfirmed,
    handle: entry.handle,
    pdsId: context.hostId,
    pdsUrl: context.hostRevision.public_url,
    pdsRevision: context.hostRevision.revision,
    status: entry.status,
    createdAt: entry.createdAt,
    importedFromHost: true,
  };
  assertAccountShape(row);
  await db.insert("accounts", {
    did: row.did,
    email: row.email,
    handle: row.handle,
    pds_id: row.pdsId,
    status: row.status,
    data: JSON.stringify(row),
    sequence,
    hosting_generation: 1,
  });
  await db.insert("email_claims", {
    email: entry.email,
    did: entry.did,
    purpose: "primary",
  });
  await db.insert("handle_claims", {
    handle: entry.handle,
    did: entry.did,
  });
  if (entry.shouldBind) {
    const userId = await ensureBoundUser(
      db,
      entry.email,
      context.userIdByEmail,
    );
    await db.insert("account_bindings", {
      did: entry.did,
      user_id: userId,
    });
  }
  await db.insert("pds_host_import_items", {
    import_id: context.sessionId,
    did: entry.did,
    handle: entry.handle,
    email: entry.email,
    email_confirmed: entry.emailConfirmed,
    browser_bound: entry.shouldBind,
    account_status: entry.status,
    outcome: "imported",
    error_code: null,
    payload_digest: entry.payloadDigest,
    created_at: context.now,
  });
  await writeImportedCredentials(db, entry);
}

async function commitBatchWrites(
  db: DatabaseExecutor,
  hostId: string,
  session: StoredRow<"pds_host_imports">,
  hostRevision: StoredRow<"pds_host_revisions">,
  results: PdsImportItemOutcome[],
  toWrite: readonly QueuedImportWrite[],
): Promise<PdsImportBatchResult> {
  const failures = results.filter(
    (result) => result.outcome === "conflict" || result.outcome === "invalid",
  );
  if (failures.length > 0) {
    throw new PdsImportError(
      "PdsImportBatchConflict",
      failures.map((failure) => ({
        did: failure.did,
        code: failure.errorCode ?? "InvalidAccount",
      })),
    );
  }
  if (session.imported_count + toWrite.length > session.expected_count) {
    throw new PdsImportError("PdsImportCountExceeded");
  }
  if (toWrite.length === 0) {
    return { dryRun: false, importedCount: 0, results };
  }
  const [previous] = await db.read("accounts", {
    orderBy: [desc(db.tables.accounts.sequence)],
    limit: 1,
  });
  let nextSequence = (previous?.sequence ?? 0) + 1;
  const now = await db.databaseTime();
  const context: ImportWriteContext = {
    hostId,
    sessionId: session.id,
    hostRevision,
    now,
    userIdByEmail: new Map<string, string>(),
  };
  for (const entry of toWrite) {
    await writeImportedItem(db, context, entry, nextSequence++);
  }
  const imports = db.tables.pds_host_imports;
  const updated = await db.update(
    "pds_host_imports",
    {
      imported_count: session.imported_count + toWrite.length,
      updated_at: now,
    },
    and(eq(imports.id, session.id), eq(imports.state, "open"))!,
  );
  if (updated !== 1) {
    throw new PdsImportError("PdsImportConflict");
  }
  return {
    dryRun: false,
    importedCount: toWrite.length,
    results,
  };
}

export function createPdsImportStore(db: DatabaseExecutor): PdsImportStore {
  const t = db.tables;

  return {
    async start(
      hostId: string,
      input: PdsImportStartInput,
    ): Promise<PdsImportSession> {
      const validated = validateStartInput(hostId, input);
      return db.transact(async () => {
        const [prior] = await db.read("pds_host_imports", {
          where: and(
            eq(t.pds_host_imports.host_id, hostId),
            eq(t.pds_host_imports.command_key, validated.commandKey),
          ),
          limit: 1,
        });
        if (prior) {
          const parsedPrior = parseStoredImportRequest(prior.request);
          if (
            parsedPrior.revision !== validated.revision ||
            parsedPrior.exportDigest !== validated.exportDigest ||
            parsedPrior.expectedAccountCount !==
              validated.expectedAccountCount ||
            parsedPrior.trustUnconfirmedEmails !==
              validated.trustUnconfirmedEmails
          ) {
            throw new PdsImportError("PdsImportConflict");
          }
          return toSession(prior);
        }
        await assertEligibleImportHost(db, hostId, validated.revision);
        await verifyAttestedStart(db, hostId, validated);
        const [openSession] = await db.read("pds_host_imports", {
          where: and(
            eq(t.pds_host_imports.host_id, hostId),
            eq(t.pds_host_imports.state, "open"),
          ),
          limit: 1,
        });
        if (openSession) {
          throw new PdsImportError("PdsImportConflict");
        }
        const now = await db.databaseTime();
        const newRow: StoredRow<"pds_host_imports"> = {
          id: randomUUID(),
          host_id: hostId,
          revision: validated.revision,
          export_digest: validated.exportDigest,
          expected_count: validated.expectedAccountCount,
          imported_count: 0,
          trust_unconfirmed_emails: validated.trustUnconfirmedEmails,
          state: "open",
          command_key: validated.commandKey,
          request: serializeStoredImportRequest({
            revision: validated.revision,
            exportDigest: validated.exportDigest,
            expectedAccountCount: validated.expectedAccountCount,
            trustUnconfirmedEmails: validated.trustUnconfirmedEmails,
          }),
          created_at: now,
          updated_at: now,
          completed_at: null,
        };
        await db.insert("pds_host_imports", newRow);
        return toSession(newRow);
      });
    },

    async status(hostId: string): Promise<PdsImportStatus> {
      assertIdentifier(hostId);
      return db.snapshot(async () => {
        const session = await findLatestSession(db, hostId);
        if (!session) {
          return { session: null, counts: emptyCounts() };
        }
        const items = await db.read("pds_host_import_items", {
          where: eq(t.pds_host_import_items.import_id, session.id),
        });
        return {
          session: toSession(session),
          counts: aggregateImportCounts(items),
        };
      });
    },

    async importBatch(
      hostId: string,
      input: PdsImportBatchInput,
    ): Promise<PdsImportBatchResult> {
      validateBatchInput(hostId, input);
      const execute = async (): Promise<PdsImportBatchResult> => {
        const [session] = await db.read("pds_host_imports", {
          where: and(
            eq(t.pds_host_imports.id, input.importId),
            eq(t.pds_host_imports.host_id, hostId),
          ),
          limit: 1,
        });
        if (session?.state !== "open") {
          throw new PdsImportError("PdsImportConflict");
        }
        await assertEligibleImportHost(db, hostId, session.revision);
        const [hostRevision] = await db.read("pds_host_revisions", {
          where: and(
            eq(t.pds_host_revisions.host_id, hostId),
            eq(t.pds_host_revisions.revision, session.revision),
          ),
          limit: 1,
        });
        if (!hostRevision) {
          throw new PdsImportError("PdsImportConflict");
        }
        const { results, toWrite } = await evaluateBatchItems(
          db,
          session,
          input.accounts,
        );
        if (input.dryRun) {
          return { dryRun: true, importedCount: 0, results };
        }
        return commitBatchWrites(
          db,
          hostId,
          session,
          hostRevision,
          results,
          toWrite,
        );
      };
      return input.dryRun ? db.snapshot(execute) : db.transact(execute);
    },

    async complete(
      hostId: string,
      input: PdsImportCommandInput,
    ): Promise<PdsImportSession> {
      const validated = validateCommandInput(hostId, input);
      return db.transact(async () => {
        const [session] = await db.read("pds_host_imports", {
          where: and(
            eq(t.pds_host_imports.id, validated.importId),
            eq(t.pds_host_imports.host_id, hostId),
          ),
          limit: 1,
        });
        if (!session) {
          throw new PdsImportError("PdsImportConflict");
        }
        const parsedRequest = parseStoredImportRequest(session.request);
        if (session.state === "completed") {
          if (parsedRequest.completeCommandKey === validated.commandKey) {
            return toSession(session);
          }
          throw new PdsImportError("PdsImportConflict");
        }
        if (session.state !== "open") {
          throw new PdsImportError("PdsImportConflict");
        }
        await assertEligibleImportHost(db, hostId, session.revision);
        const importedCounts = await db.countBy(
          "pds_host_import_items",
          t.pds_host_import_items.outcome,
          and(
            eq(t.pds_host_import_items.import_id, session.id),
            eq(t.pds_host_import_items.outcome, "imported"),
          ),
        );
        const actualImportedCount = importedCounts.get("imported") ?? 0;
        if (
          session.imported_count !== session.expected_count ||
          actualImportedCount !== session.expected_count
        ) {
          throw new PdsImportError("PdsImportIncomplete");
        }
        const now = await db.databaseTime();
        const request = serializeStoredImportRequest({
          revision: parsedRequest.revision,
          exportDigest: parsedRequest.exportDigest,
          expectedAccountCount: parsedRequest.expectedAccountCount,
          trustUnconfirmedEmails: parsedRequest.trustUnconfirmedEmails,
          completeCommandKey: validated.commandKey,
        });
        const updatedImport = await db.update(
          "pds_host_imports",
          { state: "completed", completed_at: now, updated_at: now, request },
          and(
            eq(t.pds_host_imports.id, session.id),
            eq(t.pds_host_imports.state, "open"),
          )!,
        );
        const updatedHost = await db.update(
          "pds_hosts",
          { import_state: "complete" },
          and(
            eq(t.pds_hosts.id, hostId),
            eq(t.pds_hosts.import_state, "pending"),
          )!,
        );
        if (updatedImport !== 1 || updatedHost !== 1) {
          throw new PdsImportError("PdsImportConflict");
        }
        return toSession({
          ...session,
          state: "completed",
          completed_at: now,
          updated_at: now,
          request,
        });
      });
    },

    async cancel(
      hostId: string,
      input: PdsImportCommandInput,
    ): Promise<PdsImportSession> {
      const validated = validateCommandInput(hostId, input);
      return db.transact(async () => {
        const [session] = await db.read("pds_host_imports", {
          where: and(
            eq(t.pds_host_imports.id, validated.importId),
            eq(t.pds_host_imports.host_id, hostId),
          ),
          limit: 1,
        });
        if (!session) {
          throw new PdsImportError("PdsImportConflict");
        }
        const parsedRequest = parseStoredImportRequest(session.request);
        if (session.state === "cancelled") {
          if (parsedRequest.cancelCommandKey === validated.commandKey) {
            return toSession(session);
          }
          throw new PdsImportError("PdsImportConflict");
        }
        if (session.state !== "open") {
          throw new PdsImportError("PdsImportConflict");
        }
        const existingItems = await db.read("pds_host_import_items", {
          where: eq(t.pds_host_import_items.import_id, session.id),
          limit: 1,
        });
        if (session.imported_count > 0 || existingItems.length > 0) {
          throw new PdsImportError("PdsImportCancelRefused");
        }
        const now = await db.databaseTime();
        const request = serializeStoredImportRequest({
          revision: parsedRequest.revision,
          exportDigest: parsedRequest.exportDigest,
          expectedAccountCount: parsedRequest.expectedAccountCount,
          trustUnconfirmedEmails: parsedRequest.trustUnconfirmedEmails,
          cancelCommandKey: validated.commandKey,
        });
        const updatedImport = await db.update(
          "pds_host_imports",
          { state: "cancelled", updated_at: now, request },
          and(
            eq(t.pds_host_imports.id, session.id),
            eq(t.pds_host_imports.state, "open"),
          )!,
        );
        if (updatedImport !== 1) {
          throw new PdsImportError("PdsImportConflict");
        }
        return toSession({
          ...session,
          state: "cancelled",
          updated_at: now,
          request,
        });
      });
    },
  };
}

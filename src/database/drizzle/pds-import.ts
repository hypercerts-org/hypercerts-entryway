import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isValidDid, isValidHandle } from "@atproto/syntax";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  MAX_APP_PASSWORDS,
  normalizeImportedAppPassword,
} from "../../accounts/app-password-rules.js";
import { DomainError } from "../../accounts/errors.js";
import {
  isValidIsoDatetime,
  isValidManagedDid,
} from "../../accounts/identity-validation.js";
import { assertAccountShape, normalizeEmail } from "../../accounts/rules.js";
import type { AccountRow } from "../../accounts/types.js";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  isValidAtprotoScryptHash,
} from "../../authentication/password-crypto.mjs";
import { canonicalJson } from "../../plc/canonical.js";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import { serialize } from "../serialization.js";
import { importedLegacyAppKey } from "./legacy-authority.js";
import { openKeyRotation } from "./pds-key-rotation.js";
import {
  assertNoActiveArrival,
  hasForeignDepartedPrimary,
} from "./account-storage.js";
import {
  PdsImportError,
  type PdsImportAccountInput,
  type PdsImportAccountWriter,
  type PdsImportAccountStatus,
  type PdsImportAppPasswordInput,
  type PdsImportBatchInput,
  type PdsImportBatchResult,
  type PdsImportCommandInput,
  type PdsImportCounts,
  type PdsImportItemErrorCode,
  type PdsImportItemOutcome,
  type PdsImportSession,
  type PdsImportSessionState,
  type PdsImportStartInput,
  type PdsImportStatus,
  type PdsImportStore,
} from "../pds-import.port.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_IDENTIFIER_LENGTH = 128;
const MAX_BATCH_SIZE = 100;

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
  takenDown?: true;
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
    const parsed = isPlainObject(app)
      ? normalizeImportedAppPassword(did, app, seenNames, isValidIsoDatetime)
      : null;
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
    !isValidManagedDid(item.did) ||
    typeof item.handle !== "string" ||
    typeof item.email !== "string" ||
    (item.status !== "active" && item.status !== "deactivated") ||
    (item.takenDown !== undefined && item.takenDown !== true) ||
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
        // Only when set, so a replay of an import started on an older release
        // still matches.
        ...(item.takenDown === true ? { takenDown: true } : {}),
        // Credential presence and count, never credential bytes: a replay that
        // adds or drops credentials must not look like the original import.
        hasPassword: passwordScrypt.value !== undefined,
        appPasswordCount: appPasswords.value?.length ?? 0,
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
    ...(item.takenDown === true ? { takenDown: true as const } : {}),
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

/**
 * Account-storage placement check for import writes: an imported account may
 * only name the associated existing-stock host whose import is pending, at
 * its active revision.
 */
export function importHostAdmitsAccount(
  db: DatabaseExecutor,
): (row: { pdsId: string; pdsRevision: number }) => Promise<boolean> {
  return async (row) => {
    try {
      await assertEligibleImportHost(db, row.pdsId, row.pdsRevision);
      return true;
    } catch (error) {
      if (error instanceof PdsImportError) return false;
      throw error;
    }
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

function asItemConflictCode(
  code: string,
): Extract<
  PdsImportItemErrorCode,
  "IdentityConflict" | "EmailNotAvailable" | "HandleNotAvailable"
> | null {
  return code === "IdentityConflict" ||
    code === "EmailNotAvailable" ||
    code === "HandleNotAvailable"
    ? code
    : null;
}

async function checkArrivalConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<PdsImportItemErrorCode | null> {
  try {
    await assertNoActiveArrival(db, entry.email, entry.did, entry.handle);
    return null;
  } catch (error) {
    const code =
      error instanceof DomainError ? asItemConflictCode(error.code) : null;
    if (code === null) throw error;
    return code;
  }
}

async function checkReservationConflict(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<PdsImportItemErrorCode | null> {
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
): Promise<PdsImportItemErrorCode | null> {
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
): Promise<PdsImportItemErrorCode | null> {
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
  return (await hasForeignDepartedPrimary(db, emailClaims, entry.did))
    ? "EmailNotAvailable"
    : null;
}

async function checkItemAuthorityConflicts(
  db: DatabaseExecutor,
  entry: ValidatedImportItem,
): Promise<PdsImportItemErrorCode | null> {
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

function itemOutcome(
  index: number,
  did: string | null,
  outcome: PdsImportItemOutcome["outcome"],
  emailConfirmed: boolean,
  browserBound: boolean,
  errorCode: PdsImportItemErrorCode | null,
): PdsImportItemOutcome {
  return { index, did, outcome, emailConfirmed, browserBound, errorCode };
}

async function evaluateSingleItem(
  db: DatabaseExecutor,
  session: StoredRow<"pds_host_imports">,
  item: unknown,
  index: number,
): Promise<{ outcome: PdsImportItemOutcome; write: QueuedImportWrite | null }> {
  const validated = validateImportItem(item);
  if (!validated) {
    // Echo a submitted DID only when it is syntactically a DID.
    const rawDid = isPlainObject(item) ? item.did : undefined;
    const did =
      typeof rawDid === "string" && isValidDid(rawDid) ? rawDid : null;
    return {
      outcome: itemOutcome(
        index,
        did,
        "invalid",
        false,
        false,
        "InvalidAccount",
      ),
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
        outcome: itemOutcome(
          index,
          validated.did,
          "already-imported",
          existingItem.email_confirmed,
          existingItem.browser_bound,
          null,
        ),
        write: null,
      };
    }
    return {
      outcome: itemOutcome(
        index,
        validated.did,
        "conflict",
        emailConfirmed,
        shouldBind,
        "PdsImportPayloadMismatch",
      ),
      write: null,
    };
  }
  const conflictCode = await checkItemAuthorityConflicts(db, validated);
  if (conflictCode !== null) {
    return {
      outcome: itemOutcome(
        index,
        validated.did,
        "conflict",
        emailConfirmed,
        shouldBind,
        conflictCode,
      ),
      write: null,
    };
  }
  return {
    outcome: itemOutcome(
      index,
      validated.did,
      "imported",
      emailConfirmed,
      shouldBind,
      null,
    ),
    write: { ...validated, emailConfirmed, shouldBind },
  };
}

async function evaluateBatchItems(
  db: DatabaseExecutor,
  session: StoredRow<"pds_host_imports">,
  accounts: readonly PdsImportAccountInput[],
): Promise<{ results: PdsImportItemOutcome[]; toWrite: QueuedImportWrite[] }> {
  const results: PdsImportItemOutcome[] = [];
  const toWrite: QueuedImportWrite[] = [];
  for (const [index, item] of accounts.entries()) {
    const evaluated = await evaluateSingleItem(db, session, item, index);
    results.push(evaluated.outcome);
    if (evaluated.write !== null) {
      toWrite.push(evaluated.write);
    }
  }
  return { results, toWrite };
}

function assertWithinExpectedCount(
  session: StoredRow<"pds_host_imports">,
  pendingWrites: number,
): void {
  if (session.imported_count + pendingWrites > session.expected_count) {
    throw new PdsImportError("PdsImportCountExceeded");
  }
}

async function writeImportedCredentials(
  db: DatabaseExecutor,
  entry: QueuedImportWrite,
): Promise<void> {
  const appEntries = (entry.appPasswords ?? []).map((app) => ({
    namespace: "legacy:apps",
    key: importedLegacyAppKey(entry.did, app.name),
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
  accounts: PdsImportAccountWriter,
  context: ImportWriteContext,
  entry: QueuedImportWrite,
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
  // Account, claim, user and binding authority stay owned by account storage.
  await accounts.insertAccount(row);
  // The PDS already has it, so there is nothing to tell it.
  if (entry.takenDown)
    await accounts.setTakedown(entry.did, `imported:${context.hostId}`, false);
  if (entry.shouldBind) {
    const userId = await accounts.ensureVerifiedEmailUser(entry.email);
    await accounts.bindVerifiedIdentity({
      did: entry.did,
      email: entry.email,
      userId,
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
  accounts: PdsImportAccountWriter,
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
        index: failure.index,
        did: failure.did,
        code: failure.errorCode ?? "InvalidAccount",
      })),
    );
  }
  assertWithinExpectedCount(session, toWrite.length);
  if (toWrite.length === 0) {
    return { dryRun: false, importedCount: 0, results };
  }
  const now = await db.databaseTime();
  const context: ImportWriteContext = {
    hostId,
    sessionId: session.id,
    hostRevision,
    now,
  };
  for (const entry of toWrite) {
    await writeImportedItem(db, accounts, context, entry);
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

export function createPdsImportStore(
  db: DatabaseExecutor,
  accounts: PdsImportAccountWriter,
): PdsImportStore {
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
          assertWithinExpectedCount(session, toWrite.length);
          return { dryRun: true, importedCount: 0, results };
        }
        return commitBatchWrites(
          db,
          accounts,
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
        // The accounts are imported without Entryway's keys until a rotation
        // key is stored, and nothing would remind the operator afterwards.
        const [rotation] = await db.read("pds_host_key_rotations", {
          where: eq(t.pds_host_key_rotations.host_id, hostId),
          limit: 1,
        });
        if (!rotation || rotation.key_id === null)
          throw new PdsImportError("PdsRotationKeyRequired");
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
        // The same transaction records the trigger, so a crash right after the
        // import cannot lose it.
        await openKeyRotation(db, hostId, now);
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

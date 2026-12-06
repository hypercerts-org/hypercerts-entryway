// Pure helpers for the TECH-690 B0 departure-facts diagnostic: an outcome
// classifier, the probe matrix as data, a fixed-token receipt writer and a
// stage wrapper that never echoes bodies or errors. Nothing here performs I/O
// except `writeReceipt`, and nothing under src/ may import this file.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const OUTCOMES = Object.freeze([
  "accepted",
  "refused-auth",
  "stale-token",
  "unavailable",
  "repo-not-found",
  "repo-deactivated",
]);

// Credential classes (plan 013 §1), plus the two a probe needs without one of
// them: `P` (the account password, for createSession), `none` (an
// unauthenticated read) and `self` (a freshly issued own credential used for
// the before/after reads). `O` is exactly MOOver's MIGRATION_SCOPE; `O+` is a
// wider grant (repo:* and blob:*/*) and is always labelled separately.
export const CREDENTIALS = Object.freeze([
  "L-old",
  "L-fresh",
  "R",
  "O",
  "O+",
  "A",
  "S",
  "P",
  "none",
  "self",
]);

export const TIME_POINTS = Object.freeze(["t0", "t+2m", "t+6m"]);
// Access tokens last 5 minutes, so only this time point is after expiry.
const AFTER_EXPIRY = "t+6m";

// Error codes that may appear in a receipt. Anything else is recorded as
// `Unlisted`, so a body field can never carry a secret into a receipt.
export const KNOWN_CODES = Object.freeze([
  "AccountDeactivated",
  "AccountNotFound",
  "AccountTakedown",
  "AuthMissing",
  "AuthRequired",
  "AuthenticationRequired",
  "BlobTooLarge",
  "ExpiredToken",
  "Forbidden",
  "InternalServerError",
  "InvalidRequest",
  "InvalidSwap",
  "InvalidToken",
  "MethodNotImplemented",
  "RepoDeactivated",
  "RepoNotFound",
  "RepoTakendown",
  "UpstreamFailure",
  "invalid_token",
  "Unlisted",
]);

// Codes a refused credential can carry: the PDS's `InvalidToken` (also its
// 400 "Bad token scope") and the OAuth provider's `invalid_token`.
const AUTH_FAMILY_CODES = Object.freeze(["InvalidToken", "invalid_token"]);

export class UnclassifiedResponseError extends Error {
  constructor() {
    // A fixed message: the response itself is never echoed.
    super("response could not be assigned an outcome class");
    this.name = "UnclassifiedResponseError";
  }
}

function errorCodeOf(body) {
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== "object") return null;
  const code = value.error;
  if (typeof code !== "string" || code === "") return null;
  return KNOWN_CODES.includes(code) ? code : "Unlisted";
}

/**
 * Assigns one of the six outcome classes to an observed response.
 *
 * `response` is `{ status, body, networkError? }`. A network failure, timeout
 * or any 5xx is `unavailable` whatever its body says, so a spurious 500 is never
 * read as a refusal. 2xx is `accepted` whatever its body. A 4xx needs a
 * well-formed error body: `RepoNotFound` is `repo-not-found`, `RepoDeactivated`
 * is `repo-deactivated`, `ExpiredToken` is `stale-token`, and an auth-family
 * code (`InvalidToken`, OAuth `invalid_token`) is `refused-auth` before expiry
 * and `stale-token` when `afterExpiry`, on 400 as well as 401/403 (a 400 scope
 * refusal is thus still a refusal; the row keeps the raw status). Any other
 * code on 401/403 is `refused-auth` (`AccountDeactivated` is therefore
 * `refused-auth`, as plan 013 F1 expects). Anything else throws
 * `UnclassifiedResponseError`.
 */
export function classifyOutcome(response, { afterExpiry = false } = {}) {
  if (response === null || typeof response !== "object")
    throw new UnclassifiedResponseError();
  if (response.networkError)
    return { outcome: "unavailable", status: null, code: null };
  const { status } = response;
  if (!Number.isInteger(status) || status < 200 || status > 599)
    throw new UnclassifiedResponseError();
  if (status >= 500) return { outcome: "unavailable", status, code: null };
  if (status < 300) return { outcome: "accepted", status, code: null };
  const code = errorCodeOf(response.body);
  if (code === null || status < 400) throw new UnclassifiedResponseError();
  if (code === "RepoNotFound")
    return { outcome: "repo-not-found", status, code };
  if (code === "RepoDeactivated")
    return { outcome: "repo-deactivated", status, code };
  if (code === "ExpiredToken") return { outcome: "stale-token", status, code };
  if (AUTH_FAMILY_CODES.includes(code))
    return {
      outcome: afterExpiry ? "stale-token" : "refused-auth",
      status,
      code,
    };
  if (status === 401 || status === 403)
    return { outcome: "refused-auth", status, code };
  throw new UnclassifiedResponseError();
}

export function isAfterExpiry(timePoint) {
  return timePoint === AFTER_EXPIRY;
}

// --- Credential lifetime ------------------------------------------------------
//
// Token lifetimes are absolute, matrix time points are relative to a state
// change (decision GLM condition 3), so every receipt row records the
// credential's remaining-lifetime class at send time. The class is a fixed
// token derived from `exp`; the credential itself is never printed or stored.
export const LIFETIME_CLASSES = Object.freeze([
  "over-2m",
  "within-2m",
  "expired",
  "no-expiry",
  "unknown",
]);
const WITHIN_MS = 2 * 60 * 1000;

/** `exp` is seconds since the epoch; anything not finite is `unknown`. */
export function lifetimeClassFromExp(exp, nowMs) {
  if (!Number.isFinite(exp) || !Number.isFinite(nowMs)) return "unknown";
  const remainingMs = exp * 1000 - nowMs;
  if (remainingMs <= 0) return "expired";
  return remainingMs <= WITHIN_MS ? "within-2m" : "over-2m";
}

/**
 * Reads only the `exp` claim of a JWT (no verification) and returns its
 * lifetime class. A credential that is not a decodable JWT with an `exp` is
 * `unknown`; neither the token nor any claim but `exp` leaves this function.
 */
export function lifetimeClassOf(token, nowMs) {
  try {
    const payload = JSON.parse(
      Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"),
    );
    return lifetimeClassFromExp(payload.exp, nowMs);
  } catch {
    return "unknown";
  }
}

// --- The probe matrix -------------------------------------------------------
//
// Accounts (decision D-3 condition 1, D-1 and the F3 correction):
//   A    the main actor. Its retained store stays intact: no cell that writes
//        to a store (`storeWrite`) may name it. F1 writes are expected to be
//        refused (`expectedRefusal`); F3, which is expected to be accepted,
//        runs on W, not on A.
//   B    the expendable DID for F2 and F6's blob/import probes. After the first
//        of them it is used for nothing else but `AROUND_PROBE_READS`.
//   W    its own expendable DID for F3 (accepted createRecord after the cutover).
//   C    the control account that has not departed, for F6's activation-then-write
//        step (after F4 (i); decision GLM condition 2). B is never reactivated.
//   F4i, F4ii, F4iii  one DID each for F4's deactivation variants.
//
// Array order is run order for account B: its only non-write cells are status
// changes that precede its first store-writing probe (F2's inactive-store
// precondition); afterwards B is used for nothing else.
export const ACCOUNTS = Object.freeze([
  "A",
  "B",
  "W",
  "C",
  "F4i",
  "F4ii",
  "F4iii",
]);
export const STORE_WRITE_ACCOUNTS = Object.freeze(["B", "W", "C"]);

// D-3 condition 7: read around each store-writing probe with B's own credential.
export const AROUND_PROBE_READS = Object.freeze([
  "com.atproto.sync.getLatestCommit",
  "com.atproto.repo.listMissingBlobs",
  "com.atproto.server.checkAccountStatus",
]);

const afterExpiryOutcome = (timePoint, early, late = "stale-token") =>
  timePoint === AFTER_EXPIRY ? late : early;

function cell(
  fact,
  probe,
  origin,
  account,
  credential,
  timePoint,
  flags,
  expected,
) {
  return Object.freeze({
    fact,
    probe,
    origin,
    account,
    credential,
    timePoint,
    storeWrite: flags.storeWrite ?? false,
    statusChange: flags.statusChange ?? false,
    expectedRefusal: flags.expectedRefusal ?? false,
    expected,
  });
}

function build() {
  const cells = [];
  const add = (...args) => cells.push(cell(...args));
  const NSID = (name) => `com.atproto.${name}`;

  // F1: record writes on the deactivated retained source (account A).
  for (const credential of ["L-old", "L-fresh", "O+", "A"])
    for (const tp of TIME_POINTS)
      add(
        "F1",
        NSID("repo.createRecord"),
        "retained-pds",
        "A",
        credential,
        tp,
        { expectedRefusal: true },
        afterExpiryOutcome(tp, "refused-auth"),
      );
  add(
    "F1",
    NSID("sync.getLatestCommit"),
    "retained-pds",
    "A",
    "self",
    "t0",
    {},
    "accepted",
  );

  // F2 precondition: B's deactivation through the entryway (§3.2 step 5, F4 (iv)
  // on B). A status change, so it sits before B's first store-writing probe.
  add(
    "F4-iv",
    NSID("server.deactivateAccount"),
    "entryway",
    "B",
    "L-fresh",
    "t0",
    { statusChange: true },
    "accepted",
  );

  // F2: blob upload and own-CAR import into an inactive retained store (B).
  // The own-CAR import is a state-changing write: the stored rev changes.
  const f2 = (probe, credentials) => {
    for (const credential of credentials)
      for (const tp of TIME_POINTS)
        add(
          "F2",
          probe,
          "retained-pds",
          "B",
          credential,
          tp,
          { storeWrite: true },
          credential === "S" ? "accepted" : afterExpiryOutcome(tp, "accepted"),
        );
  };
  f2(NSID("repo.uploadBlob"), ["L-old", "L-fresh", "O+", "A", "S"]);
  f2(NSID("repo.importRepo"), ["L-old", "L-fresh", "O+", "S"]);

  // F3: old-session writes after the cutover, before deactivation (own DID W).
  for (const credential of ["L-old", "O+"])
    add(
      "F3",
      NSID("repo.createRecord"),
      "retained-pds",
      "W",
      credential,
      "t0",
      { storeWrite: true },
      "accepted",
    );

  // F4: deactivation, one DID per variant; (iv) is the supported path on A.
  add(
    "F4-i",
    NSID("server.deactivateAccount"),
    "managed-pds",
    "F4i",
    "O",
    "t0",
    { statusChange: true },
    "accepted",
  );
  add(
    "F4-ii",
    NSID("server.deactivateAccount"),
    "managed-pds",
    "F4ii",
    "O",
    "t0",
    { statusChange: true, expectedRefusal: true },
    "refused-auth",
  );
  add(
    "F4-iii",
    NSID("server.deactivateAccount"),
    "managed-pds",
    "F4iii",
    "L-fresh",
    "t0",
    { statusChange: true, expectedRefusal: true },
    "refused-auth",
  );
  add(
    "F4-iv",
    NSID("server.deactivateAccount"),
    "entryway",
    "A",
    "L-fresh",
    "t0",
    { statusChange: true },
    "accepted",
  );

  // F5: reads and session operations after departure, on A.
  for (const tp of ["t0", "t+6m"]) {
    add(
      "F5",
      NSID("server.createSession"),
      "retained-pds",
      "A",
      "P",
      tp,
      {},
      "accepted",
    );
    add(
      "F5",
      NSID("server.createSession"),
      "entryway",
      "A",
      "P",
      tp,
      {},
      "accepted",
    );
    add(
      "F5",
      NSID("server.createSession"),
      "retained-pds",
      "A",
      "A",
      tp,
      {},
      "accepted",
    );
    add(
      "F5",
      NSID("server.refreshSession"),
      "retained-pds",
      "A",
      "R",
      tp,
      {},
      "accepted",
    );
    for (const credential of ["L-old", "L-fresh"])
      add(
        "F5",
        NSID("server.getSession"),
        "retained-pds",
        "A",
        credential,
        tp,
        {},
        afterExpiryOutcome(tp, "accepted"),
      );
    add("F5", "oauth.token.refresh", "entryway", "A", "O", tp, {}, null);
    add(
      "F5",
      NSID("server.checkAccountStatus"),
      "retained-pds",
      "A",
      "self",
      tp,
      {},
      "accepted",
    );
    add(
      "F5",
      NSID("repo.describeRepo"),
      "retained-pds",
      "A",
      "none",
      tp,
      {},
      "repo-deactivated",
    );
    add(
      "F5",
      NSID("sync.getLatestCommit"),
      "retained-pds",
      "A",
      "none",
      tp,
      {},
      "repo-deactivated",
    );
  }

  // F6: credential scoping. (L) against import and blob is F2's L-fresh cells.
  add(
    "F6",
    NSID("repo.importRepo"),
    "retained-pds",
    "B",
    "A",
    "t0",
    { storeWrite: true },
    "refused-auth",
  );
  add(
    "F6",
    NSID("repo.uploadBlob"),
    "retained-pds",
    "B",
    "A",
    "t0",
    { storeWrite: true },
    "accepted",
  );
  add(
    "F6",
    NSID("repo.importRepo"),
    "retained-pds",
    "B",
    "O",
    "t0",
    { storeWrite: true },
    "refused-auth",
  );
  add(
    "F6",
    NSID("repo.createRecord"),
    "managed-pds",
    "C",
    "L-fresh",
    "t0",
    { storeWrite: true },
    "accepted",
  );

  // F7: activateAccount refuses OAuth at three origins.
  for (const origin of ["managed-pds", "entryway", "destination-pds"])
    add(
      "F7",
      NSID("server.activateAccount"),
      origin,
      "A",
      "O",
      "t0",
      { expectedRefusal: true },
      "refused-auth",
    );

  // F8 and F9: identity material, read on A.
  add(
    "F8",
    NSID("identity.getRecommendedDidCredentials"),
    "retained-pds",
    "A",
    "L-fresh",
    "t0",
    {},
    "accepted",
  );
  add(
    "F9",
    NSID("identity.getRecommendedDidCredentials"),
    "destination-pds",
    "A",
    "L-fresh",
    "t0",
    {},
    "accepted",
  );
  add(
    "F9",
    NSID("space.listSpaces"),
    "managed-pds",
    "A",
    "L-fresh",
    "t0",
    {},
    "accepted",
  );
  return Object.freeze(cells);
}

export const PROBE_MATRIX = build();
export const MATRIX_FACTS = Object.freeze([
  ...new Set(PROBE_MATRIX.map((c) => c.fact)),
]);

export function cellKey(c) {
  return [c.fact, c.probe, c.origin, c.account, c.credential, c.timePoint].join(
    "|",
  );
}

/** Returns the list of matrix rule violations (an empty list when sound). */
export function matrixViolations(matrix = PROBE_MATRIX) {
  const problems = [];
  const seen = new Set();
  let bFirstProbeSeen = false;
  for (const c of matrix) {
    const key = cellKey(c);
    if (seen.has(key)) problems.push(`duplicate cell ${key}`);
    seen.add(key);
    if (!CREDENTIALS.includes(c.credential))
      problems.push(`unknown credential in ${key}`);
    if (!TIME_POINTS.includes(c.timePoint))
      problems.push(`unknown time point in ${key}`);
    if (!ACCOUNTS.includes(c.account))
      problems.push(`unknown account in ${key}`);
    if (c.expected !== null && !OUTCOMES.includes(c.expected))
      problems.push(`unknown expected outcome in ${key}`);
    if (c.storeWrite && !STORE_WRITE_ACCOUNTS.includes(c.account))
      problems.push(`store write on a non-expendable account in ${key}`);
    if (c.fact === "F3" && c.account === "A")
      problems.push(`F3 on the main actor in ${key}`);
    if (/\.space\./.test(c.probe) && !/\.space\.listSpaces$/.test(c.probe))
      problems.push(`Space call other than a read in ${key}`);
    if (c.account === "B") {
      if (c.storeWrite) bFirstProbeSeen = true;
      else if (!c.statusChange || bFirstProbeSeen)
        problems.push(`B used for a non-write probe in ${key}`);
      if (/\.activateAccount$/.test(c.probe))
        problems.push(`B reactivated in ${key}`);
    }
  }
  return problems;
}

// --- Receipt ----------------------------------------------------------------

export const RECEIPT_STATEMENTS = Object.freeze([
  "This is a repository-owned driver following MOOver's call order. It is not a MOOver run and is not evidence of compatibility with any migration tool.",
  "No TECH-690 acceptance item is met by this run.",
]);

export class ReceiptRowError extends Error {
  constructor(field) {
    // Names the field only, never its value.
    super(`receipt row field is not a permitted fixed token: ${field}`);
    this.name = "ReceiptRowError";
  }
}

export class ReceiptCoverageError extends Error {
  constructor(omitted) {
    // A count only: a cell is never silently omitted (GLM condition 3).
    super(`receipt omits ${omitted} matrix cell(s); record them as not probed`);
    this.name = "ReceiptCoverageError";
  }
}

// A cell that could not be sent is written with this outcome and one of the
// fixed reasons, never left out.
export const NOT_PROBED = "not-probed";
export const NOT_PROBED_REASONS = Object.freeze([
  "token-expired-before-send",
  "credential-not-issued",
  "service-auth-not-minted",
  "precondition-unmet",
  "origin-not-verified",
  "stage-failed",
]);

const PROBES = Object.freeze([...new Set(PROBE_MATRIX.map((c) => c.probe))]);
const ORIGINS = Object.freeze([...new Set(PROBE_MATRIX.map((c) => c.origin))]);

function validateRow(row) {
  const notProbed = row?.outcome === NOT_PROBED;
  const checks = {
    fact: MATRIX_FACTS.includes(row?.fact),
    probe: PROBES.includes(row?.probe),
    origin: ORIGINS.includes(row?.origin),
    credential: CREDENTIALS.includes(row?.credential),
    timePoint: TIME_POINTS.includes(row?.timePoint),
    account: ACCOUNTS.includes(row?.account),
    lifetime: LIFETIME_CLASSES.includes(row?.lifetime),
    outcome: notProbed || OUTCOMES.includes(row?.outcome),
    reason: notProbed
      ? NOT_PROBED_REASONS.includes(row?.reason)
      : row?.reason === null,
    code: notProbed
      ? row?.code === null
      : row?.code === null || KNOWN_CODES.includes(row?.code),
    status: notProbed
      ? row?.status === null
      : row?.status === null ||
        (Number.isInteger(row?.status) &&
          row.status >= 200 &&
          row.status <= 599),
  };
  for (const [field, ok] of Object.entries(checks))
    if (!ok) throw new ReceiptRowError(field);
}

function rowIdentity(matrixCell) {
  return {
    fact: matrixCell.fact,
    probe: matrixCell.probe,
    origin: matrixCell.origin,
    credential: matrixCell.credential,
    timePoint: matrixCell.timePoint,
    account: matrixCell.account,
  };
}

/**
 * A matrix cell plus a classified observation, as one receipt row.
 * `lifetime` is the credential's class at send time (see `lifetimeClassOf`).
 */
export function receiptRow(matrixCell, observation, lifetime) {
  return {
    ...rowIdentity(matrixCell),
    lifetime,
    outcome: observation.outcome,
    reason: null,
    code: observation.code,
    status: observation.status,
  };
}

/** The row for a cell that could not be sent, with a fixed reason. */
export function notProbedRow(matrixCell, reason, lifetime = "unknown") {
  return {
    ...rowIdentity(matrixCell),
    lifetime,
    outcome: NOT_PROBED,
    reason,
    code: null,
    status: null,
  };
}

const ROW_FIELDS = Object.freeze([
  "fact",
  "probe",
  "origin",
  "credential",
  "timePoint",
  "account",
  "lifetime",
  "outcome",
  "reason",
  "code",
  "status",
]);

/**
 * Renders rows as fixed tokens only: no token, password, OTP, key or body.
 * When `matrix` is given, every cell of it must have a row (probed or not).
 */
export function renderReceipt(rows, { matrix } = {}) {
  for (const row of rows) validateRow(row);
  if (matrix) {
    const present = new Set(rows.map(cellKey));
    const omitted = matrix.filter((c) => !present.has(cellKey(c))).length;
    if (omitted > 0) throw new ReceiptCoverageError(omitted);
  }
  const cellText = (value) => (value === null ? "-" : String(value));
  const lines = [
    "# Departure facts receipt",
    "",
    ...RECEIPT_STATEMENTS.map((statement) => `- ${statement}`),
    "",
    `| ${ROW_FIELDS.join(" | ")} |`,
    `|${ROW_FIELDS.map(() => "---").join("|")}|`,
    ...rows.map(
      (row) => `| ${ROW_FIELDS.map((f) => cellText(row[f])).join(" | ")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

export function writeReceipt(path, rows, options) {
  const text = renderReceipt(rows, options);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// --- Stage wrapper ------------------------------------------------------------

/**
 * Runs one stage. Success logs a fixed line and returns the result; any failure
 * (assertion diff, fetch cause, CLI error) is replaced by a fixed message, so no
 * body, token or error text is ever printed or carried on the thrown error.
 */
export async function checked(stage, perform, log = console.log) {
  const name = /^[a-z0-9][a-z0-9-]{0,63}$/.test(stage)
    ? stage
    : "invalid-stage-name";
  try {
    const result = await perform();
    log(`departure-facts stage=${name} status=passed`);
    return result;
  } catch {
    throw new Error(`departure-facts stage=${name} status=failed`);
  }
}

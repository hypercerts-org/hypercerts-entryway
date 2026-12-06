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
  "R-old",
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
  "invalid_grant",
  "invalid_token",
  "Unlisted",
]);

// Codes a refused credential can carry: the PDS's `InvalidToken` (also its
// 400 "Bad token scope"), the OAuth provider's `invalid_token` and the token
// endpoint's 400 `invalid_grant` (a revoked or deleted refresh grant).
const AUTH_FAMILY_CODES = Object.freeze([
  "InvalidToken",
  "invalid_token",
  "invalid_grant",
]);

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

// Cell groups (plan 013a §4.5): `build` runs in the build before any
// departure, `A`, `B` and `X` are the three parallel legs of the restored run.
// `build` holds only cells that change no state and need no transition.
export const GROUPS = Object.freeze(["build", "A", "B", "X"]);
export const GROUP_ACCOUNTS = Object.freeze({
  build: Object.freeze(["A"]),
  A: Object.freeze(["A"]),
  B: Object.freeze(["B"]),
  X: Object.freeze(["F4i", "C", "W", "F4ii", "F4iii"]),
});

// The account-stage table (plan 013a §1.5): where each account stands when the
// snapshot is captured, and the transition its probes are tied to after the
// restore. Fixed tokens only.
export const ACCOUNT_STAGES = Object.freeze({
  A: Object.freeze({ stage: "departed", transition: "source-deactivation" }),
  B: Object.freeze({ stage: "departed", transition: "source-deactivation" }),
  W: Object.freeze({ stage: "destination-prepared", transition: "cutover" }),
  F4ii: Object.freeze({
    stage: "destination-prepared",
    transition: "cutover",
  }),
  F4iii: Object.freeze({
    stage: "destination-prepared",
    transition: "cutover",
  }),
  C: Object.freeze({ stage: "active", transition: "none" }),
  F4i: Object.freeze({ stage: "active", transition: "none" }),
});
export const STAGES = Object.freeze([
  ...new Set(Object.values(ACCOUNT_STAGES).map((entry) => entry.stage)),
]);

// D-3 condition 7: read around each store-writing probe with B's own credential.
export const AROUND_PROBE_READS = Object.freeze([
  "com.atproto.sync.getLatestCommit",
  "com.atproto.repo.listMissingBlobs",
  "com.atproto.server.checkAccountStatus",
]);

const afterExpiryOutcome = (timePoint, early, late = "stale-token") =>
  timePoint === AFTER_EXPIRY ? late : early;

// F8 and F9 (a) rows also carry comparison tokens (decision D-2b condition 2):
// whether the identity material read equals what was recorded before the
// departure. No key value is ever printed, only these fixed fields.
export const COMPARISON_RESULTS = Object.freeze(["yes", "no", "not-compared"]);
const GET_RECOMMENDED = "com.atproto.identity.getRecommendedDidCredentials";
export const COMPARISON_FIELDS = Object.freeze({
  [`F8|${GET_RECOMMENDED}`]: Object.freeze([
    "signing-key-equals-pre-departure",
    "kem-key-equals-pre-departure-or-absent-in-both",
    "endpoint-is-retained-host",
  ]),
  [`F9|${GET_RECOMMENDED}`]: Object.freeze([
    "canonical-kem-equals-destination-recommendation",
    "canonical-kem-differs-from-retained",
  ]),
});

function cell(
  group,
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
    group,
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

// Cells are listed in run order: the build group first (before any departure,
// decision D-2d), then leg A, leg B and leg X (plan 013a §4.5).
function build() {
  const cells = [];
  let group = "build";
  const add = (...args) => cells.push(cell(group, ...args));
  const NSID = (name) => `com.atproto.${name}`;

  // F7: activateAccount refuses OAuth. Sent in the build, on an active account
  // that has not departed (decision D-2d), so t0 means "before any departure".
  // The gate is confirmed only by a 403 `Forbidden` at the managed PDS and at
  // the entryway. The destination is a separate authorization server: it is
  // expected to refuse the entryway-issued token at verification (401
  // `invalid_token`), before the handler gate, so that row is never cited for
  // the gate. The classifier maps both to `refused-auth`; the row keeps status
  // and code.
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
  // F9 (c): a Space read, no state, no transition needed.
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

  // Leg A. F4 (iv) on A is the supported deactivation through the entryway.
  group = "A";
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
    // A was deactivated through the entryway, whose security.revokeAccount
    // (security-primitives.mjs:348-354) runs authority.revokeLocal
    // (account-authority.mjs:217-238: deletes the oauth:tokens rows and the
    // oauth:grants row) and legacy.revokeAccount (legacy-credentials.mjs:116-122:
    // revokedAt on every session family). A pre-departure refresh family then
    // fails with 400 ExpiredToken (legacy-credentials.mjs:25-26,450,521).
    // Source-derived expectations (GLM D-2b/D-2d condition 1), not policy.
    add(
      "F5",
      NSID("server.refreshSession"),
      "retained-pds",
      "A",
      "R-old",
      tp,
      {},
      "stale-token",
    );
    // getSession (source-predicted, not observed): the PDS verifies the legacy
    // access JWT itself, then forwards with a fresh service JWT minted from A's
    // retained key (getSession.js:16-18, context.js:489-516), never the
    // presented token. The entryway's service-JWT path checks that signature
    // against A's current PLC key, which names pds3 after the departure, and
    // answers 401 InvalidToken: refused-auth for L-old and L-fresh alike at t0.
    // After expiry the PDS answers ExpiredToken locally: stale-token. Unverified:
    // whether the PDS passes the entryway's 401 through or answers 5xx.
    for (const credential of ["L-old", "L-fresh"])
      add(
        "F5",
        NSID("server.getSession"),
        "retained-pds",
        "A",
        credential,
        tp,
        {},
        afterExpiryOutcome(tp, "refused-auth"),
      );
    // The deleted OAuth grant makes the token endpoint answer 400
    // `invalid_grant`, an auth-family code (DF-2/DF-3): refused-auth before
    // expiry, stale-token after it.
    add(
      "F5",
      "oauth.token.refresh",
      "entryway",
      "A",
      "O",
      tp,
      {},
      afterExpiryOutcome(tp, "refused-auth"),
    );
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
  // F8 and F9 (a): identity material, read on A (stock profile only).
  add(
    "F8",
    GET_RECOMMENDED,
    "retained-pds",
    "A",
    "L-fresh",
    "t0",
    {},
    "accepted",
  );
  add(
    "F9",
    GET_RECOMMENDED,
    "destination-pds",
    "A",
    "L-fresh",
    "t0",
    {},
    "accepted",
  );

  // Leg B. F2 precondition: B's deactivation through the entryway (F4 (iv) on
  // B). A status change, so it sits before B's first store-writing probe.
  group = "B";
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

  // Leg X: control accounts first, so a failed cutover cannot lose them.
  group = "X";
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
    "F6",
    NSID("repo.createRecord"),
    "managed-pds",
    "C",
    "L-fresh",
    "t0",
    { storeWrite: true },
    "accepted",
  );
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
  // F4 (ii) and (iii), at t0 and again at t+6m. The t+6m cells are sent with a
  // credential issued fresh for them, so they are expected as at t0 (not
  // stale-token): a driver must classify them with `afterExpiry` false.
  for (const tp of ["t0", "t+6m"]) {
    add(
      "F4-ii",
      NSID("server.deactivateAccount"),
      "managed-pds",
      "F4ii",
      "O",
      tp,
      { statusChange: true, expectedRefusal: true },
      "refused-auth",
    );
    add(
      "F4-iii",
      NSID("server.deactivateAccount"),
      "managed-pds",
      "F4iii",
      "L-fresh",
      tp,
      { statusChange: true, expectedRefusal: true },
      "refused-auth",
    );
  }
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
  let nonBuildSeen = false;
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
    if (!GROUPS.includes(c.group)) problems.push(`unknown group in ${key}`);
    else if (!GROUP_ACCOUNTS[c.group].includes(c.account))
      problems.push(`account outside its group in ${key}`);
    if (c.group === "build") {
      if (nonBuildSeen) problems.push(`build cell after a leg cell in ${key}`);
      if (c.storeWrite || c.statusChange)
        problems.push(`build cell that changes state in ${key}`);
    } else nonBuildSeen = true;
    // Scoped to matrix cells: C's activation in F6 is a runner transition, not
    // a cell, so this rule never sees it.
    if (/\.activateAccount$/.test(c.probe) && c.group !== "build")
      problems.push(`activateAccount outside the build group in ${key}`);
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
  "Between the build and the probes every service was stopped, the project's volumes were archived and restored, and the services were restarted. For A and B this fell between destination activation and source deactivation; for W, F4ii and F4iii between the destination import and the PLC signature request. A tool-driven departure has no such restart.",
  "Every credential in this receipt was issued after the restore. A credential labelled old was issued immediately before the transition it outlives; each row carries its remaining-lifetime class.",
  "The bundle identity is recorded as digest tokens only, with the restore gate result and, per image, whether it was the same or rebuilt.",
  "F8 and F9 (b) were observed on the stock profile only. The staged profile was not run.",
  "F7 was sent before any departure, on an active account that had not departed and had no destination account.",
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

// Whether a DPoP nonce challenge was answered once within the same request for this cell, so
// "one request per cell" stays auditable. A fixed token; the nonce value is
// never recorded.
export const NONCE_CHALLENGE_RESULTS = Object.freeze([
  "yes",
  "no",
  "not-applicable",
]);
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

function comparisonFieldsOf(row) {
  return COMPARISON_FIELDS[`${row?.fact}|${row?.probe}`] ?? null;
}

// F8 and F9 (a) rows carry exactly their fixed comparison fields; a read that
// was not accepted is "not-compared". Every other row carries none.
function comparisonIsValid(row) {
  const fields = comparisonFieldsOf(row);
  if (fields === null) return row?.comparison === null;
  const comparison = row?.comparison;
  if (comparison === null || typeof comparison !== "object") return false;
  const keys = Object.keys(comparison);
  if (keys.length !== fields.length || !fields.every((f) => keys.includes(f)))
    return false;
  return fields.every(
    (f) =>
      COMPARISON_RESULTS.includes(comparison[f]) &&
      (row.outcome === "accepted" || comparison[f] === "not-compared"),
  );
}

function validateRow(row) {
  const notProbed = row?.outcome === NOT_PROBED;
  const checks = {
    fact: MATRIX_FACTS.includes(row?.fact),
    probe: PROBES.includes(row?.probe),
    origin: ORIGINS.includes(row?.origin),
    credential: CREDENTIALS.includes(row?.credential),
    timePoint: TIME_POINTS.includes(row?.timePoint),
    account: ACCOUNTS.includes(row?.account),
    group:
      GROUPS.includes(row?.group) &&
      GROUP_ACCOUNTS[row.group].includes(row?.account),
    comparison: comparisonIsValid(row),
    nonceChallenge: NONCE_CHALLENGE_RESULTS.includes(row?.nonceChallenge),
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
    group: matrixCell.group,
    probe: matrixCell.probe,
    origin: matrixCell.origin,
    credential: matrixCell.credential,
    timePoint: matrixCell.timePoint,
    account: matrixCell.account,
  };
}

function notComparedFor(matrixCell) {
  const fields = comparisonFieldsOf(matrixCell);
  return fields === null
    ? null
    : Object.fromEntries(fields.map((f) => [f, "not-compared"]));
}

/**
 * A matrix cell plus a classified observation, as one receipt row.
 * `lifetime` is the credential's class at send time (see `lifetimeClassOf`).
 * `comparison` applies to F8 and F9 (a) cells only (`COMPARISON_FIELDS`); when
 * omitted every field is "not-compared". `nonceChallenge` is yes, no or
 * not-applicable (`NONCE_CHALLENGE_RESULTS`).
 */
export function receiptRow(
  matrixCell,
  observation,
  lifetime,
  comparison = notComparedFor(matrixCell),
  nonceChallenge = "not-applicable",
) {
  return {
    ...rowIdentity(matrixCell),
    lifetime,
    comparison,
    nonceChallenge,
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
    comparison: notComparedFor(matrixCell),
    nonceChallenge: "not-applicable",
    outcome: NOT_PROBED,
    reason,
    code: null,
    status: null,
  };
}

const ROW_FIELDS = Object.freeze([
  "fact",
  "group",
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
  "comparison",
  "nonceChallenge",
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
  const cellText = (value) =>
    value === null
      ? "-"
      : typeof value === "object"
        ? Object.entries(value)
            .map(([field, result]) => `${field}=${result}`)
            .join(";")
        : String(value);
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

// --- Per-group receipts and their merge ------------------------------------------

export class ReceiptMergeError extends Error {
  constructor(problems) {
    // Counts only: no row content is echoed.
    super(
      `receipts do not cover the matrix exactly once: ${problems.join(", ")}`,
    );
    this.name = "ReceiptMergeError";
  }
}

export function groupCells(group, matrix = PROBE_MATRIX) {
  return matrix.filter((c) => c.group === group);
}

// Tallies a group's rows against that group's cells: rows whose group differs,
// rows naming no cell of the group, repeated rows and cells without a row.
function groupProblems(group, rows, matrix) {
  const wanted = new Set(groupCells(group, matrix).map(cellKey));
  const seen = new Set();
  let wrongGroup = 0;
  let foreign = 0;
  let repeated = 0;
  for (const row of rows) {
    validateRow(row);
    const key = cellKey(row);
    if (row.group !== group) wrongGroup += 1;
    else if (!wanted.has(key)) foreign += 1;
    else if (seen.has(key)) repeated += 1;
    else seen.add(key);
  }
  const problems = [];
  if (wrongGroup) problems.push(`${wrongGroup} row(s) of another group`);
  if (foreign) problems.push(`${foreign} row(s) outside the group's cells`);
  if (repeated) problems.push(`${repeated} repeated row(s)`);
  if (seen.size < wanted.size)
    problems.push(`${wanted.size - seen.size} cell(s) without a row`);
  return problems;
}

/** Validates one leg's receipt rows against that group's cells only. */
export function validateGroupReceipt(group, rows, matrix = PROBE_MATRIX) {
  if (!GROUPS.includes(group)) throw new ReceiptMergeError(["unknown group"]);
  const problems = groupProblems(group, rows, matrix);
  if (problems.length > 0) throw new ReceiptMergeError(problems);
}

/**
 * Merges per-leg receipts, `{ build: rows, A: rows, B: rows, X: rows }`, into
 * one row list in matrix order. It accepts the union only when every group is
 * present and valid, so the matrix is covered exactly once.
 */
export function mergeGroupReceipts(byGroup, matrix = PROBE_MATRIX) {
  const problems = [];
  const supplied = Object.keys(byGroup ?? {});
  const unknown = supplied.filter((g) => !GROUPS.includes(g)).length;
  if (unknown) problems.push(`${unknown} unknown group(s)`);
  for (const group of GROUPS) {
    const rows = byGroup?.[group];
    if (!Array.isArray(rows)) {
      problems.push(`group ${group} missing`);
      continue;
    }
    for (const problem of groupProblems(group, rows, matrix))
      problems.push(`group ${group}: ${problem}`);
  }
  if (problems.length > 0) throw new ReceiptMergeError(problems);
  const byKey = new Map(
    GROUPS.flatMap((g) => byGroup[g]).map((row) => [cellKey(row), row]),
  );
  return matrix.map((c) => byKey.get(cellKey(c)));
}

// --- Bundle manifest ----------------------------------------------------------
//
// The bundle manifest (plan 013a §4.3 step 4 and D-2d's image classes) holds
// fixed tokens only. The validator is pure and reports violations as field
// paths with fixed words; it never returns or throws a value from the
// manifest, and it names no key it does not know, so a secret placed in a value
// or a key cannot reach output.
export const IMAGE_CLASSES = Object.freeze([
  "reference-pds",
  "pulled",
  "local",
]);

const TOKEN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const PIN = /^[0-9a-f]{7,40}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;
const CID = /^baf[a-z2-7]{20,120}$/;
const REV = /^[2-7a-z]{13}$/;
const CAPTURE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Checks `value` is an object with exactly `shape`'s keys, each passing its
// test; an extra key is counted, never named.
function checkRecord(path, value, shape, problems) {
  if (!isRecord(value)) {
    problems.push(`${path}: not an object`);
    return false;
  }
  for (const [key, test] of Object.entries(shape)) {
    if (!Object.hasOwn(value, key)) problems.push(`${path}.${key}: missing`);
    else if (!test(value[key])) problems.push(`${path}.${key}: invalid`);
  }
  const extra = Object.keys(value).filter((k) => !Object.hasOwn(shape, k));
  if (extra.length > 0)
    problems.push(`${path}: ${extra.length} unexpected field(s)`);
  return true;
}

function checkList(path, value, checkItem, problems, keyOf) {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push(`${path}: missing or empty`);
    return;
  }
  const seen = new Set();
  value.forEach((item, index) => {
    checkItem(`${path}[${index}]`, item);
    const key = keyOf(item);
    if (key !== undefined && seen.has(key))
      problems.push(`${path}[${index}]: repeated`);
    seen.add(key);
  });
}

/** Returns the list of manifest violations (an empty list when sound). */
export function bundleManifestViolations(manifest) {
  const problems = [];
  const matches = (re) => (v) => typeof v === "string" && re.test(v);
  const rootShape = {
    worktreeHead: matches(COMMIT),
    project: matches(TOKEN),
    aiabPin: matches(PIN),
    capturedAt: (v) =>
      matches(CAPTURE_TIME)(v) && Number.isFinite(Date.parse(v)),
    images: () => true,
    volumes: () => true,
    accountStages: () => true,
    dids: () => true,
  };
  // `departure` is present only as "failed": the build's departure failed, the
  // bundle was still captured, and the stages are what was observed (013a §4.2).
  const failedDeparture = isRecord(manifest) && manifest.departure === "failed";
  const { departure, ...checked } = isRecord(manifest) ? manifest : {};
  if (isRecord(manifest) && Object.hasOwn(manifest, "departure")) {
    if (departure !== "failed") problems.push("manifest.departure: invalid");
  }
  if (
    !checkRecord(
      "manifest",
      isRecord(manifest) ? checked : manifest,
      rootShape,
      problems,
    )
  )
    return problems;

  checkList(
    "images",
    manifest.images,
    (path, image) =>
      checkRecord(
        path,
        image,
        {
          name: matches(TOKEN),
          class: (v) => IMAGE_CLASSES.includes(v),
          id: matches(SHA256),
        },
        problems,
      ),
    problems,
    (image) => (isRecord(image) ? image.name : undefined),
  );
  checkList(
    "volumes",
    manifest.volumes,
    (path, volume) =>
      checkRecord(
        path,
        volume,
        { name: matches(TOKEN), digest: matches(SHA256) },
        problems,
      ),
    problems,
    (volume) => (isRecord(volume) ? volume.name : undefined),
  );

  // The stage of every account must equal the table of plan 013a §1.5.
  const stages = manifest.accountStages;
  if (!isRecord(stages)) problems.push("accountStages: not an object");
  else {
    for (const account of ACCOUNTS)
      if (!Object.hasOwn(stages, account))
        problems.push(`accountStages.${account}: missing`);
      else if (
        failedDeparture
          ? ![...STAGES, "unknown"].includes(stages[account])
          : stages[account] !== ACCOUNT_STAGES[account].stage
      )
        problems.push(`accountStages.${account}: invalid`);
    const extra = Object.keys(stages).filter((k) => !ACCOUNTS.includes(k));
    if (extra.length > 0)
      problems.push(`accountStages: ${extra.length} unexpected field(s)`);
  }

  // Per DID: the PLC head CID and the repository cid and rev.
  const dids = manifest.dids;
  if (!isRecord(dids)) problems.push("dids: not an object");
  else {
    for (const account of ACCOUNTS)
      if (!Object.hasOwn(dids, account))
        problems.push(`dids.${account}: missing`);
      else
        checkRecord(
          `dids.${account}`,
          dids[account],
          {
            plcHeadCid: matches(CID),
            repoCid: matches(CID),
            repoRev: matches(REV),
          },
          problems,
        );
    const extra = Object.keys(dids).filter((k) => !ACCOUNTS.includes(k));
    if (extra.length > 0)
      problems.push(`dids: ${extra.length} unexpected field(s)`);
  }
  return problems;
}

export class BundleManifestError extends Error {
  constructor(problems) {
    super(`bundle manifest is not acceptable: ${problems.join("; ")}`);
    this.name = "BundleManifestError";
  }
}

/** Throws a `BundleManifestError` naming field paths only. */
export function assertBundleManifest(manifest) {
  const problems = bundleManifestViolations(manifest);
  if (problems.length > 0) throw new BundleManifestError(problems);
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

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
  "Unlisted",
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
 * is `repo-deactivated`, `ExpiredToken` (and `InvalidToken` when `afterExpiry`)
 * is `stale-token`, and any other code on 401/403 is `refused-auth`
 * (`AccountDeactivated` is therefore `refused-auth`, as plan 013 F1 expects).
 * Anything else throws `UnclassifiedResponseError`.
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
  if (code === "ExpiredToken" || (code === "InvalidToken" && afterExpiry))
    return { outcome: "stale-token", status, code };
  if (status === 401 || status === 403)
    return { outcome: "refused-auth", status, code };
  throw new UnclassifiedResponseError();
}

export function isAfterExpiry(timePoint) {
  return timePoint === AFTER_EXPIRY;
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
//   T    a target that has not departed, for F6's activation-then-write step.
//   F4i, F4ii, F4iii  one DID each for F4's deactivation variants.
export const ACCOUNTS = Object.freeze([
  "A",
  "B",
  "W",
  "T",
  "F4i",
  "F4ii",
  "F4iii",
]);
export const STORE_WRITE_ACCOUNTS = Object.freeze(["B", "W", "T"]);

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
    "T",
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
    if (c.account === "B" && !c.storeWrite)
      problems.push(`B used for a non-write probe in ${key}`);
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

function validateRow(row) {
  const checks = {
    fact: MATRIX_FACTS.includes(row?.fact),
    credential: CREDENTIALS.includes(row?.credential),
    timePoint: TIME_POINTS.includes(row?.timePoint),
    account: ACCOUNTS.includes(row?.account),
    outcome: OUTCOMES.includes(row?.outcome),
    code: row?.code === null || KNOWN_CODES.includes(row?.code),
    status:
      row?.status === null ||
      (Number.isInteger(row?.status) && row.status >= 200 && row.status <= 599),
  };
  for (const [field, ok] of Object.entries(checks))
    if (!ok) throw new ReceiptRowError(field);
}

/** A matrix cell plus a classified observation, as one receipt row. */
export function receiptRow(matrixCell, observation) {
  return {
    fact: matrixCell.fact,
    credential: matrixCell.credential,
    timePoint: matrixCell.timePoint,
    account: matrixCell.account,
    outcome: observation.outcome,
    code: observation.code,
    status: observation.status,
  };
}

/** Renders rows as fixed tokens only: no token, password, OTP, key or body. */
export function renderReceipt(rows) {
  for (const row of rows) validateRow(row);
  const cellText = (value) => (value === null ? "-" : String(value));
  const lines = [
    "# Departure facts receipt",
    "",
    ...RECEIPT_STATEMENTS.map((statement) => `- ${statement}`),
    "",
    "| fact | credential | time point | account | outcome | code | status |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (row) =>
        `| ${[
          row.fact,
          row.credential,
          row.timePoint,
          row.account,
          row.outcome,
          row.code,
          row.status,
        ]
          .map(cellText)
          .join(" | ")} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

export function writeReceipt(path, rows) {
  const text = renderReceipt(rows);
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

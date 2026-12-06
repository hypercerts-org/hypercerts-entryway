import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  assertDepartureProject,
  departureTestTimeoutMs,
  forkRevision,
  routes as expectedRoutes,
  sandboxRevision,
  sha256,
} from "./outgoing-moover-gate.mjs";

// No-move TECH-690 preflight seam. This module is the single place that owns
// the preflight envelope contract, the stage ledger, the receipt grammar and
// the two pass patterns (main run and no-fallback control run) shared by the
// launcher, the browser specs and the native tests. Traffic accounting lives
// in the recorder and leg modules, not here. It never touches the departure
// dispatch envelope or either departure guard.

export const preflightSchemaVersion = 1;

// Files only the preflight runs from inside the browser container. The
// launcher binds each one to the reviewed snapshot's bytes before dispatching.
export const preflightFiles = [
  "tests/outgoing-moover-preflight.playwright.config.mjs",
  "tests/browser/outgoing-moover-preflight.spec.mjs",
  "tests/support/run-outgoing-moover-preflight.mjs",
];

// Files only the no-fallback control run executes from inside the browser
// container (plan 012 K1b), bound by the launcher exactly like `preflightFiles`
// when it is dispatched with `--variant control`. The control run shares the
// preflightSharedFiles below and the launcher with the main run.
export const controlPreflightFiles = [
  "tests/outgoing-moover-control.playwright.config.mjs",
  "tests/browser/outgoing-moover-control.spec.mjs",
  "tests/support/run-outgoing-moover-preflight.mjs",
];

// Modules the preflight and the departure spec both run, so the departure
// inspector byte-binds them (its `launcherFiles`). The preflight launcher
// still checks each one's digest and import closure itself, so the preflight
// binds exactly the files it bound before the departure spec shared them.
export const preflightSharedFiles = [
  "tests/support/outgoing-moover-preflight.mjs",
  "tests/support/outgoing-moover-fork-surface.mjs",
  "tests/support/outgoing-moover-traffic.mjs",
  "tests/support/outgoing-moover-legs.mjs",
  "tests/support/outgoing-moover-drivers.mjs",
  "tests/support/outgoing-moover-preflight-setup.mjs",
];

// Reuse the reviewed departure budget so the idle runner lifetime math stays
// identical to the reviewed boundary; the margin is restated here because the
// gate keeps its own copy private.
export const preflightTestTimeoutMs = departureTestTimeoutMs;
export const preflightRunnerMarginMs = 120_000;

// The natural refresh needs the access token to expire while the fork page is
// idle. The issuer's token lifetime is `config.accessTokenMaxAge`, which the
// sandbox config does not set, so it is the default of five minutes
// (src/features/oauth-authorization/provider.mjs:142). The idle is that
// lifetime plus a margin; it fits inside the test timeout.
export const accessTokenLifetimeMs = 5 * 60_000;
export const refreshIdleMarginMs = 30_000;
export const preflightRefreshIdleMs =
  accessTokenLifetimeMs + refreshIdleMarginMs;

// Fixed stage vocabulary: the union of the main run's and the control run's
// stages, in the order a ledger reports them. Every stage the suite can
// observe is listed here; a stage that did not run is marked failed, blocked,
// unexercised or pending and never silently omitted. Each run variant
// requires only its own stages (preflightPatterns below), and a receipt for a
// stage outside the variant's pattern is refused.
export const preflightStages = [
  "strict-local-services",
  "fixture-signup",
  "public-identity-baseline",
  "fork-oauth-signin",
  "wizard-presign-staging",
  "control-resolver-refused",
  "control-directory-refused",
  "canonical-head-unchanged",
  "fork-resume",
  "natural-token-refresh",
];
export const preflightStatuses = [
  "passed",
  "failed",
  "blocked",
  "unexercised",
  "pending",
];
export const preflightScopeValues = ["full", "diagnostic"];

// Receipts are a closed vocabulary: a stage receipt, the terminal scope
// receipt, a (failed-stage-only) diagnostic failed-step receipt and a
// count-only diagnostic receipt are the only line forms the ledger emits,
// and the launcher relays runner output only after re-serializing a parsed
// receipt from the enumerated stage, status, scope and count tokens below.
// Anything else - secret-shaped key/value fields, unknown stage, status,
// scope or count tokens, reordered or extra fields, arbitrary text - is
// dropped, never relayed.
const receiptField = (field, name) =>
  field.startsWith(`${name}=`) ? field.slice(name.length + 1) : null;

// A step token names an await that is about to run; a failed-step pair is
// `<stage>:<step>`. Both are closed grammars so a diagnostic can never carry
// a URL, body or assertion message.
const stepToken = /^[a-z]+(?:-[a-z]+)*$/;
export const isStepToken = (token) => stepToken.test(token);
export function parseFailedStepPair(pair) {
  const colon = pair.indexOf(":");
  if (colon < 0 || pair.indexOf(":", colon + 1) >= 0) return null;
  const stage = pair.slice(0, colon);
  const step = pair.slice(colon + 1);
  return preflightStages.includes(stage) && isStepToken(step)
    ? { stage, step }
    : null;
}
const isFailedStepPair = (pair) => parseFailedStepPair(pair) !== null;

// A count receipt is `count=<name> n=<int>`: one enumerated name and one
// canonical non-negative integer, nothing else. The counts come from the
// traffic accounting's request events, responded requests and response
// statuses only - never bodies, URLs or DIDs - so a count can classify a
// failure (a pairing gap, a DPoP nonce challenge) without carrying a
// payload. This one definition serves the emitter (the ledger), the parser
// and the serializer. The names from `foreign-attempts` to `xrpc-unlisted`
// are the zero-move buckets, one per assertion, so a failing zero-move check
// names its bucket; the last three belong to the control run.
export const preflightCountNames = [
  "par-requests",
  "par-responded",
  "par-201",
  "par-400",
  "code-grants",
  "refresh-grants",
  "token-nonce-challenges",
  "pds-nonce-challenges",
  "loads-with-session",
  "plc-reads",
  "spaces-managed-posts",
  "spaces-managed-reads",
  "spaces-target-posts",
  "foreign-attempts",
  "foreign-responded",
  "move-writes",
  "unexpected-writes",
  "plc-other",
  "xrpc-unlisted",
  "production-resolver-attempts",
  "production-directory-attempts",
  "sandbox-plc-reads-from-fork",
];
const countInteger = /^(?:0|[1-9][0-9]*)$/;
const isCountName = (name) => preflightCountNames.includes(name);
const isCountValue = (value) =>
  countInteger.test(value) && Number.isSafeInteger(Number(value));

// The two pass patterns as data (plan 012 section 1). A variant passes only
// when every stage in its list is `passed` and every count rule holds; the
// launcher prints the variant's verdict token and nothing else prints one.
// A rule is `{ name, op, value }` or `{ name, op, of }`: `op` is eq, le or ge
// and `of` names another count whose value is the bound, so a relation such
// as "managed posts equal loads with a session" is data, not code. Counts a
// pattern does not list are refused, except those named in `informational`.
const zeroBuckets = [
  "foreign-responded",
  "move-writes",
  "unexpected-writes",
  "plc-other",
  "xrpc-unlisted",
];
export const preflightPatterns = {
  main: {
    verdict: "a0-main-pass",
    stages: [
      "strict-local-services",
      "fixture-signup",
      "public-identity-baseline",
      "fork-oauth-signin",
      "wizard-presign-staging",
      "canonical-head-unchanged",
      "fork-resume",
      "natural-token-refresh",
    ],
    counts: [
      { name: "par-requests", op: "eq", value: 2 },
      { name: "par-responded", op: "eq", value: 2 },
      { name: "par-201", op: "eq", value: 1 },
      { name: "par-400", op: "eq", value: 1 },
      { name: "code-grants", op: "eq", value: 1 },
      { name: "refresh-grants", op: "eq", value: 1 },
      { name: "token-nonce-challenges", op: "le", value: 1 },
      { name: "loads-with-session", op: "ge", value: 1 },
      { name: "pds-nonce-challenges", op: "le", of: "loads-with-session" },
      { name: "plc-reads", op: "ge", value: 2 },
      { name: "spaces-managed-posts", op: "eq", of: "loads-with-session" },
      { name: "spaces-managed-reads", op: "eq", of: "loads-with-session" },
      { name: "spaces-target-posts", op: "eq", value: 1 },
      ...zeroBuckets.map((name) => ({ name, op: "eq", value: 0 })),
    ],
    informational: ["foreign-attempts"],
  },
  control: {
    verdict: "a0-control-pass",
    stages: [
      "strict-local-services",
      "fixture-signup",
      "public-identity-baseline",
      "control-resolver-refused",
      "control-directory-refused",
      "canonical-head-unchanged",
    ],
    counts: [
      { name: "par-requests", op: "eq", value: 0 },
      { name: "code-grants", op: "eq", value: 0 },
      { name: "production-resolver-attempts", op: "eq", value: 0 },
      { name: "production-directory-attempts", op: "eq", value: 0 },
      { name: "sandbox-plc-reads-from-fork", op: "eq", value: 0 },
      ...zeroBuckets.map((name) => ({ name, op: "eq", value: 0 })),
    ],
    informational: ["foreign-attempts"],
  },
};
export const preflightVariants = Object.keys(preflightPatterns);
const patternFor = (variant) => {
  assert.ok(
    Object.hasOwn(preflightPatterns, variant),
    `unknown preflight variant ${variant}`,
  );
  return preflightPatterns[variant];
};

export function parsePreflightReceiptLine(line) {
  const fields = typeof line === "string" ? line.trim().split(" ") : [];
  if (fields[0] !== "outgoing-preflight" || fields.length > 3) return null;
  const first = fields[1] ?? "";
  const second = fields[2] ?? "";
  // A failed stage may name the enumerated sub-step it reached. The value
  // is a closed grammar of `<stage>:<step>` pairs, never free text.
  const failedStep = receiptField(first, "failed-step");
  if (failedStep !== null && fields.length === 2) {
    const pairs = failedStep.split(",");
    if (pairs.length > 0 && pairs.every(isFailedStepPair))
      return { kind: "failed-step", pairs };
  }
  const stage = receiptField(first, "stage");
  const status = receiptField(second, "status");
  if (
    stage !== null &&
    preflightStages.includes(stage) &&
    preflightStatuses.includes(status)
  )
    return { kind: "stage", stage, status };
  const scope = receiptField(first, "scope");
  const missingField = receiptField(second, "missing");
  if (
    scope !== null &&
    preflightScopeValues.includes(scope) &&
    missingField !== null
  ) {
    const missing = missingField === "none" ? [] : missingField.split(",");
    if (
      (missing.length > 0 || missingField === "none") &&
      missing.every((name) => preflightStages.includes(name))
    )
      return { kind: "scope", scope, missing };
  }
  // `count=<name> n=<int>` is exactly three fields; a shorter, longer or
  // non-integer form falls through to null like any other unknown line.
  const countName = receiptField(first, "count");
  const countValue = receiptField(second, "n");
  if (countName !== null && fields.length === 3 && countValue !== null)
    return isCountName(countName) && isCountValue(countValue)
      ? { kind: "count", name: countName, n: Number(countValue) }
      : null;
  return null;
}

export function serializePreflightReceipt(receipt) {
  if (receipt?.kind === "failed-step") {
    assert.ok(Array.isArray(receipt.pairs) && receipt.pairs.length > 0);
    assert.ok(receipt.pairs.every(isFailedStepPair));
    return `outgoing-preflight failed-step=${receipt.pairs.join(",")}`;
  }
  if (receipt?.kind === "count") {
    assert.ok(isCountName(receipt.name));
    assert.ok(
      Number.isSafeInteger(receipt.n) && receipt.n >= 0,
      "count value must be a non-negative integer",
    );
    return `outgoing-preflight count=${receipt.name} n=${receipt.n}`;
  }
  if (receipt?.kind === "stage") {
    assert.ok(preflightStages.includes(receipt.stage));
    assert.ok(preflightStatuses.includes(receipt.status));
    return `outgoing-preflight stage=${receipt.stage} status=${receipt.status}`;
  }
  if (receipt?.kind === "scope") {
    assert.ok(preflightScopeValues.includes(receipt.scope));
    assert.ok(Array.isArray(receipt.missing));
    assert.ok(
      receipt.missing.every((stage) => preflightStages.includes(stage)),
    );
    return `outgoing-preflight scope=${receipt.scope} missing=${
      receipt.missing.join(",") || "none"
    }`;
  }
  assert.fail(`not a parsed preflight receipt: ${JSON.stringify(receipt)}`);
}

export const isPreflightReceiptLine = (line) =>
  parsePreflightReceiptLine(line) !== null;

// Terminal receipt-set gate for one runner run of one variant. The parsed
// receipts are a completed result only when they carry exactly one scope
// receipt whose scope value and missing list agree with each other and with
// the stage receipts, and every stage of the variant's pattern carries
// exactly one receipt whose status matches the missing list. A stage receipt
// outside the variant's pattern is refused. Empty, partial, duplicated or
// contradictory output must never read as a completed run. failed-step and
// count receipts are diagnostic only: they never make a set complete and are
// ignored while counting stage receipts.
export function validatePreflightReceiptSet(receipts, variant = "main") {
  const required = patternFor(variant).stages;
  const stageStatuses = new Map();
  let scope = null;
  for (const receipt of receipts) {
    // Diagnostic only: never counted as a stage receipt, never a duplicate.
    if (receipt?.kind === "failed-step" || receipt?.kind === "count") continue;
    if (receipt.kind === "scope") {
      if (scope) return { complete: false, reason: "duplicate-scope" };
      scope = receipt;
      continue;
    }
    if (!required.includes(receipt.stage))
      return { complete: false, reason: `foreign-stage:${receipt.stage}` };
    if (stageStatuses.has(receipt.stage))
      return { complete: false, reason: "duplicate-stage" };
    stageStatuses.set(receipt.stage, receipt.status);
  }
  if (!scope) return { complete: false, reason: "no-scope-receipt" };
  if ((scope.scope === "full") !== (scope.missing.length === 0))
    return { complete: false, reason: "scope-contradiction" };
  if (scope.missing.some((stage) => !required.includes(stage)))
    return { complete: false, reason: "scope-contradiction" };
  const missing = new Set(scope.missing);
  for (const stage of required) {
    if (!stageStatuses.has(stage))
      return { complete: false, reason: `missing-stage-receipt:${stage}` };
    const status = stageStatuses.get(stage);
    if (missing.has(stage) ? status === "passed" : status !== "passed")
      return { complete: false, reason: `stage-contradiction:${stage}` };
  }
  return { complete: true, scope: scope.scope, missing: scope.missing };
}

const countBound = (rule, counts) =>
  rule.of === undefined ? rule.value : counts.get(rule.of);
const countRuleHolds = (rule, n, bound) =>
  rule.op === "eq" ? n === bound : rule.op === "le" ? n <= bound : n >= bound;

// Judges one run against its variant's pattern. The verdict token is returned
// only for a complete, full-scope receipt set from a zero runner exit with no
// failed-step receipt, whose counts satisfy every rule of the pattern;
// otherwise `verdict` is null and `reason` names the first thing that failed.
export function evaluatePreflightReceipts(
  receipts,
  { variant = "main", runnerExit } = {},
) {
  const pattern = patternFor(variant);
  const set = validatePreflightReceiptSet(receipts, variant);
  const refuse = (reason) => ({
    ...set,
    complete: set.complete,
    verdict: null,
    reason,
  });
  if (!set.complete) return refuse(set.reason);
  if (receipts.some((receipt) => receipt?.kind === "failed-step"))
    return refuse("failed-step-present");
  if (set.scope !== "full") return refuse("scope-diagnostic");
  if (runnerExit !== 0) return refuse("runner-exit");
  const counts = new Map();
  for (const receipt of receipts) {
    if (receipt?.kind !== "count") continue;
    if (counts.has(receipt.name) && counts.get(receipt.name) !== receipt.n)
      return refuse(`count-conflict:${receipt.name}`);
    counts.set(receipt.name, receipt.n);
  }
  const listed = new Set([
    ...pattern.counts.map(({ name }) => name),
    ...pattern.informational,
  ]);
  for (const name of counts.keys())
    if (!listed.has(name)) return refuse(`count-unexpected:${name}`);
  for (const rule of pattern.counts) {
    if (!counts.has(rule.name)) return refuse(`count-missing:${rule.name}`);
    if (rule.of !== undefined && !counts.has(rule.of))
      return refuse(`count-missing:${rule.of}`);
    if (!countRuleHolds(rule, counts.get(rule.name), countBound(rule, counts)))
      return refuse(`count-mismatch:${rule.name}`);
  }
  return { ...set, verdict: pattern.verdict, reason: "pass" };
}

export function createPreflightLedger({ variant = "main" } = {}) {
  const required = patternFor(variant).stages;
  const owned = (stage) => required.includes(stage);
  const marks = new Map();
  const steps = new Map();
  const counts = new Map();
  const ledger = {
    /** Record the named sub-step a stage reached, so a failure can be
     * classified without printing URLs, bodies or assertion payloads. */
    step(stage, name) {
      assert.ok(owned(stage), `unknown stage ${stage}`);
      assert.ok(isStepToken(name), `unknown step ${name}`);
      steps.set(stage, name);
    },
    /** Record a count-only diagnostic under an enumerated name. A later
     * record of the same name replaces the earlier value, because the later
     * observation closes a wider traffic window, so each name is emitted at
     * most once per run. Counts never affect the classification. */
    count(name, n) {
      assert.ok(isCountName(name), `unknown count ${name}`);
      assert.ok(
        Number.isSafeInteger(n) && n >= 0,
        `count ${name} must be a non-negative integer`,
      );
      counts.set(name, n);
    },
    mark(stage, status) {
      assert.ok(owned(stage), `unknown stage ${stage}`);
      assert.ok(preflightStatuses.includes(status), `unknown status ${status}`);
      assert.ok(!marks.has(stage), `stage ${stage} already recorded`);
      marks.set(stage, status);
    },
    receipts() {
      return required
        .filter((stage) => marks.has(stage))
        .map((stage) => ({
          stage,
          status: marks.get(stage),
        }));
    },
    classification() {
      const missing = required.filter((stage) => marks.get(stage) !== "passed");
      return { scope: missing.length === 0 ? "full" : "diagnostic", missing };
    },
    receiptLines() {
      const { scope, missing } = ledger.classification();
      // A required stage nothing marked did not run: it is reported
      // `blocked`, so a failed run still yields a complete receipt set.
      const lines = required.map(
        (stage) =>
          `outgoing-preflight stage=${stage} status=${marks.get(stage) ?? "blocked"}`,
      );
      // Only the enumerated stage and step tokens of a failed stage are
      // ever reported, never the failing assertion's message or payload.
      const failed = required
        .filter((stage) => marks.get(stage) === "failed" && steps.has(stage))
        .map((stage) => `${stage}:${steps.get(stage)}`);
      if (failed.length)
        lines.push(`outgoing-preflight failed-step=${failed.join(",")}`);
      // Count-only diagnostics follow the failed step in the enumerated name
      // order: integers only, emitted whether or not a stage failed.
      for (const name of preflightCountNames) {
        if (!counts.has(name)) continue;
        lines.push(
          serializePreflightReceipt({
            kind: "count",
            name,
            n: counts.get(name),
          }),
        );
      }
      lines.push(
        `outgoing-preflight scope=${scope} missing=${missing.join(",") || "none"}`,
      );
      return lines;
    },
  };
  return ledger;
}

// Records a stage failure without ever overwriting an earlier explicit mark.
export function markStageFailure(ledger, stage) {
  try {
    ledger.mark(stage, "failed");
  } catch {
    // The stage already recorded its own terminal status; keep it.
  }
}

// The envelope is projected from the inspected runtime after every preflight
// file has been bound to the reviewed HEAD bytes. It carries routes, bindings
// and pins only: never keys, credentials or runtime environment dumps.
export const preflightEnvelopeKeys = [
  "access",
  "browserId",
  "candidateRevision",
  "config",
  "forkRevision",
  "schemaVersion",
  "sandboxRevision",
].sort((a, b) => Number(a > b) - Number(a < b));

export function preflightEnvelope({
  access,
  browserId,
  config,
  candidateRevision,
}) {
  const envelope = {
    schemaVersion: preflightSchemaVersion,
    access,
    browserId,
    config,
    candidateRevision,
    forkRevision,
    sandboxRevision,
  };
  assert.deepEqual(
    Object.keys(envelope).sort((a, b) => Number(a > b) - Number(a < b)),
    preflightEnvelopeKeys,
    "preflight envelope key set is fixed",
  );
  const encoded = Buffer.from(JSON.stringify(envelope)).toString("base64url");
  assert.ok(encoded.length < 4096, "preflight envelope must stay bounded");
  return encoded;
}

// In-container consumer. Runs inside the AiaB browser container before any
// browser or scenario work, mirroring the reviewed departure consumer's
// identity, trust and egress controls, minus every departure guard. The
// departure envelope must be absent: the preflight never consumes it.
export function consumeRunnerPreflight(env = process.env) {
  assert.ok(
    !env.OUTGOING_MOOVER_DISPATCH,
    "the departure envelope must not be present in a preflight runner",
  );
  const encoded = env.OUTGOING_MOOVER_PREFLIGHT;
  assert.ok(encoded && encoded.length < 4096);
  const plan = JSON.parse(Buffer.from(encoded, "base64url").toString());
  assert.deepEqual(
    Object.keys(plan).sort((a, b) => Number(a > b) - Number(a < b)),
    preflightEnvelopeKeys,
    "preflight envelope key set is fixed",
  );
  assert.equal(plan.schemaVersion, preflightSchemaVersion);
  assertDepartureProject(plan.access?.project);
  assert.deepEqual(plan.access, {
    schemaVersion: preflightSchemaVersion,
    project: plan.access.project,
    ...expectedRoutes,
  });
  assert.equal(plan.forkRevision, forkRevision);
  assert.equal(plan.sandboxRevision, sandboxRevision);
  assert.match(plan.candidateRevision, /^[a-f0-9]{40}$/);
  assert.match(plan.browserId, /^[a-f0-9]{64}$/);
  assert.equal(
    readFileSync("/etc/hostname", "utf8").trim(),
    plan.browserId.slice(0, 12),
  );
  assert.equal(env.SERVICE_CONFIG_PATH, "/config/config.json");
  assert.equal(sha256(readFileSync("/config/config.json")), plan.config);
  assert.equal(env.NODE_EXTRA_CA_CERTS, "/ca/root.crt");
  assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
  const routes = (file) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/));
  assert.ok(
    !routes("/proc/net/route")
      .slice(1)
      .some((row) => row[1] === "00000000"),
  );
  assert.ok(
    !routes("/proc/net/ipv6_route").some(
      (row) =>
        row[0] === "0".repeat(32) && row[1] === "00" && row.at(-1) !== "lo",
    ),
  );
  return plan;
}

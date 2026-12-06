import assert from "node:assert/strict";
import { test } from "node:test";
import {
  forkRevision,
  routes as expectedRoutes,
  sandboxRevision,
} from "./outgoing-moover-gate.mjs";
import { consumeRunnerDeparture } from "./run-outgoing-moover.mjs";
import {
  consumeRunnerPreflight,
  createPreflightLedger,
  evaluatePreflightReceipts,
  isPreflightReceiptLine,
  isStepToken,
  parseFailedStepPair,
  parsePreflightReceiptLine,
  preflightCountNames,
  preflightEnvelope,
  preflightPatterns,
  preflightStages,
  preflightStatuses,
  preflightVariants,
  serializePreflightReceipt,
  validatePreflightReceiptSet,
} from "./outgoing-moover-preflight.mjs";

const project = "hypercerts-entryway-tech690-departure-abcdefghijkl";
const digest = (letter) => letter.repeat(64);
const candidateRevision = "c".repeat(40);
const line = (text) => `outgoing-preflight ${text}`;

function projectedAccess() {
  return { schemaVersion: 1, project, ...expectedRoutes };
}

function envelopeFor(access = projectedAccess()) {
  return preflightEnvelope({
    access,
    browserId: digest("b"),
    config: digest("1"),
    candidateRevision,
  });
}

const stagesOf = (variant) => preflightPatterns[variant].stages;
// The launcher relays only lines that parse, so a dropped line is absent.
const parsed = (lines) => lines.map(parsePreflightReceiptLine).filter(Boolean);
const recordedCounts = (ledger) =>
  ledger.receiptLines().filter((text) => text.startsWith(line("count=")));

// The clean count vector of each variant, taken from plan 012 section 1
// (main: three loads with a session).
const cleanCounts = {
  main: {
    "par-requests": 2,
    "par-responded": 2,
    "par-201": 1,
    "par-400": 1,
    "code-grants": 1,
    "refresh-grants": 1,
    "token-nonce-challenges": 1,
    "pds-nonce-challenges": 2,
    "loads-with-session": 3,
    "plc-reads": 2,
    "spaces-managed-posts": 3,
    "spaces-managed-reads": 3,
    "spaces-target-posts": 1,
    "foreign-attempts": 4,
    "foreign-responded": 0,
    "move-writes": 0,
    "unexpected-writes": 0,
    "plc-other": 0,
    "xrpc-unlisted": 0,
  },
  control: {
    "par-requests": 0,
    "code-grants": 0,
    "production-resolver-attempts": 0,
    "production-directory-attempts": 0,
    "sandbox-plc-reads-from-fork": 0,
    "foreign-responded": 0,
    "move-writes": 0,
    "unexpected-writes": 0,
    "plc-other": 0,
    "xrpc-unlisted": 0,
  },
};

// One run's receipt lines for a variant: every stage `passed` unless the
// caller overrides it, and the clean counts unless the caller overrides them.
function runLines(variant, { status = {}, counts = {} } = {}) {
  const ledger = createPreflightLedger({ variant });
  for (const stage of stagesOf(variant))
    ledger.mark(stage, status[stage] ?? "passed");
  const merged = { ...cleanCounts[variant], ...counts };
  for (const [name, n] of Object.entries(merged))
    if (n !== undefined) ledger.count(name, n);
  return ledger.receiptLines();
}
const judge = (variant, lines, runnerExit = 0) =>
  evaluatePreflightReceipts(parsed(lines), { variant, runnerExit });

test("preflight envelope is bounded, key-fixed and never the departure envelope", () => {
  const encoded = envelopeFor();
  assert.ok(encoded.length < 4096);
  const plan = JSON.parse(Buffer.from(encoded, "base64url").toString());
  assert.deepEqual(Object.keys(plan).sort(), [
    "access",
    "browserId",
    "candidateRevision",
    "config",
    "forkRevision",
    "sandboxRevision",
    "schemaVersion",
  ]);
  assert.equal(plan.access.project, project);
  assert.ok(!JSON.stringify(plan).includes("rotationKey"));
  assert.ok(!JSON.stringify(plan).includes("jwt"));
  // Every case names the check that must refuse it. An unmutated envelope
  // gets past each of these checks and fails only at the host identity check,
  // so a matcher that names another check cannot be satisfied by that failure.
  assert.throws(
    () => consumeRunnerPreflight({}),
    /encoded && encoded\.length < 4096/,
  );
  assert.throws(
    () =>
      consumeRunnerPreflight({
        OUTGOING_MOOVER_PREFLIGHT: encoded,
        OUTGOING_MOOVER_DISPATCH: Buffer.from("{}").toString("base64url"),
      }),
    /departure envelope must not be present/,
  );
  assert.throws(
    () => consumeRunnerPreflight({ OUTGOING_MOOVER_PREFLIGHT: encoded }),
    (error) =>
      error.operator === "strictEqual" &&
      error.expected === digest("b").slice(0, 12),
    "an unmutated envelope must reach the host identity check",
  );
  const refusedBy = (actual, expected) => (error) =>
    error.operator === "strictEqual" &&
    error.actual === actual &&
    error.expected === expected;
  for (const [name, mutate, matcher] of [
    [
      "extra key",
      (candidate) => {
        candidate.destinationRotationKey = digest("9");
      },
      /key set is fixed/,
    ],
    [
      "access routes",
      (candidate) => {
        candidate.access.entrywayUrl = "https://elsewhere.example";
      },
      (error) =>
        error.operator === "deepStrictEqual" &&
        error.actual.entrywayUrl === "https://elsewhere.example",
    ],
    [
      "schema version",
      (candidate) => {
        candidate.schemaVersion = 2;
      },
      refusedBy(2, 1),
    ],
    [
      "candidate revision",
      (candidate) => {
        candidate.candidateRevision = "short";
      },
      (error) => error.operator === "match" && error.actual === "short",
    ],
    [
      "browser id",
      (candidate) => {
        candidate.browserId = "not-hex";
      },
      (error) => error.operator === "match" && error.actual === "not-hex",
    ],
    [
      "fork revision",
      (candidate) => {
        candidate.forkRevision = "old-fork";
      },
      refusedBy("old-fork", forkRevision),
    ],
    [
      "sandbox revision",
      (candidate) => {
        candidate.sandboxRevision = "old-aiab";
      },
      refusedBy("old-aiab", sandboxRevision),
    ],
  ]) {
    const candidate = JSON.parse(Buffer.from(encoded, "base64url").toString());
    mutate(candidate);
    const reencoded = Buffer.from(JSON.stringify(candidate)).toString(
      "base64url",
    );
    assert.throws(
      () => consumeRunnerPreflight({ OUTGOING_MOOVER_PREFLIGHT: reencoded }),
      matcher,
      `envelope mutation must be refused by its own check: ${name}`,
    );
  }
});

test("the departure consumer still requires its own envelope on the host", () => {
  // The departure consumer still requires its own envelope; the preflight
  // consumer rejects its presence outright (covered above). This keeps the
  // old launcher contract unchanged while the seam imports stay separate.
  assert.throws(() => consumeRunnerDeparture());
});

test("each variant's pattern is closed data over the shared vocabulary", () => {
  assert.deepEqual(preflightVariants, ["main", "control"]);
  assert.deepEqual(stagesOf("main"), [
    "strict-local-services",
    "fixture-signup",
    "public-identity-baseline",
    "fork-oauth-signin",
    "wizard-presign-staging",
    "canonical-head-unchanged",
    "fork-resume",
    "natural-token-refresh",
  ]);
  assert.deepEqual(stagesOf("control"), [
    "strict-local-services",
    "fixture-signup",
    "public-identity-baseline",
    "control-resolver-refused",
    "control-directory-refused",
    "canonical-head-unchanged",
  ]);
  assert.equal(preflightPatterns.main.verdict, "a0-main-pass");
  assert.equal(preflightPatterns.control.verdict, "a0-control-pass");
  for (const variant of preflightVariants) {
    // Every stage a pattern names is in the vocabulary, in vocabulary order,
    // so a ledger's report order is the same for every reader.
    const order = stagesOf(variant).map((stage) =>
      preflightStages.indexOf(stage),
    );
    assert.ok(order.every((index) => index >= 0));
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    for (const rule of preflightPatterns[variant].counts) {
      assert.ok(preflightCountNames.includes(rule.name), rule.name);
      assert.ok(["eq", "le", "ge"].includes(rule.op));
      assert.ok((rule.value === undefined) !== (rule.of === undefined));
    }
    assert.ok(
      preflightPatterns[variant].counts.every(
        ({ name }) => !preflightPatterns[variant].informational.includes(name),
      ),
    );
  }
  assert.throws(() => createPreflightLedger({ variant: "departure" }));
  assert.throws(() => validatePreflightReceiptSet([], "departure"));
  assert.throws(() => evaluatePreflightReceipts([], { variant: "toString" }));
});

test("stage ledger refuses missing stages and never passes blocked, pending or unexercised stages", () => {
  for (const variant of preflightVariants) {
    const required = stagesOf(variant);
    const ledger = createPreflightLedger({ variant });
    assert.deepEqual(ledger.classification(), {
      scope: "diagnostic",
      missing: [...required],
    });
    const statuses = ["unexercised", "pending", "blocked", "failed"];
    required.forEach((stage, index) =>
      ledger.mark(stage, index < statuses.length ? statuses[index] : "passed"),
    );
    assert.deepEqual(ledger.classification(), {
      scope: "diagnostic",
      missing: required.slice(0, statuses.length),
    });
    const complete = createPreflightLedger({ variant });
    for (const stage of required) complete.mark(stage, "passed");
    assert.deepEqual(complete.classification(), {
      scope: "full",
      missing: [],
    });
    assert.ok(
      complete.receiptLines().includes(line("scope=full missing=none")),
    );
    assert.throws(() => complete.mark(required[0], "passed"), /already/);
    assert.throws(() => complete.mark(required[0], "skipped"));
    assert.throws(() => complete.mark("unknown-stage", "passed"));
  }
  assert.ok(preflightStatuses.includes("pending"));
  // A stage of the other variant is not this variant's to mark or step.
  assert.throws(
    () => createPreflightLedger().mark("control-resolver-refused", "passed"),
    /unknown stage/,
  );
  assert.throws(
    () => createPreflightLedger().step("control-resolver-refused", "await-x"),
    /unknown stage/,
  );
  assert.throws(
    () =>
      createPreflightLedger({ variant: "control" }).mark(
        "fork-resume",
        "passed",
      ),
    /unknown stage/,
  );
  // The removed stages are gone from the vocabulary.
  for (const removed of [
    "presign-audit",
    "migration-resume",
    "wrong-directory-control",
  ])
    assert.ok(!preflightStages.includes(removed), removed);

  const gapped = createPreflightLedger();
  for (const stage of stagesOf("main"))
    gapped.mark(stage, stage === "fork-resume" ? "unexercised" : "passed");
  const lines = gapped.receiptLines();
  for (const text of lines) assert.ok(isPreflightReceiptLine(text), text);
  assert.ok(lines.includes(line("stage=fork-resume status=unexercised")));
  assert.ok(lines.includes(line("scope=diagnostic missing=fork-resume")));

  // Hostile and malformed lines are dropped, never relayed.
  for (const hostile of [
    "outgoing-preflight {}",
    "outgoing-preflight token=eyJhbGciOi",
    "outgoing-preflight stage=x status=FAILED",
    "outgoing-preflight stage=x status=passed\nsecond line",
    `outgoing-preflight stage=${"x".repeat(300)} status=passed`,
    "outgoing-preflight stage=token-dump status=passed",
    "outgoing-preflight stage=presign-audit status=passed",
    "outgoing-preflight scope=diagnostic missing=token-dump",
    "outgoing-preflight scope=diagnostic missing=migration-resume",
    "outgoing-preflight status=passed stage=fixture-signup",
    "outgoing-preflight stage=fixture-signup status=passed extra=x",
    "outgoing-preflight scope=diagnostic missing=",
    "outgoing-preflight scope=diagnostic missing=fixture-signup,",
  ]) {
    assert.equal(isPreflightReceiptLine(hostile), false, hostile);
    assert.equal(parsePreflightReceiptLine(hostile), null, hostile);
  }

  // Several failed stages keep every missing stage name, in report order,
  // through the strict parser and the canonical serializer.
  const partial = createPreflightLedger();
  for (const stage of stagesOf("main"))
    partial.mark(
      stage,
      ["fixture-signup", "fork-resume"].includes(stage) ? "failed" : "passed",
    );
  const scopeLine = partial
    .receiptLines()
    .find((text) => text.startsWith(line("scope=")));
  assert.equal(
    scopeLine,
    line("scope=diagnostic missing=fixture-signup,fork-resume"),
  );
  assert.deepEqual(parsePreflightReceiptLine(scopeLine), {
    kind: "scope",
    scope: "diagnostic",
    missing: ["fixture-signup", "fork-resume"],
  });
  for (const canonical of [
    scopeLine,
    line("scope=full missing=none"),
    line("stage=fixture-signup status=failed"),
  ])
    assert.equal(
      serializePreflightReceipt(parsePreflightReceiptLine(canonical)),
      canonical,
    );
});

test("the terminal receipt-set gate refuses empty, partial and contradictory output", () => {
  for (const variant of preflightVariants) {
    const required = stagesOf(variant);
    const stageLine = (stage, status) =>
      line(`stage=${stage} status=${status}`);
    const fullSet = runLines(variant);
    const receiptSet = (lines) =>
      validatePreflightReceiptSet(
        lines.map(parsePreflightReceiptLine).filter(Boolean),
        variant,
      );
    assert.deepEqual(receiptSet(fullSet), {
      complete: true,
      scope: "full",
      missing: [],
    });
    const diagnosticSet = runLines(variant, {
      status: { [required[3]]: "unexercised" },
    });
    assert.deepEqual(receiptSet(diagnosticSet), {
      complete: true,
      scope: "diagnostic",
      missing: [required[3]],
    });
    assert.equal(validatePreflightReceiptSet([], variant).complete, false);
    assert.equal(receiptSet(["runner noise"]).complete, false);
    assert.equal(
      receiptSet([stageLine(required[0], "passed")]).complete,
      false,
    );
    const noScope = fullSet.filter((text) => !text.includes("scope="));
    assert.equal(receiptSet(noScope).complete, false);
    // Each required stage in turn: without its receipt, or contradicting.
    for (const stage of required) {
      assert.equal(
        receiptSet(
          fullSet.filter((text) => text !== stageLine(stage, "passed")),
        ).complete,
        false,
        `missing ${stage}`,
      );
      assert.equal(
        receiptSet(
          fullSet.map((text) =>
            text === stageLine(stage, "passed")
              ? stageLine(stage, "failed")
              : text,
          ),
        ).complete,
        false,
        `contradiction ${stage}`,
      );
    }
    assert.equal(
      receiptSet([...noScope, line(`scope=diagnostic missing=${required[0]}`)])
        .complete,
      false,
    );
    assert.equal(
      receiptSet([
        ...diagnosticSet.filter((text) => !text.includes("scope=")),
        line(`scope=full missing=${required[3]}`),
      ]).complete,
      false,
    );
    assert.equal(
      receiptSet([...noScope, line("scope=diagnostic missing=none")]).complete,
      false,
    );
    assert.equal(
      receiptSet([...fullSet, stageLine(required[0], "passed")]).complete,
      false,
    );
    assert.equal(receiptSet([...fullSet, fullSet.at(-1)]).complete, false);
  }
  // A stage that belongs only to the other variant is refused, not ignored.
  const foreign = [
    ...runLines("main").filter((text) => !text.includes("scope=")),
    line("stage=control-resolver-refused status=passed"),
    line("scope=full missing=none"),
  ];
  assert.deepEqual(
    validatePreflightReceiptSet(foreign.map(parsePreflightReceiptLine), "main"),
    { complete: false, reason: "foreign-stage:control-resolver-refused" },
  );
  assert.equal(
    validatePreflightReceiptSet(parsed(runLines("main")), "control").complete,
    false,
  );
  // A scope receipt that lists a stage the variant does not require.
  assert.equal(
    validatePreflightReceiptSet(
      parsed([
        ...runLines("control").filter((text) => !text.includes("scope=")),
        line("scope=diagnostic missing=fork-resume"),
      ]),
      "control",
    ).complete,
    false,
  );
});

test("the clean vector of each variant earns exactly its verdict token", () => {
  for (const [variant, verdict] of [
    ["main", "a0-main-pass"],
    ["control", "a0-control-pass"],
  ]) {
    const result = judge(variant, runLines(variant));
    assert.deepEqual(
      { verdict: result.verdict, reason: result.reason, scope: result.scope },
      { verdict, reason: "pass", scope: "full" },
    );
  }
  // Informational and relational counts may vary inside the pattern.
  assert.equal(
    judge("main", runLines("main", { counts: { "foreign-attempts": 0 } }))
      .verdict,
    "a0-main-pass",
  );
  assert.equal(
    judge(
      "main",
      runLines("main", { counts: { "foreign-attempts": undefined } }),
    ).verdict,
    "a0-main-pass",
  );
  assert.equal(
    judge(
      "main",
      runLines("main", {
        counts: {
          "token-nonce-challenges": 0,
          "pds-nonce-challenges": 0,
          "plc-reads": 7,
        },
      }),
    ).verdict,
    "a0-main-pass",
  );
  assert.equal(
    judge(
      "main",
      runLines("main", {
        counts: {
          "loads-with-session": 4,
          "spaces-managed-posts": 4,
          "spaces-managed-reads": 4,
          "pds-nonce-challenges": 4,
        },
      }),
    ).verdict,
    "a0-main-pass",
  );
  // Repeating a count line with its own value is not a conflict.
  const lines = runLines("main");
  assert.equal(
    judge("main", [...lines.slice(0, -1), lines.at(-2), lines.at(-1)]).verdict,
    "a0-main-pass",
  );
});

test("every single-field deviation from a pattern is refused with no verdict", () => {
  for (const variant of preflightVariants) {
    const pattern = preflightPatterns[variant];
    // A stage in any non-passed status.
    for (const stage of pattern.stages)
      for (const status of preflightStatuses.filter((s) => s !== "passed")) {
        const lines = runLines(variant, { status: { [stage]: status } });
        const result = judge(variant, lines);
        assert.equal(result.verdict, null, `${variant} ${stage} ${status}`);
        assert.equal(result.scope, "diagnostic");
      }
    // The terminal conditions outside the counts.
    assert.equal(judge(variant, runLines(variant), 1).reason, "runner-exit");
    assert.equal(
      evaluatePreflightReceipts(parsed(runLines(variant)), { variant }).verdict,
      null,
      "a missing runner exit is not a zero exit",
    );
    assert.equal(judge(variant, runLines(variant), 1).verdict, null);
    assert.equal(
      judge(variant, [
        line(`failed-step=${pattern.stages[0]}:await-x`),
        ...runLines(variant),
      ]).reason,
      "failed-step-present",
    );
    assert.equal(
      judge(variant, [
        ...runLines(variant),
        line("count=foreign-attempts n=1x"),
      ]).verdict,
      pattern.verdict,
      "a dropped hostile line changes nothing",
    );
    // Each count rule, deviated by one in every direction it forbids, and
    // with the count absent.
    for (const rule of pattern.counts) {
      const base = cleanCounts[variant];
      const bound = rule.of === undefined ? rule.value : base[rule.of];
      const deviations = [];
      if (rule.op !== "le") deviations.push(bound - 1);
      if (rule.op !== "ge") deviations.push(bound + 1);
      for (const n of deviations.filter((value) => value >= 0)) {
        const result = judge(
          variant,
          runLines(variant, { counts: { [rule.name]: n } }),
        );
        assert.equal(result.verdict, null, `${variant} ${rule.name}=${n}`);
        assert.equal(result.reason, `count-mismatch:${rule.name}`);
      }
      const absent = judge(
        variant,
        runLines(variant, { counts: { [rule.name]: undefined } }),
      );
      assert.equal(absent.verdict, null, `${variant} ${rule.name} absent`);
      assert.equal(absent.reason, `count-missing:${rule.name}`);
    }
    // A count the pattern does not list (and is not informational) is refused.
    const unlisted = preflightCountNames.find(
      (name) =>
        !pattern.counts.some((rule) => rule.name === name) &&
        !pattern.informational.includes(name),
    );
    const extra = judge(
      variant,
      runLines(variant, { counts: { [unlisted]: 0 } }),
    );
    assert.equal(extra.verdict, null);
    assert.equal(extra.reason, `count-unexpected:${unlisted}`);
    // Two lines for one count with different values never settle.
    const conflicting = runLines(variant);
    const second = conflicting.find((text) => text.startsWith(line("count=")));
    const name = second.split(" ")[1].slice("count=".length);
    const other = judge(variant, [
      ...conflicting.slice(0, -1),
      line(`count=${name} n=${Number(second.split("=").at(-1)) + 1}`),
      conflicting.at(-1),
    ]);
    assert.equal(other.reason, `count-conflict:${name}`);
  }
  // The relational rules compare against the load count, not a constant.
  const mismatched = judge(
    "main",
    runLines("main", { counts: { "spaces-managed-posts": 2 } }),
  );
  assert.equal(mismatched.reason, "count-mismatch:spaces-managed-posts");
  const nonceOverLoads = judge(
    "main",
    runLines("main", { counts: { "pds-nonce-challenges": 4 } }),
  );
  assert.equal(nonceOverLoads.reason, "count-mismatch:pds-nonce-challenges");
  // The zero buckets are all required and all zero in both variants.
  for (const bucket of [
    "foreign-responded",
    "move-writes",
    "unexpected-writes",
    "plc-other",
    "xrpc-unlisted",
  ])
    for (const variant of preflightVariants)
      assert.equal(
        judge(variant, runLines(variant, { counts: { [bucket]: 1 } })).verdict,
        null,
        `${variant} ${bucket}`,
      );
  // A run of one variant never earns the other variant's verdict.
  assert.equal(judge("control", runLines("main")).verdict, null);
  assert.equal(judge("main", runLines("control")).verdict, null);
});

test("a failed stage reports only its enumerated sub-step, never payload", () => {
  const ledger = createPreflightLedger();
  ledger.mark("strict-local-services", "passed");
  ledger.mark("fixture-signup", "passed");
  ledger.mark("public-identity-baseline", "passed");
  ledger.step("fork-oauth-signin", "await-issuer-reached");
  ledger.mark("fork-oauth-signin", "failed");
  const lines = ledger.receiptLines();
  assert.deepEqual(lines, [
    line("stage=strict-local-services status=passed"),
    line("stage=fixture-signup status=passed"),
    line("stage=public-identity-baseline status=passed"),
    line("stage=fork-oauth-signin status=failed"),
    // Stages after the failure never ran: reported blocked, so the set of
    // stage receipts stays complete and the launcher can relay the diagnostic.
    line("stage=wizard-presign-staging status=blocked"),
    line("stage=canonical-head-unchanged status=blocked"),
    line("stage=fork-resume status=blocked"),
    line("stage=natural-token-refresh status=blocked"),
    line("failed-step=fork-oauth-signin:await-issuer-reached"),
    line(
      "scope=diagnostic missing=fork-oauth-signin,wizard-presign-staging,canonical-head-unchanged,fork-resume,natural-token-refresh",
    ),
  ]);
  const diagnostic = lines.find((text) => text.includes("failed-step"));
  const parsedStep = parsePreflightReceiptLine(diagnostic);
  assert.deepEqual(parsedStep, {
    kind: "failed-step",
    pairs: ["fork-oauth-signin:await-issuer-reached"],
  });
  assert.equal(serializePreflightReceipt(parsedStep), diagnostic);
  // A passing stage's step is never reported.
  const clean = createPreflightLedger();
  clean.step("fork-oauth-signin", "issuer-reached");
  clean.mark("fork-oauth-signin", "passed");
  assert.ok(!clean.receiptLines().some((text) => text.includes("failed-step")));
});

test("failed-step receipt accepts only stage:step tokens and cannot complete a set", () => {
  for (const hostile of [
    "outgoing-preflight failed-step=fork-oauth-signin:https://x.test/y",
    "outgoing-preflight failed-step=fork-oauth-signin:token=abc",
    "outgoing-preflight failed-step=not-a-stage:issuer-reached",
    "outgoing-preflight failed-step=presign-audit:issuer-reached",
    "outgoing-preflight failed-step=fork-oauth-signin:Issuer Reached",
    "outgoing-preflight failed-step=fork-oauth-signin:issuer-reached extra",
  ])
    assert.equal(parsePreflightReceiptLine(hostile), null, hostile);
  // It is diagnostic only: a set is judged on its stage receipts alone, and
  // two diagnostic lines are never a duplicate stage receipt.
  const diagnostic = parsePreflightReceiptLine(
    line("failed-step=fork-oauth-signin:await-issuer-reached"),
  );
  const stages = stagesOf("main").map((stage) =>
    parsePreflightReceiptLine(
      line(
        `stage=${stage} status=${
          stage === "fork-oauth-signin"
            ? "failed"
            : stage.startsWith("strict") ||
                stage === "fixture-signup" ||
                stage === "public-identity-baseline"
              ? "passed"
              : "unexercised"
        }`,
      ),
    ),
  );
  const scope = parsePreflightReceiptLine(
    line(
      "scope=diagnostic missing=fork-oauth-signin,wizard-presign-staging,canonical-head-unchanged,fork-resume,natural-token-refresh",
    ),
  );
  assert.ok([diagnostic, ...stages, scope].every(Boolean));
  const set = validatePreflightReceiptSet([
    diagnostic,
    diagnostic,
    ...stages,
    scope,
  ]);
  assert.equal(set.complete, true);
  assert.equal(set.scope, "diagnostic");
  // No failed-step receipt can make a verdict.
  assert.equal(
    judge("main", [
      line("failed-step=fork-resume:await-reload"),
      ...runLines("main"),
    ]).verdict,
    null,
  );
  // The serializer refuses an empty pair list instead of emitting a line the
  // parser would silently drop; only one diagnostic line is ever emitted.
  assert.throws(
    () => serializePreflightReceipt({ kind: "failed-step", pairs: [] }),
    assert.AssertionError,
  );
  const ledger = createPreflightLedger();
  ledger.step("fork-oauth-signin", "await-sign-in-form-visible");
  ledger.step("fork-oauth-signin", "await-issuer-reached");
  ledger.mark("fork-oauth-signin", "failed");
  const lines = ledger.receiptLines();
  assert.equal(
    lines.filter((text) => text.startsWith(line("failed-step="))).length,
    1,
  );
  assert.ok(
    lines.includes(line("failed-step=fork-oauth-signin:await-issuer-reached")),
  );
  const other = createPreflightLedger();
  other.step("fork-resume", "await-reload");
  other.mark("fork-resume", "unexercised");
  assert.ok(!other.receiptLines().some((text) => text.includes("failed-step")));
  assert.throws(() => other.step("not-a-stage", "await-x"), /unknown stage/);
  assert.throws(() => other.step("fork-resume", "Await X"), /unknown step/);
  assert.throws(() => other.step("fork-resume", "await-x=y"), /unknown step/);
  assert.equal(isStepToken("await-issuer-reached"), true);
  assert.equal(isStepToken("await-issuer-reached:extra"), false);
  assert.deepEqual(
    parseFailedStepPair("fork-oauth-signin:await-issuer-reached"),
    { stage: "fork-oauth-signin", step: "await-issuer-reached" },
  );
  assert.equal(parseFailedStepPair("fork-oauth-signin:a:b"), null);
});

test("count receipts are a closed diagnostic form: enumerated names, canonical integers, never completing a set", () => {
  assert.deepEqual(preflightCountNames, [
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
  ]);
  for (const name of ["session-401", "spaces-probes"])
    assert.equal(
      parsePreflightReceiptLine(line(`count=${name} n=1`)),
      null,
      `${name} left the vocabulary`,
    );
  // Every enumerated name round-trips with zero and a larger integer.
  for (const name of preflightCountNames)
    for (const n of [0, 3]) {
      const text = line(`count=${name} n=${n}`);
      const receipt = parsePreflightReceiptLine(text);
      assert.deepEqual(receipt, { kind: "count", name, n });
      assert.equal(serializePreflightReceipt(receipt), text);
      assert.equal(isPreflightReceiptLine(text), true);
    }
  for (const hostile of [
    "outgoing-preflight count=par-requests n=-1",
    "outgoing-preflight count=par-requests n=1.5",
    "outgoing-preflight count=par-requests n=01",
    "outgoing-preflight count=par-requests n=+1",
    "outgoing-preflight count=par-requests n=1e3",
    "outgoing-preflight count=par-requests n=0x10",
    "outgoing-preflight count=par-requests n=99999999999999999999",
    "outgoing-preflight count=par-requests n=",
    "outgoing-preflight count=par-requests n=did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    "outgoing-preflight count=par-requests n=https://plc.atmosbox.test/x",
    "outgoing-preflight count=par-requests n=1 status=passed",
    "outgoing-preflight count=par-requests n= 1",
    "outgoing-preflight count=par-requests",
    "outgoing-preflight count= n=1",
    "outgoing-preflight count=token-dump n=1",
    "outgoing-preflight count=Par-Requests n=1",
    "outgoing-preflight count=foreign-attempts n=https://storage.ko-fi.com/",
    "outgoing-preflight count=foreign n=1",
    "outgoing-preflight count=zero-move n=1",
  ]) {
    assert.equal(parsePreflightReceiptLine(hostile), null, hostile);
    assert.equal(isPreflightReceiptLine(hostile), false, hostile);
  }
  for (const receipt of [
    { kind: "count", name: "token-dump", n: 1 },
    { kind: "count", name: "par-201", n: -1 },
    { kind: "count", name: "par-201", n: 1.5 },
    { kind: "count", name: "par-201", n: "1" },
  ])
    assert.throws(
      () => serializePreflightReceipt(receipt),
      assert.AssertionError,
    );
  // Diagnostic only: counts alone never complete a set, never make a
  // complete set incomplete, and a repeated count is not a duplicate stage.
  const counts = preflightCountNames.map((name, n) =>
    parsePreflightReceiptLine(line(`count=${name} n=${n}`)),
  );
  assert.equal(validatePreflightReceiptSet(counts).complete, false);
  const complete = createPreflightLedger();
  for (const stage of stagesOf("main")) complete.mark(stage, "passed");
  const fullSet = parsed(complete.receiptLines());
  assert.deepEqual(
    validatePreflightReceiptSet([...counts, ...fullSet, ...counts]),
    { complete: true, scope: "full", missing: [] },
  );
});

test("the ledger emits each count name at most once and records only enumerated integer counts", () => {
  const ledger = createPreflightLedger();
  ledger.count("plc-reads", 0);
  ledger.count("par-requests", 2);
  // The zero-move check may run more than once in a run; the later, wider
  // observation replaces the earlier count instead of emitting a second line.
  ledger.count("par-requests", 3);
  assert.deepEqual(recordedCounts(ledger), [
    line("count=par-requests n=3"),
    line("count=plc-reads n=0"),
  ]);
  assert.deepEqual(ledger.classification(), {
    scope: "diagnostic",
    missing: [...stagesOf("main")],
  });
  for (const stage of stagesOf("main")) ledger.mark(stage, "passed");
  assert.deepEqual(ledger.receiptLines(), [
    ...stagesOf("main").map((stage) => line(`stage=${stage} status=passed`)),
    line("count=par-requests n=3"),
    line("count=plc-reads n=0"),
    line("scope=full missing=none"),
  ]);
  for (const [name, n] of [
    ["token-dump", 1],
    ["par-201", -1],
    ["par-201", 1.5],
    ["par-201", "1"],
    ["par-201", NaN],
  ])
    assert.throws(
      () => ledger.count(name, n),
      assert.AssertionError,
      `${name} ${n}`,
    );
});

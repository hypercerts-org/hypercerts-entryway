import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCOUNTS,
  ACCOUNT_STAGES,
  AROUND_PROBE_READS,
  BundleManifestError,
  COMPARISON_FIELDS,
  CREDENTIALS,
  GROUPS,
  GROUP_ACCOUNTS,
  LIFETIME_CLASSES,
  NOT_PROBED_REASONS,
  OUTCOMES,
  PROBE_MATRIX,
  RECEIPT_STATEMENTS,
  ReceiptCoverageError,
  ReceiptMergeError,
  ReceiptRowError,
  STAGES,
  TIME_POINTS,
  UnclassifiedResponseError,
  assertBundleManifest,
  bundleManifestViolations,
  cellKey,
  checked,
  classifyOutcome,
  groupCells,
  lifetimeClassFromExp,
  lifetimeClassOf,
  matrixViolations,
  mergeGroupReceipts,
  notProbedRow,
  receiptRow,
  renderReceipt,
  validateGroupReceipt,
  writeReceipt,
} from "./departure-facts.mjs";

const SECRET = "eyJhbGciOiJFUzI1NksifQ.s3cr3t-value.sig_9f8e7d";
const failure = (error, status = 401) => ({ status, body: { error } });
const NOW_MS = Date.UTC(2026, 11, 6, 12, 0, 0);
const jwtWithExp = (exp) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(
    JSON.stringify({ exp, sub: "did:plc:secretsubject" }),
  ).toString("base64url")}.sig_9f8e7d`;

test("each of the six outcome classes is assigned from its own fake", () => {
  const fakes = {
    accepted: { status: 200, body: { ok: true } },
    "refused-auth": failure("AccountDeactivated"),
    "stale-token": failure("ExpiredToken"),
    unavailable: { status: 503, body: "upstream" },
    "repo-not-found": { status: 400, body: { error: "RepoNotFound" } },
    "repo-deactivated": { status: 400, body: { error: "RepoDeactivated" } },
  };
  assert.deepEqual(Object.keys(fakes), [...OUTCOMES]);
  for (const [outcome, response] of Object.entries(fakes))
    assert.equal(classifyOutcome(response).outcome, outcome);
});

test("a spurious 500 is unavailable, whatever its body claims, and a real 401 is not", () => {
  for (const body of [
    { error: "AccountDeactivated" },
    { error: "InvalidToken" },
    "not json",
    null,
  ])
    assert.deepEqual(classifyOutcome({ status: 500, body }), {
      outcome: "unavailable",
      status: 500,
      code: null,
    });
  assert.deepEqual(classifyOutcome(failure("InvalidToken")), {
    outcome: "refused-auth",
    status: 401,
    code: "InvalidToken",
  });
});

test("network failures and timeouts are unavailable", () => {
  assert.equal(classifyOutcome({ networkError: true }).outcome, "unavailable");
  assert.equal(
    classifyOutcome({ status: 504, body: "" }).outcome,
    "unavailable",
  );
});

test("InvalidToken is a stale token only after expiry", () => {
  assert.equal(
    classifyOutcome(failure("InvalidToken")).outcome,
    "refused-auth",
  );
  assert.equal(
    classifyOutcome(failure("InvalidToken"), { afterExpiry: true }).outcome,
    "stale-token",
  );
  assert.equal(
    classifyOutcome(failure("AccountDeactivated"), { afterExpiry: true })
      .outcome,
    "refused-auth",
  );
});

test("OAuth invalid_token follows the InvalidToken expiry rule (DF-3)", () => {
  assert.deepEqual(classifyOutcome(failure("invalid_token")), {
    outcome: "refused-auth",
    status: 401,
    code: "invalid_token",
  });
  assert.deepEqual(
    classifyOutcome(failure("invalid_token"), { afterExpiry: true }),
    { outcome: "stale-token", status: 401, code: "invalid_token" },
  );
});

test("a 400 auth-family refusal is refused-auth before expiry and stale after, with its raw status (DF-2)", () => {
  for (const code of ["InvalidToken", "invalid_token", "invalid_grant"]) {
    assert.deepEqual(classifyOutcome(failure(code, 400)), {
      outcome: "refused-auth",
      status: 400,
      code,
    });
    assert.deepEqual(
      classifyOutcome(failure(code, 400), { afterExpiry: true }),
      { outcome: "stale-token", status: 400, code },
    );
  }
  assert.throws(
    () => classifyOutcome(failure("InvalidRequest", 400)),
    UnclassifiedResponseError,
  );
});

test("F6's importRepo x A expectation is producible from the PDS's 400 scope refusal", () => {
  const f6 = PROBE_MATRIX.find(
    (c) =>
      c.fact === "F6" &&
      c.probe === "com.atproto.repo.importRepo" &&
      c.credential === "A",
  );
  assert.equal(f6.expected, "refused-auth");
  assert.equal(
    classifyOutcome(failure("InvalidToken", 400)).outcome,
    f6.expected,
  );
});

test("repo-deactivated and repo-not-found stay apart from refused-auth", () => {
  assert.equal(
    classifyOutcome({ status: 400, body: '{"error":"RepoDeactivated"}' })
      .outcome,
    "repo-deactivated",
  );
  assert.equal(
    classifyOutcome({ status: 404, body: { error: "RepoNotFound" } }).outcome,
    "repo-not-found",
  );
});

test("malformed bodies never yield a refusal", () => {
  for (const body of [
    undefined,
    null,
    "",
    "<html>",
    "{",
    "[]",
    7,
    { error: 7 },
    { error: "" },
    {},
  ])
    assert.throws(
      () => classifyOutcome({ status: 401, body }),
      UnclassifiedResponseError,
    );
  assert.equal(
    classifyOutcome({ status: 200, body: "<html>" }).outcome,
    "accepted",
  );
});

test("malformed responses and unexpected statuses are not classified", () => {
  for (const response of [
    undefined,
    null,
    {},
    { status: "401" },
    { status: 302, body: { error: "Forbidden" } },
    { status: 100 },
    { status: 400, body: { error: "InvalidRequest" } },
  ])
    assert.throws(() => classifyOutcome(response), UnclassifiedResponseError);
});

test("an unlisted error code is reported as Unlisted, never verbatim", () => {
  const result = classifyOutcome({ status: 401, body: { error: SECRET } });
  assert.deepEqual(result, {
    outcome: "refused-auth",
    status: 401,
    code: "Unlisted",
  });
  assert.ok(!JSON.stringify(result).includes("s3cr3t"));
});

test("the classifier error carries no part of the response", () => {
  try {
    classifyOutcome({ status: 401, body: SECRET });
    assert.fail("expected a throw");
  } catch (error) {
    assert.ok(error instanceof UnclassifiedResponseError);
    assert.ok(!String(error.stack).includes("s3cr3t"));
  }
});

test("the probe matrix is sound and every fact F1 to F9 is present", () => {
  assert.deepEqual(matrixViolations(), []);
  const facts = new Set(PROBE_MATRIX.map((c) => c.fact.split("-")[0]));
  assert.deepEqual([...facts].sort(), [
    "F1",
    "F2",
    "F3",
    "F4",
    "F5",
    "F6",
    "F7",
    "F8",
    "F9",
  ]);
  assert.equal(new Set(PROBE_MATRIX.map(cellKey)).size, PROBE_MATRIX.length);
  for (const c of PROBE_MATRIX) {
    assert.ok(CREDENTIALS.includes(c.credential));
    assert.ok(TIME_POINTS.includes(c.timePoint));
    assert.ok(ACCOUNTS.includes(c.account));
  }
});

test("F2 covers each credential at all three time points, with S accepted after expiry", () => {
  const f2 = PROBE_MATRIX.filter((c) => c.fact === "F2");
  assert.equal(f2.length, (5 + 4) * 3);
  const late = f2.filter((c) => c.timePoint === "t+6m");
  assert.ok(
    late
      .filter((c) => c.credential === "S")
      .every((c) => c.expected === "accepted"),
  );
  assert.ok(
    late
      .filter((c) => c.credential !== "S")
      .every((c) => c.expected === "stale-token"),
  );
  assert.ok(f2.every((c) => c.storeWrite && c.account === "B"));
});

test("F3 runs on its own expendable DID and no store write names the main actor", () => {
  const f3 = PROBE_MATRIX.filter((c) => c.fact === "F3");
  assert.ok(f3.length > 0);
  assert.ok(f3.every((c) => c.account === "W" && c.account !== "A"));
  assert.ok(
    PROBE_MATRIX.filter((c) => c.account === "A").every((c) => !c.storeWrite),
  );
  assert.deepEqual(
    matrixViolations([
      ...PROBE_MATRIX,
      { ...f3[0], account: "A", timePoint: "t+2m" },
    ]).length > 0,
    true,
  );
});

test("the F3 rule stands on its own, apart from the store-write rule", () => {
  const f3 = PROBE_MATRIX.find((c) => c.fact === "F3");
  const problems = matrixViolations([
    { ...f3, account: "A", group: "A", storeWrite: false },
  ]);
  assert.deepEqual(problems, [
    `F3 on the main actor in ${cellKey({ ...f3, account: "A" })}`,
  ]);
});

test("a status change on B is allowed before B's first probe, never after or as a reactivation", () => {
  const first = PROBE_MATRIX.findIndex((c) => c.account === "B");
  assert.equal(PROBE_MATRIX[first].statusChange, true);
  assert.equal(PROBE_MATRIX[first].fact, "F4-iv");
  const probe = PROBE_MATRIX.find((c) => c.fact === "F2");
  const status = PROBE_MATRIX[first];
  assert.deepEqual(matrixViolations([status, probe]), []);
  assert.ok(
    matrixViolations([probe, status]).some((p) => p.startsWith("B used")),
  );
  assert.ok(
    matrixViolations([
      {
        ...status,
        probe: "com.atproto.server.activateAccount",
        timePoint: "t+2m",
      },
    ]).some((p) => p.startsWith("B reactivated")),
  );
  assert.ok(
    PROBE_MATRIX.filter((c) => c.account === "B").every(
      (c) => !c.probe.endsWith(".activateAccount"),
    ),
  );
});

test("F6's activation leg runs on the control account C and never on B", () => {
  const leg = PROBE_MATRIX.filter(
    (c) => c.fact === "F6" && c.probe === "com.atproto.repo.createRecord",
  );
  assert.equal(leg.length, 1);
  assert.equal(leg[0].account, "C");
  assert.ok(!PROBE_MATRIX.some((c) => c.account === "T"));
});

test("matrix rules reject a duplicate cell, a Space write and B reuse", () => {
  const sample = PROBE_MATRIX.find((c) => c.fact === "F2");
  assert.ok(
    matrixViolations([sample, sample]).some((p) => p.startsWith("duplicate")),
  );
  assert.ok(
    matrixViolations([
      { ...sample, probe: "com.atproto.space.importRepo" },
    ]).some((p) => p.startsWith("Space call")),
  );
  assert.ok(
    matrixViolations([{ ...sample, storeWrite: false }]).some((p) =>
      p.startsWith("B used"),
    ),
  );
});

test("the before and after reads are the three reads of decision D-3", () => {
  assert.deepEqual(
    [...AROUND_PROBE_READS].map((nsid) => nsid.split(".").pop()),
    ["getLatestCommit", "listMissingBlobs", "checkAccountStatus"],
  );
});

test("a receipt carries fixed tokens only, with the lifetime class", () => {
  const cellF1 = PROBE_MATRIX.find(
    (c) => c.fact === "F1" && c.timePoint === "t0",
  );
  const row = receiptRow(
    cellF1,
    classifyOutcome({
      status: 401,
      body: { error: "AccountDeactivated", message: SECRET },
    }),
    "over-2m",
  );
  const text = renderReceipt([row]);
  assert.match(
    text,
    /\| F1 \| A \| com\.atproto\.repo\.createRecord \| retained-pds \| L-old \| t0 \| A \| over-2m \| refused-auth \| - \| AccountDeactivated \| 401 \| - \|/,
  );
  assert.match(text, /not a MOOver run/);
  assert.match(text, /No TECH-690 acceptance item/);
  assert.ok(!text.includes("s3cr3t"));
});

const goodRow = {
  fact: "F1",
  group: "A",
  comparison: null,
  nonceChallenge: "not-applicable",
  probe: "com.atproto.repo.createRecord",
  origin: "retained-pds",
  credential: "L-old",
  timePoint: "t0",
  account: "A",
  lifetime: "over-2m",
  outcome: "refused-auth",
  reason: null,
  code: "ExpiredToken",
  status: 401,
};
const notProbedExample = {
  ...goodRow,
  lifetime: "expired",
  outcome: "not-probed",
  reason: "token-expired-before-send",
  code: null,
  status: null,
};

test("the receipt writer refuses any value that is not a fixed token", () => {
  renderReceipt([goodRow]);
  for (const [field, value] of [
    ["code", SECRET],
    ["credential", SECRET],
    ["outcome", "accepted-ish"],
    ["status", "401 " + SECRET],
    ["fact", "F1\n| injected"],
    ["timePoint", "t+9m"],
    ["account", SECRET],
    ["probe", SECRET],
    ["origin", SECRET],
    ["lifetime", SECRET],
    ["lifetime", "over-2m\n| injected"],
    ["reason", SECRET],
    ["group", SECRET],
    ["group", "X"],
    ["comparison", SECRET],
    ["comparison", { signing: SECRET }],
    ["nonceChallenge", SECRET],
    ["nonceChallenge", "DPoP-Nonce: " + SECRET],
    ["nonceChallenge", true],
    ["nonceChallenge", undefined],
  ]) {
    assert.throws(
      () => renderReceipt([{ ...goodRow, [field]: value }]),
      (error) =>
        error instanceof ReceiptRowError &&
        error.message.includes(field) &&
        !error.message.includes("s3cr3t"),
    );
  }
});

test("lifetime class is derived from exp and the token is never kept (DF-1)", () => {
  const nowS = NOW_MS / 1000;
  assert.equal(lifetimeClassFromExp(nowS + 300, NOW_MS), "over-2m");
  assert.equal(lifetimeClassFromExp(nowS + 120, NOW_MS), "within-2m");
  assert.equal(lifetimeClassFromExp(nowS + 1, NOW_MS), "within-2m");
  assert.equal(lifetimeClassFromExp(nowS, NOW_MS), "expired");
  assert.equal(lifetimeClassFromExp(nowS - 60, NOW_MS), "expired");
  assert.equal(lifetimeClassFromExp(undefined, NOW_MS), "unknown");
  const token = jwtWithExp(nowS + 300);
  assert.equal(lifetimeClassOf(token, NOW_MS), "over-2m");
  assert.equal(lifetimeClassOf(jwtWithExp(nowS - 1), NOW_MS), "expired");
  for (const bad of [SECRET, "", null, undefined, "a.b.c", "x"])
    assert.equal(lifetimeClassOf(bad, NOW_MS), "unknown");
  for (const value of LIFETIME_CLASSES)
    assert.ok(!value.includes("."), "a class is never token-shaped");
  const row = receiptRow(
    PROBE_MATRIX[0],
    { outcome: "accepted", status: 200, code: null },
    lifetimeClassOf(token, NOW_MS),
  );
  assert.ok(!renderReceipt([row]).includes(token.split(".")[1]));
});

test("a not-probed cell is written with a fixed reason, and secrets in either new field are refused", () => {
  const cellF2 = PROBE_MATRIX.find(
    (c) => c.fact === "F2" && c.timePoint === "t+6m",
  );
  const row = notProbedRow(cellF2, "token-expired-before-send", "expired");
  const text = renderReceipt([row]);
  assert.match(text, /\| not-probed \| token-expired-before-send \| - \| - \|/);
  assert.ok(NOT_PROBED_REASONS.includes(row.reason));
  assert.throws(
    () => renderReceipt([notProbedRow(cellF2, SECRET, "expired")]),
    (error) =>
      error instanceof ReceiptRowError && !error.message.includes("s3cr3t"),
  );
  assert.throws(
    () => renderReceipt([notProbedRow(cellF2, "stage-failed", SECRET)]),
    (error) =>
      error instanceof ReceiptRowError &&
      error.message.includes("lifetime") &&
      !error.message.includes("s3cr3t"),
  );
  for (const bad of [
    { ...notProbedExample, reason: null },
    { ...notProbedExample, code: "ExpiredToken" },
    { ...notProbedExample, status: 401 },
    { ...goodRow, reason: "stage-failed" },
  ])
    assert.throws(() => renderReceipt([bad]), ReceiptRowError);
});

test("a matrix cell is never omitted from a receipt: not-probed rows account for it", () => {
  const small = PROBE_MATRIX.slice(0, 2);
  const probed = receiptRow(
    small[0],
    { outcome: "refused-auth", status: 401, code: "ExpiredToken" },
    "over-2m",
  );
  assert.throws(
    () => renderReceipt([probed], { matrix: small }),
    (error) =>
      error instanceof ReceiptCoverageError &&
      /omits 1 matrix cell/.test(error.message),
  );
  const text = renderReceipt(
    [probed, notProbedRow(small[1], "precondition-unmet")],
    { matrix: small },
  );
  assert.match(text, /not-probed \| precondition-unmet/);
  const dir = mkdtempSync(join(tmpdir(), "departure-facts-"));
  try {
    const path = join(dir, "r.md");
    writeReceipt(path, [probed, notProbedRow(small[1], "stage-failed")], {
      matrix: small,
    });
    assert.match(readFileSync(path, "utf8"), /not-probed \| stage-failed/);
    assert.throws(
      () => writeReceipt(join(dir, "o.md"), [probed], { matrix: small }),
      ReceiptCoverageError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeReceipt persists the rendered text", () => {
  const dir = mkdtempSync(join(tmpdir(), "departure-facts-"));
  try {
    const row = receiptRow(
      PROBE_MATRIX[0],
      { outcome: "accepted", status: 200, code: null },
      "over-2m",
    );
    const path = join(dir, "nested", "receipt.md");
    writeReceipt(path, [row]);
    assert.equal(readFileSync(path, "utf8"), renderReceipt([row]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checked returns the result and logs a fixed passed line", async () => {
  const lines = [];
  assert.equal(
    await checked(
      "create-b",
      async () => 7,
      (l) => lines.push(l),
    ),
    7,
  );
  assert.deepEqual(lines, ["departure-facts stage=create-b status=passed"]);
});

test("checked never echoes the error, its cause or a secret-looking value", async () => {
  const lines = [];
  const original = new Error(`body ${SECRET}`, { cause: new Error(SECRET) });
  await assert.rejects(
    checked(
      "probe-f1",
      () => Promise.reject(original),
      (l) => lines.push(l),
    ),
    (error) => {
      assert.equal(
        error.message,
        "departure-facts stage=probe-f1 status=failed",
      );
      assert.equal(error.cause, undefined);
      assert.ok(!String(error.stack).includes("s3cr3t"));
      return true;
    },
  );
  assert.deepEqual(lines, []);
  const named = [];
  await checked(
    SECRET,
    async () => 1,
    (l) => named.push(l),
  );
  assert.deepEqual(named, [
    "departure-facts stage=invalid-stage-name status=passed",
  ]);
  await assert.rejects(
    checked("x", () => {
      throw SECRET;
    }),
    (error) => !String(error.message).includes("s3cr3t"),
  );
});

// --- B0-U1b: groups, F4 t+6, merge, stages, manifest, statements -----------------

const cellsOf = (group) => PROBE_MATRIX.filter((c) => c.group === group);
const SUCCESS = { outcome: "accepted", status: 200, code: null };
const rowsFor = (cells) =>
  cells.map((c) => receiptRow(c, { ...SUCCESS }, "over-2m"));
const legReceipts = () =>
  Object.fromEntries(GROUPS.map((g) => [g, rowsFor(cellsOf(g))]));

test("every cell carries a group, the groups split the matrix as planned, and build runs first", () => {
  assert.deepEqual(
    GROUPS.map((g) => cellsOf(g).length),
    [4, 36, 31, 8],
  );
  assert.equal(PROBE_MATRIX.length, 79);
  assert.ok(PROBE_MATRIX.every((c) => GROUPS.includes(c.group)));
  assert.deepEqual(
    cellsOf("build").map((c) => c.fact),
    ["F7", "F7", "F7", "F9"],
  );
  assert.deepEqual(
    PROBE_MATRIX.slice(0, 4).map((c) => c.group),
    ["build", "build", "build", "build"],
  );
  for (const g of GROUPS)
    assert.ok(cellsOf(g).every((c) => GROUP_ACCOUNTS[g].includes(c.account)));
  assert.deepEqual(groupCells("B"), cellsOf("B"));
});

test("a cell whose account is not in its group is a violation", () => {
  const a = cellsOf("A")[0];
  const x = cellsOf("X")[0];
  assert.deepEqual(matrixViolations([{ ...a, group: "B" }]), [
    `account outside its group in ${cellKey(a)}`,
  ]);
  assert.ok(
    matrixViolations([{ ...x, group: "A" }]).some((p) =>
      p.startsWith("account outside its group"),
    ),
  );
  for (const group of ["Z", undefined])
    assert.ok(
      matrixViolations([{ ...a, group }]).some((p) =>
        p.startsWith("unknown group"),
      ),
    );
});

test("the activateAccount rule governs matrix cells only: every such cell is in build, and C's activation is a runner transition, not a cell (D-2d)", () => {
  const activations = PROBE_MATRIX.filter((c) =>
    c.probe.endsWith(".activateAccount"),
  );
  assert.ok(activations.length > 0);
  for (const c of activations) {
    assert.equal(c.group, "build");
    assert.equal(c.fact, "F7");
  }
  assert.ok(
    !PROBE_MATRIX.some(
      (c) =>
        c.fact === "F6" &&
        c.account === "C" &&
        c.probe.endsWith(".activateAccount"),
    ),
  );
  const f7 = PROBE_MATRIX.filter((c) => c.fact === "F7");
  assert.equal(f7.length, 3);
  for (const cellF7 of f7) {
    assert.equal(cellF7.group, "build");
    for (const group of ["A", "B", "X"])
      assert.ok(
        matrixViolations([{ ...cellF7, group }]).some((p) =>
          p.startsWith("activateAccount outside the build group"),
        ),
      );
  }
});

test("build cells precede every leg cell and change no state", () => {
  const [first] = cellsOf("build");
  const leg = cellsOf("A")[0];
  assert.deepEqual(matrixViolations([first, leg]), []);
  assert.ok(
    matrixViolations([leg, first]).some((p) =>
      p.startsWith("build cell after a leg cell"),
    ),
  );
  assert.ok(
    matrixViolations([{ ...first, statusChange: true }]).some((p) =>
      p.startsWith("build cell that changes state"),
    ),
  );
  assert.ok(
    matrixViolations([{ ...first, storeWrite: true }]).some((p) =>
      p.startsWith("build cell that changes state"),
    ),
  );
});

test("F4 (ii) and (iii) are repeated at t+6m with a fresh credential, expected as at t0", () => {
  for (const [fact, credential] of [
    ["F4-ii", "O"],
    ["F4-iii", "L-fresh"],
  ]) {
    const [t0, late] = ["t0", "t+6m"].map((tp) =>
      PROBE_MATRIX.find((c) => c.fact === fact && c.timePoint === tp),
    );
    assert.ok(late, `${fact} at t+6m`);
    assert.equal(late.credential, credential);
    assert.equal(late.group, "X");
    assert.equal(late.expected, "refused-auth");
    assert.equal(late.expected, t0.expected);
    assert.equal(late.origin, t0.origin);
    assert.equal(late.account, t0.account);
  }
});

test("the account-stage table of plan 013a section 1.5 is data covering every account", () => {
  assert.deepEqual(Object.keys(ACCOUNT_STAGES).sort(), [...ACCOUNTS].sort());
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(ACCOUNT_STAGES).map(([a, e]) => [a, e.stage]),
    ),
    {
      A: "departed",
      B: "departed",
      W: "destination-prepared",
      F4ii: "destination-prepared",
      F4iii: "destination-prepared",
      C: "active",
      F4i: "active",
    },
  );
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(ACCOUNT_STAGES).map(([a, e]) => [a, e.transition]),
    ),
    {
      A: "source-deactivation",
      B: "source-deactivation",
      W: "cutover",
      F4ii: "cutover",
      F4iii: "cutover",
      C: "none",
      F4i: "none",
    },
  );
  assert.deepEqual([...STAGES].sort(), [
    "active",
    "departed",
    "destination-prepared",
  ]);
});

test("F8 and F9 (a) rows carry fixed comparison tokens; any other value is refused (D-2b)", () => {
  const f8 = PROBE_MATRIX.find((c) => c.fact === "F8");
  const f9a = PROBE_MATRIX.find(
    (c) => c.fact === "F9" && c.probe.endsWith("getRecommendedDidCredentials"),
  );
  const f9c = PROBE_MATRIX.find(
    (c) => c.fact === "F9" && c.probe.endsWith("listSpaces"),
  );
  const f8Fields = COMPARISON_FIELDS[`F8|${f8.probe}`];
  assert.equal(f8Fields.length, 3);
  const all = (value) => Object.fromEntries(f8Fields.map((f) => [f, value]));
  const f9Comparison = Object.fromEntries(
    COMPARISON_FIELDS[`F9|${f9a.probe}`].map((f, i) => [f, i ? "no" : "yes"]),
  );
  const text = renderReceipt([
    receiptRow(f8, SUCCESS, "over-2m", all("yes")),
    receiptRow(f9a, SUCCESS, "over-2m", f9Comparison),
    receiptRow(f9c, SUCCESS, "over-2m"),
  ]);
  assert.match(text, /signing-key-equals-pre-departure=yes;kem-key-equals/);
  assert.match(text, /canonical-kem-equals-destination-recommendation=yes;/);
  // The default is not-compared; a read that was not accepted may only say so.
  assert.deepEqual(
    receiptRow(f8, SUCCESS, "over-2m").comparison,
    all("not-compared"),
  );
  assert.throws(
    () =>
      renderReceipt([
        receiptRow(
          f8,
          { outcome: "refused-auth", status: 401, code: null },
          "over-2m",
          all("yes"),
        ),
      ]),
    ReceiptRowError,
  );
  const keyLike = "zQ3shKeyLikeValue1234567890abcdefghijklmnop";
  for (const bad of [
    all(SECRET),
    all(keyLike),
    { ...all("yes"), extraKey: "yes" },
    { ...all("yes"), [f8Fields[0]]: SECRET },
    Object.fromEntries(f8Fields.slice(1).map((f) => [f, "yes"])),
    null,
    "yes",
  ])
    assert.throws(
      () => renderReceipt([receiptRow(f8, SUCCESS, "over-2m", bad)]),
      (error) =>
        error instanceof ReceiptRowError &&
        error.message.includes("comparison") &&
        !error.message.includes("s3cr3t") &&
        !error.message.includes("zQ3sh"),
    );
  // A cell with no comparison fields refuses one.
  assert.throws(
    () => renderReceipt([receiptRow(f9c, SUCCESS, "over-2m", all("yes"))]),
    ReceiptRowError,
  );
  assert.ok(
    renderReceipt([notProbedRow(f8, "stage-failed")]).includes(
      "signing-key-equals-pre-departure=not-compared",
    ),
  );
});

test("a per-group receipt validates against that group's cells only", () => {
  const b = cellsOf("B");
  validateGroupReceipt("B", rowsFor(b));
  const mergeError = (pattern) => (error) =>
    error instanceof ReceiptMergeError && pattern.test(error.message);
  assert.throws(
    () => validateGroupReceipt("B", rowsFor(b.slice(1))),
    mergeError(/1 cell\(s\) without a row/),
  );
  assert.throws(
    () => validateGroupReceipt("B", [...rowsFor(b), ...rowsFor(b.slice(0, 2))]),
    mergeError(/2 repeated row/),
  );
  assert.throws(
    () =>
      validateGroupReceipt("B", [
        ...rowsFor(b),
        ...rowsFor(cellsOf("A").slice(0, 1)),
      ]),
    mergeError(/1 row\(s\) of another group/),
  );
  assert.throws(() => validateGroupReceipt("Z", []), ReceiptMergeError);
  const stray = { ...rowsFor(b)[0], timePoint: "t+2m" };
  assert.throws(
    () => validateGroupReceipt("B", [...rowsFor(b), stray]),
    mergeError(/outside the group's cells/),
  );
});

test("the merge accepts the union only when it covers the matrix exactly once", () => {
  const merged = mergeGroupReceipts(legReceipts());
  assert.equal(merged.length, PROBE_MATRIX.length);
  assert.deepEqual(merged.map(cellKey), PROBE_MATRIX.map(cellKey));
  renderReceipt(merged, { matrix: PROBE_MATRIX });

  for (const group of GROUPS) {
    const legs = legReceipts();
    delete legs[group];
    assert.throws(
      () => mergeGroupReceipts(legs),
      (error) =>
        error instanceof ReceiptMergeError &&
        error.message.includes(`group ${group} missing`),
    );
  }
  const dropped = legReceipts();
  dropped.X = dropped.X.slice(1);
  assert.throws(() => mergeGroupReceipts(dropped), /group X: 1 cell/);
  const doubled = legReceipts();
  doubled.A = [...doubled.A, doubled.A[0]];
  assert.throws(() => mergeGroupReceipts(doubled), /group A: 1 repeated/);
  const crossed = legReceipts();
  crossed.build = [...crossed.build, crossed.A[0]];
  assert.throws(
    () => mergeGroupReceipts(crossed),
    /group build: 1 row\(s\) of another group/,
  );
  assert.throws(
    () => mergeGroupReceipts({ ...legReceipts(), extra: [] }),
    /1 unknown group/,
  );
  assert.throws(() => mergeGroupReceipts(undefined), ReceiptMergeError);
  // A secret in a row is refused by row validation, never echoed.
  const secretRow = legReceipts();
  secretRow.B[0] = { ...secretRow.B[0], code: SECRET };
  assert.throws(
    () => mergeGroupReceipts(secretRow),
    (error) =>
      error instanceof ReceiptRowError && !error.message.includes("s3cr3t"),
  );
});

const CID_A = `bafyreia${"a".repeat(44)}`;
const CID_B = `bafyreib${"b".repeat(44)}`;
const digest = (c) => `sha256:${c.repeat(64)}`;
const goodManifest = () => ({
  worktreeHead: "07e0fd3".padEnd(40, "0"),
  project: "entryway-b0-run1",
  aiabPin: "79ece7b",
  capturedAt: "2026-12-06T12:00:00Z",
  images: [
    { name: "pds-reference", class: "reference-pds", id: digest("1") },
    { name: "plc", class: "pulled", id: digest("2") },
    { name: "entryway", class: "local", id: digest("3") },
  ],
  volumes: [
    { name: "cluster1-data", digest: digest("4") },
    { name: "entryway-config", digest: digest("5") },
  ],
  accountStages: Object.fromEntries(
    Object.entries(ACCOUNT_STAGES).map(([a, e]) => [a, e.stage]),
  ),
  dids: Object.fromEntries(
    ACCOUNTS.map((a) => [
      a,
      { plcHeadCid: CID_A, repoCid: CID_B, repoRev: "3labcdefghij2" },
    ]),
  ),
});

test("a manifest marked departure=failed accepts observed stages and nothing else", () => {
  const failed = goodManifest();
  failed.departure = "failed";
  failed.accountStages.B = "destination-prepared";
  assert.deepEqual(bundleManifestViolations(failed), []);
  failed.accountStages.B = "somewhere";
  assert.deepEqual(bundleManifestViolations(failed), [
    "accountStages.B: invalid",
  ]);
  const unmarked = goodManifest();
  unmarked.accountStages.B = "destination-prepared";
  assert.deepEqual(bundleManifestViolations(unmarked), [
    "accountStages.B: invalid",
  ]);
  const odd = goodManifest();
  odd.departure = "ok";
  assert.deepEqual(bundleManifestViolations(odd), [
    "manifest.departure: invalid",
  ]);
});

test("a complete bundle manifest of fixed tokens is accepted", () => {
  assert.deepEqual(bundleManifestViolations(goodManifest()), []);
  assertBundleManifest(goodManifest());
});

test("a manifest that omits any required component is rejected, naming the path only", () => {
  const required = [
    "worktreeHead",
    "project",
    "aiabPin",
    "capturedAt",
    "images",
    "volumes",
    "accountStages",
    "dids",
  ];
  for (const key of required) {
    const manifest = goodManifest();
    delete manifest[key];
    assert.ok(
      bundleManifestViolations(manifest).includes(`manifest.${key}: missing`),
      key,
    );
    assert.throws(() => assertBundleManifest(manifest), BundleManifestError);
  }
  for (const key of ["images", "volumes"]) {
    const manifest = goodManifest();
    manifest[key] = [];
    assert.deepEqual(bundleManifestViolations(manifest), [
      `${key}: missing or empty`,
    ]);
  }
  for (const [list, field] of [
    ["images", "id"],
    ["images", "class"],
    ["images", "name"],
    ["volumes", "digest"],
    ["volumes", "name"],
  ]) {
    const manifest = goodManifest();
    delete manifest[list][0][field];
    assert.ok(
      bundleManifestViolations(manifest).includes(
        `${list}[0].${field}: missing`,
      ),
    );
  }
  for (const account of ACCOUNTS) {
    const noStage = goodManifest();
    delete noStage.accountStages[account];
    assert.ok(
      bundleManifestViolations(noStage).includes(
        `accountStages.${account}: missing`,
      ),
    );
    const noDid = goodManifest();
    delete noDid.dids[account];
    assert.ok(
      bundleManifestViolations(noDid).includes(`dids.${account}: missing`),
    );
    for (const field of ["plcHeadCid", "repoCid", "repoRev"]) {
      const partial = goodManifest();
      delete partial.dids[account][field];
      assert.ok(
        bundleManifestViolations(partial).includes(
          `dids.${account}.${field}: missing`,
        ),
      );
    }
  }
  assert.deepEqual(bundleManifestViolations(null), ["manifest: not an object"]);
  assert.ok(bundleManifestViolations({}).length >= required.length);
});

test("an account stage that differs from the table, or a non-token value, is rejected", () => {
  const wrongStage = goodManifest();
  wrongStage.accountStages.A = "active";
  assert.deepEqual(bundleManifestViolations(wrongStage), [
    "accountStages.A: invalid",
  ]);
  const manifest = goodManifest();
  manifest.worktreeHead = "main";
  manifest.aiabPin = "v0.8";
  manifest.capturedAt = "yesterday";
  manifest.images[0].class = "other";
  manifest.volumes[0].digest = "sha256:abc";
  manifest.dids.A.repoRev = "x";
  manifest.dids.B.plcHeadCid = "Qm123";
  assert.equal(bundleManifestViolations(manifest).length, 7);
  const repeated = goodManifest();
  repeated.volumes.push({ ...repeated.volumes[0] });
  assert.deepEqual(bundleManifestViolations(repeated), [
    "volumes[2]: repeated",
  ]);
});

test("a secret in any manifest value or key never reaches a violation or an error", () => {
  const edits = [
    (m) => (m.project = SECRET),
    (m) => (m.worktreeHead = SECRET),
    (m) => (m.aiabPin = SECRET),
    (m) => (m.capturedAt = SECRET),
    (m) => (m.images[1].name = SECRET),
    (m) => (m.images[1].id = SECRET),
    (m) => (m.volumes[0].name = SECRET),
    (m) => (m.accountStages.A = SECRET),
    (m) => (m.accountStages[SECRET] = "active"),
    (m) => (m.dids.C.repoCid = SECRET),
    (m) => (m.dids[SECRET] = { plcHeadCid: SECRET }),
    (m) => (m[SECRET] = SECRET),
    (m) => (m.password = SECRET),
    (m) => (m.images[0][SECRET] = SECRET),
    (m) => (m.images = SECRET),
    (m) => (m.dids = { A: SECRET }),
    (m) => (m.volumes = [SECRET]),
  ];
  for (const edit of edits) {
    const manifest = goodManifest();
    edit(manifest);
    const problems = bundleManifestViolations(manifest);
    assert.ok(problems.length > 0);
    assert.ok(!JSON.stringify(problems).includes("s3cr3t"));
    assert.ok(!JSON.stringify(problems).includes("password"));
    assert.throws(
      () => assertBundleManifest(manifest),
      (error) =>
        error instanceof BundleManifestError &&
        !error.message.includes("s3cr3t") &&
        !String(error.stack).includes("s3cr3t"),
    );
  }
  // An unexpected field is counted, not named.
  const extra = goodManifest();
  extra.sidecarPassword = "x";
  assert.deepEqual(bundleManifestViolations(extra), [
    "manifest: 1 unexpected field(s)",
  ]);
});

test("receipt statements 9 to 13 are present", () => {
  const joined = RECEIPT_STATEMENTS.join("\n");
  for (const phrase of [
    "every service was stopped, the project's volumes were archived and restored",
    "A tool-driven departure has no such restart",
    "Every credential in this receipt was issued after the restore",
    "remaining-lifetime class",
    "bundle identity is recorded as digest tokens",
    "restore gate result",
    "F8 and F9 (b) were observed on the stock profile only. The staged profile was not run.",
    "F7 was sent before any departure, on an active account that had not departed and had no destination account.",
  ])
    assert.ok(joined.includes(phrase), phrase);
  assert.equal(RECEIPT_STATEMENTS.length, 7);
  assert.match(renderReceipt([]), /staged profile was not run/);
});

test("F5 on A deactivated through the entryway expects the revoked-credential outcomes (GLM D-2b/D-2d condition 1)", () => {
  const f5 = (probe, credential, timePoint) =>
    PROBE_MATRIX.find(
      (c) =>
        c.fact === "F5" &&
        c.account === "A" &&
        c.probe === probe &&
        c.credential === credential &&
        c.timePoint === timePoint,
    );
  for (const tp of ["t0", "t+6m"]) {
    assert.equal(
      f5("com.atproto.server.refreshSession", "R-old", tp).expected,
      "stale-token",
    );
    // Source-predicted; the PDS's propagation of the entryway's 401 is unverified.
    for (const credential of ["L-old", "L-fresh"])
      assert.equal(
        f5("com.atproto.server.getSession", credential, tp).expected,
        tp === "t0" ? "refused-auth" : "stale-token",
      );
  }
  assert.equal(f5("oauth.token.refresh", "O", "t0").expected, "refused-auth");
  assert.equal(f5("oauth.token.refresh", "O", "t+6m").expected, "stale-token");
  // The outcomes are those the classifier produces for the source's responses.
  assert.equal(
    classifyOutcome(failure("ExpiredToken", 400)).outcome,
    "stale-token",
  );
  assert.equal(
    classifyOutcome(failure("invalid_grant", 400)).outcome,
    "refused-auth",
  );
  assert.equal(
    classifyOutcome(failure("invalid_grant", 400), { afterExpiry: true })
      .outcome,
    "stale-token",
  );
});

test("credential R is labelled R-old everywhere, never bare R", () => {
  assert.ok(CREDENTIALS.includes("R-old"));
  assert.ok(!CREDENTIALS.includes("R"));
  assert.ok(PROBE_MATRIX.some((c) => c.credential === "R-old"));
  assert.ok(!PROBE_MATRIX.some((c) => c.credential === "R"));
  const refresh = PROBE_MATRIX.find((c) => c.credential === "R-old");
  const text = renderReceipt([
    receiptRow(
      refresh,
      classifyOutcome(failure("ExpiredToken", 400)),
      "over-2m",
    ),
  ]);
  assert.match(text, / R-old /);
  assert.throws(
    () =>
      renderReceipt([
        {
          ...receiptRow(
            refresh,
            classifyOutcome(failure("ExpiredToken", 400)),
            "over-2m",
          ),
          credential: "R",
        },
      ]),
    ReceiptRowError,
  );
});

test("a row records whether a DPoP nonce challenge was answered, as a fixed token, never the nonce", () => {
  const oauthCell = PROBE_MATRIX.find((c) => c.probe === "oauth.token.refresh");
  const observed = classifyOutcome(failure("invalid_grant", 400));
  for (const token of ["yes", "no", "not-applicable"]) {
    const text = renderReceipt([
      receiptRow(oauthCell, observed, "over-2m", null, token),
    ]);
    assert.match(text, new RegExp(`\\| ${token} \\|\n$`));
  }
  assert.equal(
    receiptRow(oauthCell, observed, "over-2m").nonceChallenge,
    "not-applicable",
  );
  assert.equal(
    notProbedRow(oauthCell, "stage-failed").nonceChallenge,
    "not-applicable",
  );
  assert.throws(
    () =>
      renderReceipt([
        receiptRow(oauthCell, observed, "over-2m", null, "nonce-" + SECRET),
      ]),
    (error) =>
      error instanceof ReceiptRowError &&
      error.message.includes("nonceChallenge") &&
      !error.message.includes("s3cr3t"),
  );
});

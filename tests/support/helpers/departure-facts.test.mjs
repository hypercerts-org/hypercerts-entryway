import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCOUNTS,
  AROUND_PROBE_READS,
  CREDENTIALS,
  LIFETIME_CLASSES,
  NOT_PROBED_REASONS,
  OUTCOMES,
  PROBE_MATRIX,
  ReceiptCoverageError,
  ReceiptRowError,
  TIME_POINTS,
  UnclassifiedResponseError,
  cellKey,
  checked,
  classifyOutcome,
  lifetimeClassFromExp,
  lifetimeClassOf,
  matrixViolations,
  notProbedRow,
  receiptRow,
  renderReceipt,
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
  for (const code of ["InvalidToken", "invalid_token"]) {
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
    { ...f3, account: "A", storeWrite: false },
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
    /\| F1 \| com\.atproto\.repo\.createRecord \| retained-pds \| L-old \| t0 \| A \| over-2m \| refused-auth \| - \| AccountDeactivated \| 401 \|/,
  );
  assert.match(text, /not a MOOver run/);
  assert.match(text, /No TECH-690 acceptance item/);
  assert.ok(!text.includes("s3cr3t"));
});

const goodRow = {
  fact: "F1",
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

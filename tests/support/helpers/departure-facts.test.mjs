import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCOUNTS,
  AROUND_PROBE_READS,
  CREDENTIALS,
  OUTCOMES,
  PROBE_MATRIX,
  ReceiptRowError,
  TIME_POINTS,
  UnclassifiedResponseError,
  cellKey,
  checked,
  classifyOutcome,
  matrixViolations,
  receiptRow,
  renderReceipt,
  writeReceipt,
} from "./departure-facts.mjs";

const SECRET = "eyJhbGciOiJFUzI1NksifQ.s3cr3t-value.sig_9f8e7d";
const failure = (error) => ({ status: 401, body: { error } });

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

test("a receipt carries fixed tokens only", () => {
  const cellF1 = PROBE_MATRIX.find(
    (c) => c.fact === "F1" && c.timePoint === "t0",
  );
  const row = receiptRow(
    cellF1,
    classifyOutcome({
      status: 401,
      body: { error: "AccountDeactivated", message: SECRET },
    }),
  );
  const text = renderReceipt([row]);
  assert.match(
    text,
    /\| F1 \| L-old \| t0 \| A \| refused-auth \| AccountDeactivated \| 401 \|/,
  );
  assert.match(text, /not a MOOver run/);
  assert.match(text, /No TECH-690 acceptance item/);
  assert.ok(!text.includes("s3cr3t"));
});

test("the receipt writer refuses any value that is not a fixed token", () => {
  const good = {
    fact: "F1",
    credential: "L-old",
    timePoint: "t0",
    account: "A",
    outcome: "refused-auth",
    code: "ExpiredToken",
    status: 401,
  };
  renderReceipt([good]);
  for (const [field, value] of [
    ["code", SECRET],
    ["credential", SECRET],
    ["outcome", "accepted-ish"],
    ["status", "401 " + SECRET],
    ["fact", "F1\n| injected"],
    ["timePoint", "t+9m"],
    ["account", SECRET],
  ]) {
    assert.throws(
      () => renderReceipt([{ ...good, [field]: value }]),
      (error) =>
        error instanceof ReceiptRowError &&
        error.message.includes(field) &&
        !error.message.includes("s3cr3t"),
    );
  }
});

test("writeReceipt persists the rendered text", () => {
  const dir = mkdtempSync(join(tmpdir(), "departure-facts-"));
  try {
    const row = receiptRow(PROBE_MATRIX[0], {
      outcome: "accepted",
      status: 200,
      code: null,
    });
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

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import ts from "typescript6";
import {
  enclosingStatement,
  isStepCall,
  walk,
} from "./step-token-analysis.mjs";
import {
  assertLocalDepartureEnvironment,
  departureRunnerLifetimeSeconds,
  forkRevision,
  routes as expectedRoutes,
  sandboxRevision,
  sha256,
} from "./outgoing-moover-gate.mjs";
import {
  accessTokenLifetimeMs,
  controlPreflightFiles,
  createPreflightLedger,
  preflightCountNames,
  preflightFiles,
  preflightSharedFiles,
  preflightPatterns,
  preflightRefreshIdleMs,
  preflightTestTimeoutMs,
} from "./outgoing-moover-preflight.mjs";
import {
  coveredRuntimePaths,
  inspectorCoveredPaths,
  preflightDispatch,
  readPrivatePreparation,
} from "./run-outgoing-moover-preflight.mjs";

// The launcher refuses a hosted or foreign environment (it is exercised in
// the hosted-refusal test below), so every other case here runs in a local
// one, whether or not this suite itself runs under CI.
const hostedKeys = ["CI", "GITHUB_ACTIONS", "DOCKER_HOST"];
const foreignContextKeys = ["DOCKER_CONTEXT", "ENTRYWAY_DOCKER_CONTEXT"];
const clearedKeys = [...hostedKeys, ...foreignContextKeys];
const savedEnvironment = new Map();
before(() => {
  for (const key of clearedKeys) {
    savedEnvironment.set(key, process.env[key]);
    delete process.env[key];
  }
});
after(() => {
  for (const [key, value] of savedEnvironment)
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

const project = "hypercerts-entryway-tech690-departure-abcdefghijkl";
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workingTreeBytes = (path) => readFileSync(join(repoRoot, path));
const digest = (letter) => letter.repeat(64);
const candidateRevision = digest("c");

function projectedAccess() {
  return { schemaVersion: 1, project, ...expectedRoutes };
}

function snapshotFixture({
  revision = candidateRevision,
  startedNow = true,
} = {}) {
  const started = startedNow
    ? new Date().toISOString()
    : new Date(
        Date.now() - (departureRunnerLifetimeSeconds * 1000 - 60_000),
      ).toISOString();
  return {
    project,
    sandbox: `/runtime/${project}`,
    revision,
    sandboxRevision,
    forkRevision,
    network: digest("f"),
    containers: [
      {
        role: "browser",
        id: digest("b"),
        image: `sha256:${digest("a")}`,
        started,
        fingerprint: digest("d"),
      },
    ],
    corefile: digest("e"),
    config: digest("1"),
  };
}

function dispatchSeam({ stdout = "", status = 0 } = {}) {
  const calls = [];
  const dispatch = (envelope, browserId) => {
    calls.push({ envelope, browserId });
    return { stdout, status };
  };
  return { calls, dispatch };
}

function tempSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "preflight-sandbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function inspectSeam(snapshot = snapshotFixture()) {
  const calls = [];
  const inspect = (sandbox, inspectedProject) => {
    calls.push({ sandbox, project: inspectedProject });
    return {
      snapshot,
      browser: snapshot.containers.find(({ role }) => role === "browser").id,
      access: projectedAccess(),
    };
  };
  return { calls, inspect, snapshot };
}

// One dispatch of the reviewed snapshot: every bound file matches, the runner
// is the given `dispatch` seam.
const dispatchReviewed = (t, inspect, dispatch) =>
  preflightDispatch(
    { sandboxPath: tempSandbox(t), project, now: Date.now() },
    {
      inspect: inspect.inspect,
      readPreparation: () => inspect.snapshot,
      revisionFileBytes: () => Buffer.from("bytes"),
      containerFileDigest: () => sha256(Buffer.from("bytes")),
      dispatch,
    },
  );

// Dispatches against runner output that can never complete a receipt set, and
// returns what the launcher printed. The runner ran exactly once, exited with
// `exit` and the receipt set is incomplete.
function relayIncomplete(t, runner, exit) {
  const inspect = inspectSeam();
  const { calls, dispatch } = dispatchSeam(runner);
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  const { runnerExit, receiptsComplete } = dispatchReviewed(
    t,
    inspect,
    dispatch,
  );
  assert.equal(runnerExit, exit);
  assert.equal(receiptsComplete, false);
  assert.equal(calls.length, 1);
  return { logs };
}

test("the launcher fails before dispatch on a missing or stale fingerprint", (t) => {
  const sandbox = tempSandbox(t);
  const inspect = inspectSeam();
  const { calls, dispatch } = dispatchSeam();
  const input = { sandboxPath: sandbox, project };
  const deps = {
    inspect: inspect.inspect,
    readPreparation: () => {
      throw new Error("ENOENT");
    },
    revisionFileBytes: () => Buffer.from("bytes"),
    containerFileDigest: () => digest("0"),
    dispatch,
  };
  assert.throws(
    () => preflightDispatch(input, deps),
    (error) => error.reason === "fingerprint",
  );
  assert.equal(calls.length, 0);
  // Stale fingerprint: present and private, but not the current snapshot.
  const stale = {
    ...deps,
    readPreparation: () => ({ ...inspect.snapshot, config: digest("2") }),
  };
  assert.throws(
    () => preflightDispatch(input, stale),
    (error) => error.reason === "fingerprint",
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(inspect.calls, [
    { sandbox, project },
    { sandbox, project },
  ]);
});

test("the private preparation fingerprint must be a same-owner mode 0600 file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "preflight-fingerprint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandbox = join(dir, project);
  const work = `${sandbox}-preparation`;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const path = join(work, "fingerprint.json");
  const payload = { project, revision: candidateRevision };
  writeFileSync(path, JSON.stringify(payload), { mode: 0o600 });
  assert.deepEqual(readPrivatePreparation(sandbox), payload);
  // Owner-only but the wrong exact mode, and group-readable, are both
  // refused: the contract is exactly 0600, same owner, a regular file.
  chmodSync(path, 0o700);
  assert.throws(() => readPrivatePreparation(sandbox));
  chmodSync(path, 0o640);
  assert.throws(() => readPrivatePreparation(sandbox));
  chmodSync(path, 0o644);
  assert.throws(() => readPrivatePreparation(sandbox));
  rmSync(path);
  // A final symlink is never followed: the O_NOFOLLOW open fails outright
  // even though the target itself is a private 0600 regular file.
  const target = join(work, "fingerprint-target.json");
  writeFileSync(target, JSON.stringify(payload), { mode: 0o600 });
  symlinkSync(target, path);
  assert.throws(() => readPrivatePreparation(sandbox), { code: "ELOOP" });
  rmSync(path);
  rmSync(target);
  assert.throws(() => readPrivatePreparation(sandbox), { code: "ENOENT" });
});

test("the launcher refuses a same-owner 0700 fingerprint with zero dispatch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "preflight-fingerprint-dispatch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandbox = join(dir, project);
  mkdirSync(sandbox, { recursive: true, mode: 0o700 });
  const work = `${sandbox}-preparation`;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  // Same owner, owner-only permissions, but the wrong exact mode: 0700 is
  // not the private 0600 preparation contract.
  const path = join(work, "fingerprint.json");
  writeFileSync(path, "{}", { mode: 0o700 });
  chmodSync(path, 0o700);
  const { calls, dispatch } = dispatchSeam();
  assert.throws(
    () =>
      preflightDispatch(
        { sandboxPath: sandbox, project },
        {
          // readPreparation is deliberately left at its production default:
          // the real reader must enforce 0600 before any dispatch happens.
          inspect: inspectSeam().inspect,
          dispatch,
        },
      ),
    (error) => error.reason === "fingerprint",
  );
  assert.equal(calls.length, 0);
});

test("the launcher fails before dispatch on stale or missing container files", (t) => {
  const inspect = inspectSeam();
  const { calls, dispatch } = dispatchSeam();
  const input = { sandboxPath: tempSandbox(t), project };
  const goodBytes = (revision, path) => Buffer.from(`reviewed ${path}`);
  const base = {
    inspect: inspect.inspect,
    readPreparation: () => inspect.snapshot,
    dispatch,
  };
  const stale = {
    ...base,
    revisionFileBytes: goodBytes,
    containerFileDigest: (browserId, path) =>
      path === preflightFiles[1] ? digest("9") : sha256(goodBytes(null, path)),
  };
  assert.throws(
    () => preflightDispatch(input, stale),
    (error) => error.reason === "files",
  );
  assert.equal(calls.length, 0);
  // An import outside the reviewed runtime closure is refused although every
  // digest matches (the container digest is of the very bytes the revision
  // supplies), so only the launcher's own closure check can refuse it.
  const withImport = (specifier) => {
    const revisionFileBytes = (revision, path) =>
      path === preflightFiles[1]
        ? Buffer.from(`import { leak } from "${specifier}";\n`)
        : goodBytes(revision, path);
    return {
      ...base,
      revisionFileBytes,
      containerFileDigest: (browserId, path) =>
        sha256(revisionFileBytes(null, path)),
    };
  };
  assert.throws(
    () => preflightDispatch(input, withImport("../support/foreign-helper.mjs")),
    (error) => error.reason === "files",
  );
  assert.equal(calls.length, 0);
  // Positive control: the same setup importing a covered path is not refused
  // with reason `files`, so the case above fails for the closure alone.
  const covered = posix.relative(
    posix.dirname(preflightFiles[1]),
    preflightFiles[0],
  );
  try {
    preflightDispatch(
      input,
      withImport(covered.startsWith(".") ? covered : `./${covered}`),
    );
  } catch (error) {
    assert.notEqual(error.reason, "files");
  }
});

test("a runtime the exact inspector rejects is BLOCKED, never relaxed", (t) => {
  const { calls, dispatch } = dispatchSeam();
  const rejected = () => {
    throw new Error("fingerprintRuntime refused");
  };
  assert.throws(
    () =>
      preflightDispatch(
        { sandboxPath: tempSandbox(t), project },
        {
          inspect: rejected,
          readPreparation: () => ({}),
          dispatch,
        },
      ),
    (error) => error.reason === "inspection",
  );
  assert.equal(calls.length, 0);
});

test("the launcher refuses hosted or foreign local environments", (t) => {
  const { calls, dispatch } = dispatchSeam();
  const restore = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, restore);
  });
  process.env.CI = "1";
  assert.throws(
    () =>
      preflightDispatch(
        { sandboxPath: tempSandbox(t), project },
        { inspect: inspectSeam().inspect, dispatch },
      ),
    (error) => error.reason === "environment",
  );
  delete process.env.CI;
  assert.throws(() =>
    assertLocalDepartureEnvironment({ DOCKER_CONTEXT: "default" }),
  );
  assert.equal(calls.length, 0);
});

test("insufficient reviewed runner lifetime refuses before dispatch", (t) => {
  const inspect = inspectSeam(snapshotFixture({ startedNow: false }));
  const { calls, dispatch } = dispatchSeam();
  const now = Date.now();
  assert.throws(
    () =>
      preflightDispatch(
        { sandboxPath: tempSandbox(t), project, now },
        {
          inspect: inspect.inspect,
          readPreparation: () => inspect.snapshot,
          revisionFileBytes: () => Buffer.from("bytes"),
          containerFileDigest: () => sha256(Buffer.from("bytes")),
          dispatch,
        },
      ),
    (error) => error.reason === "lifetime",
  );
  assert.equal(calls.length, 0);
});

test("the lifetime bound reads the clock after inspection, not at entry", (t) => {
  const inspect = inspectSeam();
  const { calls, dispatch } = dispatchSeam();
  const started = Date.parse(
    inspect.snapshot.containers.find(({ role }) => role === "browser").started,
  );
  // Entry sees a fresh runner; the inspection itself runs past the bound.
  const clock = t.mock.method(Date, "now", () => started);
  assert.throws(
    () =>
      preflightDispatch(
        { sandboxPath: tempSandbox(t), project },
        {
          inspect: (...args) => {
            const inspected = inspect.inspect(...args);
            clock.mock.mockImplementation(
              () => started + departureRunnerLifetimeSeconds * 1000,
            );
            return inspected;
          },
          readPreparation: () => inspect.snapshot,
          revisionFileBytes: () => Buffer.from("bytes"),
          containerFileDigest: () => sha256(Buffer.from("bytes")),
          dispatch,
        },
      ),
    (error) => error.reason === "lifetime",
  );
  assert.equal(calls.length, 0);
});

test("a passing review dispatches only the fixed no-move config with the bounded envelope", (t) => {
  const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
  const inspect = inspectSeam(snapshotFixture({ revision: head }));
  // Success requires the complete terminal receipt set: every required stage
  // receipt plus one consistent scope receipt, not a single stage line.
  const ledger = createPreflightLedger();
  for (const stage of preflightPatterns.main.stages)
    ledger.mark(stage, "passed");
  for (const [name, n] of Object.entries(cleanMainCounts))
    ledger.count(name, n);
  const { calls, dispatch } = dispatchSeam({
    stdout: [
      "noise from the runner must be dropped",
      ...ledger.receiptLines(),
    ].join("\n"),
    status: 0,
  });
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  const { runnerExit, receiptsComplete, verdict } = preflightDispatch(
    { sandboxPath: tempSandbox(t), project, now: Date.now() },
    {
      inspect: inspect.inspect,
      readPreparation: () => inspect.snapshot,
      // The candidate is the clean checkout itself: working-tree bytes stand
      // in for the reviewed revision until this slice freezes a commit.
      revisionFileBytes: (revision, path) => workingTreeBytes(path),
      containerFileDigest: (browserId, path) => sha256(workingTreeBytes(path)),
      dispatch,
    },
  );
  assert.equal(runnerExit, 0);
  assert.equal(receiptsComplete, true);
  assert.equal(verdict, "a0-main-pass");
  assert.equal(calls.length, 1);
  const { envelope, browserId } = calls[0];
  assert.equal(browserId, digest("b"));
  assert.ok(envelope.length < 4096);
  const plan = JSON.parse(Buffer.from(envelope, "base64url").toString());
  assert.equal(plan.candidateRevision, head);
  assert.deepEqual(plan.access, projectedAccess());
  assert.ok(!("OUTGOING_MOOVER_DISPATCH" in plan));
  assert.deepEqual(logs, [
    ...ledger.receiptLines(),
    "outgoing-preflight receipt-set=complete",
    "outgoing-preflight runner-exit=0",
    "outgoing-preflight verdict=a0-main-pass",
  ]);
});

test("a failed runner exit propagates and only sanitized receipts survive", (t) => {
  const { logs } = relayIncomplete(
    t,
    {
      stdout: [
        "outgoing-preflight stage=fork-oauth-signin status=failed",
        "raw failure detail with did:plc:aaaaaaaaaaaaaaaaaaaaaaaa and tokens",
      ].join("\n"),
      status: 1,
    },
    1,
  );
  assert.deepEqual(logs, [
    "outgoing-preflight stage=fork-oauth-signin status=failed",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=1",
    "outgoing-preflight verdict=none reason=no-scope-receipt",
  ]);
});

test("the launcher relays only canonical receipts and keeps every missing stage", (t) => {
  const { logs } = relayIncomplete(
    t,
    {
      stdout: [
        "outgoing-preflight stage=fixture-signup status=failed",
        "outgoing-preflight token=abc123",
        "outgoing-preflight stage=token-dump status=passed",
        "outgoing-preflight scope=diagnostic missing=fixture-signup,fork-resume,natural-token-refresh",
      ].join("\n"),
      status: 1,
    },
    1,
  );
  // The comma-separated scope line is re-emitted completely, while the
  // lowercase secret-shaped and unknown-stage lines are dropped. The set is
  // still incomplete: fork-resume and natural-token-refresh lack receipts.
  assert.deepEqual(logs, [
    "outgoing-preflight stage=fixture-signup status=failed",
    "outgoing-preflight scope=diagnostic missing=fixture-signup,fork-resume,natural-token-refresh",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=1",
    "outgoing-preflight verdict=none reason=missing-stage-receipt:strict-local-services",
  ]);
});

test("empty runner output never reads as success even on a zero exit", (t) => {
  const { logs } = relayIncomplete(t, { stdout: "", status: 0 }, 0);
  assert.deepEqual(logs, [
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=0",
    "outgoing-preflight verdict=none reason=no-scope-receipt",
  ]);
});

test("partial runner output on a zero exit fails the receipt-set gate", (t) => {
  const { logs } = relayIncomplete(
    t,
    {
      stdout: "outgoing-preflight stage=strict-local-services status=passed",
      status: 0,
    },
    0,
  );
  assert.deepEqual(logs, [
    "outgoing-preflight stage=strict-local-services status=passed",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=0",
    "outgoing-preflight verdict=none reason=no-scope-receipt",
  ]);
});

test("contradictory runner output on a zero exit fails the receipt-set gate", (t) => {
  const { logs } = relayIncomplete(
    t,
    {
      stdout: [
        "outgoing-preflight stage=fixture-signup status=passed",
        "outgoing-preflight scope=diagnostic missing=fixture-signup",
      ].join("\n"),
      status: 0,
    },
    0,
  );
  assert.deepEqual(logs, [
    "outgoing-preflight stage=fixture-signup status=passed",
    "outgoing-preflight scope=diagnostic missing=fixture-signup",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=0",
    "outgoing-preflight verdict=none reason=missing-stage-receipt:strict-local-services",
  ]);
});

test("the launcher relays count receipts through the shared grammar and they never complete a set", (t) => {
  const inspect = inspectSeam();
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  const { calls, dispatch } = dispatchSeam({
    stdout: [
      "outgoing-preflight stage=fork-oauth-signin status=failed",
      "outgoing-preflight failed-step=fork-oauth-signin:await-par-leg",
      "outgoing-preflight count=par-requests n=2",
      "outgoing-preflight count=par-responded n=2",
      "outgoing-preflight count=par-201 n=0",
      "outgoing-preflight count=par-400 n=2",
      "outgoing-preflight count=par-requests n=-1",
      "outgoing-preflight count=token-dump n=1",
      "outgoing-preflight count=par-400 n=01",
    ].join("\n"),
    status: 1,
  });
  const { runnerExit, receiptsComplete } = dispatchReviewed(
    t,
    inspect,
    dispatch,
  );
  assert.equal(runnerExit, 1);
  assert.equal(receiptsComplete, false);
  assert.equal(calls.length, 1);
  // The enumerated counts are relayed after the failed step they explain,
  // while negative, non-canonical and unknown-name counts are dropped like
  // any other unrecognized runner line.
  assert.deepEqual(logs, [
    "outgoing-preflight stage=fork-oauth-signin status=failed",
    "outgoing-preflight failed-step=fork-oauth-signin:await-par-leg",
    "outgoing-preflight count=par-requests n=2",
    "outgoing-preflight count=par-responded n=2",
    "outgoing-preflight count=par-201 n=0",
    "outgoing-preflight count=par-400 n=2",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=1",
    "outgoing-preflight verdict=none reason=no-scope-receipt",
  ]);
  // Counts alone on a zero exit are relayed and still never a completed run.
  logs.length = 0;
  const onlyCounts = dispatchSeam({
    stdout: "outgoing-preflight count=par-201 n=1",
    status: 0,
  });
  const countsOnly = dispatchReviewed(t, inspect, onlyCounts.dispatch);
  assert.equal(countsOnly.runnerExit, 0);
  assert.equal(countsOnly.receiptsComplete, false);
  assert.deepEqual(logs, [
    "outgoing-preflight count=par-201 n=1",
    "outgoing-preflight receipt-set=incomplete",
    "outgoing-preflight runner-exit=0",
    "outgoing-preflight verdict=none reason=no-scope-receipt",
  ]);
});

// The clean count vector of the main pass pattern (plan 012 section 1.1:
// three document loads with a session).
const cleanMainCounts = {
  "par-requests": 2,
  "par-responded": 2,
  "par-201": 1,
  "par-400": 1,
  "code-grants": 1,
  "refresh-grants": 1,
  "token-nonce-challenges": 1,
  "pds-nonce-challenges": 1,
  "loads-with-session": 3,
  "plc-reads": 2,
  "spaces-managed-posts": 3,
  "spaces-managed-reads": 3,
  "spaces-target-posts": 1,
  "foreign-attempts": 2,
  "foreign-responded": 0,
  "move-writes": 0,
  "unexpected-writes": 0,
  "plc-other": 0,
  "xrpc-unlisted": 0,
};

function runWith(t, stdout, status = 0) {
  const inspect = inspectSeam();
  const { dispatch } = dispatchSeam({ stdout, status });
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  const result = dispatchReviewed(t, inspect, dispatch);
  return { result, logs };
}

function cleanMainOutput(adjust = (counts) => counts) {
  const ledger = createPreflightLedger();
  for (const stage of preflightPatterns.main.stages)
    ledger.mark(stage, "passed");
  for (const [name, n] of Object.entries(adjust({ ...cleanMainCounts })))
    ledger.count(name, n);
  return ledger.receiptLines();
}

test("the launcher prints the verdict token only for a clean main run", (t) => {
  const { result, logs } = runWith(t, cleanMainOutput().join("\n"));
  assert.equal(result.verdict, "a0-main-pass");
  assert.equal(
    logs.filter((text) => text.includes("verdict=")).join("\n"),
    "outgoing-preflight verdict=a0-main-pass",
  );
});

test("a complete receipt set with a count off the pattern prints no verdict", (t) => {
  const { result, logs } = runWith(
    t,
    cleanMainOutput((counts) => ({ ...counts, "refresh-grants": 0 })).join(
      "\n",
    ),
  );
  assert.equal(result.receiptsComplete, true);
  assert.equal(result.verdict, null);
  assert.equal(
    logs.at(-1),
    "outgoing-preflight verdict=none reason=count-mismatch:refresh-grants",
  );
});

test("a clean receipt set on a failing runner exit prints no verdict", (t) => {
  const { result, logs } = runWith(t, cleanMainOutput().join("\n"), 1);
  assert.equal(result.verdict, null);
  assert.equal(
    logs.at(-1),
    "outgoing-preflight verdict=none reason=runner-exit",
  );
});

test("a clean receipt set carrying a failed-step receipt prints no verdict", (t) => {
  const { result, logs } = runWith(
    t,
    [
      "outgoing-preflight failed-step=fork-resume:await-reload",
      ...cleanMainOutput(),
    ].join("\n"),
  );
  assert.equal(result.verdict, null);
  assert.equal(
    logs.at(-1),
    "outgoing-preflight verdict=none reason=failed-step-present",
  );
});

test("a control receipt set is not a main verdict", (t) => {
  const ledger = createPreflightLedger({ variant: "control" });
  for (const stage of preflightPatterns.control.stages)
    ledger.mark(stage, "passed");
  const { result } = runWith(t, ledger.receiptLines().join("\n"));
  assert.equal(result.verdict, null);
});

// ---- Binding: what the container runs is what the launcher binds ----

const read = (path) => readFileSync(join(repoRoot, path), "utf8");
const specPath = "tests/browser/outgoing-moover-preflight.spec.mjs";

test("the launcher's covered list equals the departure inspector's launcher files", () => {
  const source = read("tests/support/run-outgoing-moover.mjs");
  const listed = source
    .slice(source.indexOf("const launcherFiles = ["))
    .match(/const launcherFiles = \[([^\]]*)\]/)[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => JSON.parse(entry));
  assert.deepEqual(inspectorCoveredPaths, listed);
});

test("every file the preflight binds exists and is not also inspector-bound", () => {
  for (const path of preflightFiles) {
    assert.ok(existsSync(join(repoRoot, path)), path);
    assert.ok(!inspectorCoveredPaths.includes(path), path);
  }
  assert.equal(new Set(preflightFiles).size, preflightFiles.length);
});

// The union the launcher covers, as it stood before the departure spec shared
// the five modules: eight preflight files and sixteen inspector files.
const coveredBeforeSharing = [
  "tests/outgoing-moover-preflight.playwright.config.mjs",
  "tests/browser/outgoing-moover-preflight.spec.mjs",
  "tests/support/outgoing-moover-preflight.mjs",
  "tests/support/run-outgoing-moover-preflight.mjs",
  "tests/support/outgoing-moover-fork-surface.mjs",
  "tests/support/outgoing-moover-traffic.mjs",
  "tests/support/outgoing-moover-legs.mjs",
  "tests/support/outgoing-moover-drivers.mjs",
  "tests/outgoing-moover.playwright.config.mjs",
  "tests/browser/outgoing-moover-journey.spec.mjs",
  "tests/support/outgoing-moover-gate.mjs",
  "tests/support/run-outgoing-moover.mjs",
  "tests/support/helpers/outgoing-moover.mjs",
  "tests/support/helpers/outgoing-source.mjs",
  "tests/browser/support/account-navigation.mjs",
  "tests/support/helpers/browser-oauth.mjs",
  "tests/support/browser-trust.sh",
  "tests/support/helpers/incoming-journey.mjs",
  "tests/support/helpers/outward-sandbox.mjs",
  "tests/atmosphere/project-incoming-access.mjs",
  "tests/atmosphere/pds-release.mjs",
  "tests/atmosphere/pds-release.json",
  "tests/support/sandbox-hosts.mjs",
  "tests/support/helpers/mailpit.mjs",
  "package-lock.json",
];

test("sharing five modules with the departure spec adds only the control files and the shared setup module", () => {
  // The control run adds exactly its own config and spec to the covered set;
  // the setup both preflight specs run lives in one shared module.
  assert.deepEqual(
    [...coveredRuntimePaths].sort(),
    [
      ...coveredBeforeSharing,
      "tests/outgoing-moover-control.playwright.config.mjs",
      "tests/browser/outgoing-moover-control.spec.mjs",
      "tests/support/outgoing-moover-preflight-setup.mjs",
    ].sort(),
  );
  assert.equal(preflightSharedFiles.length, 6);
  for (const path of preflightSharedFiles) {
    assert.ok(inspectorCoveredPaths.includes(path), path);
    assert.ok(!preflightFiles.includes(path), path);
  }
});

test("every shared module is still digest-checked before a preflight dispatch", (t) => {
  const inspect = inspectSeam();
  const { calls, dispatch } = dispatchSeam();
  const input = { sandboxPath: tempSandbox(t), project };
  const goodBytes = (revision, path) => Buffer.from(`reviewed ${path}`);
  const checked = [];
  preflightDispatch(input, {
    inspect: inspect.inspect,
    readPreparation: () => inspect.snapshot,
    revisionFileBytes: goodBytes,
    containerFileDigest: (browserId, path) => {
      checked.push(path);
      return sha256(goodBytes(null, path));
    },
    dispatch,
  });
  for (const path of [...preflightFiles, ...preflightSharedFiles])
    assert.ok(checked.includes(path), `${path} was not digest-checked`);
  // A stale shared module refuses the dispatch like any other bound file.
  for (const path of preflightSharedFiles) {
    const before = calls.length;
    assert.throws(
      () =>
        preflightDispatch(input, {
          inspect: inspect.inspect,
          readPreparation: () => inspect.snapshot,
          revisionFileBytes: goodBytes,
          containerFileDigest: (browserId, file) =>
            file === path ? digest("9") : sha256(goodBytes(null, file)),
          dispatch,
        }),
      (error) => error.reason === "files",
    );
    assert.equal(calls.length, before);
  }
});

// Relative imports of one file, static and dynamic, resolved to repo paths.
function relativeImports(path, text) {
  const found = [];
  const pattern = /(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g;
  for (const match of text.matchAll(pattern))
    found.push(posix.normalize(posix.join(dirname(path), match[1])));
  return found;
}

test("the spec's whole import closure is bound by the launcher or the inspector", () => {
  const seen = new Set();
  const configPath = "tests/outgoing-moover-preflight.playwright.config.mjs";
  const queue = [specPath, configPath];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    // Inspector-bound files are checked for being bound, then walked too.
    assert.ok(coveredRuntimePaths.has(path), `unbound runtime file ${path}`);
    if (path.endsWith(".mjs"))
      for (const next of relativeImports(path, read(path))) queue.push(next);
  }
  // Every module the spec reaches directly is one the launcher binds.
  for (const path of [...preflightFiles, ...preflightSharedFiles].filter(
    (file) => file !== configPath,
  ))
    if (!path.includes("run-outgoing")) assert.ok(seen.has(path), path);
});

test("the config dispatches exactly the preflight spec with the bounded timeout", () => {
  const config = read("tests/outgoing-moover-preflight.playwright.config.mjs");
  assert.match(config, /testMatch: "outgoing-moover-preflight\.spec\.mjs"/);
  assert.match(config, /timeout: preflightTestTimeoutMs/);
  assert.match(config, /workers: 1/);
  assert.match(config, /retries: 0/);
});

// ---- Idle derived from the issuer's token lifetime ----

test("the refresh idle is the issuer's token lifetime plus a margin and fits the test timeout", () => {
  const provider = read("src/features/oauth-authorization/provider.mjs");
  assert.match(
    provider,
    /tokenMaxAge: config\.accessTokenMaxAge \?\? 5 \* 60_000,/,
  );
  assert.equal(accessTokenLifetimeMs, 5 * 60_000);
  assert.ok(preflightRefreshIdleMs > accessTokenLifetimeMs);
  assert.ok(preflightRefreshIdleMs < preflightTestTimeoutMs / 2);
  assert.ok(departureRunnerLifetimeSeconds * 1000 - preflightTestTimeoutMs > 0);
});

// ---- Static checks on the spec ----

const specSource = read(specPath);
const specFile = ts.createSourceFile(
  "outgoing-moover-preflight.spec.mjs",
  specSource,
  ts.ScriptTarget.Latest,
  true,
);

// The setup both preflight specs run lives in one shared module (its three
// stages, the observed browser and the public state read), so the static
// checks read it as part of each spec.
const setupPath = "tests/support/outgoing-moover-preflight-setup.mjs";
const setupSource = read(setupPath);
const setupFile = ts.createSourceFile(
  "outgoing-moover-preflight-setup.mjs",
  setupSource,
  ts.ScriptTarget.Latest,
  true,
);

const isRunStageCall = (node) =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "runStage";

// The stage bodies: the function passed as the last argument of runStage.
function stageBodies(source) {
  const bodies = [];
  walk(source, (node) => {
    if (isRunStageCall(node)) bodies.push(node.arguments.at(-1));
  });
  return bodies;
}

// The only two helpers a stage body may await without its own step token:
// each takes the stage's `step` and spends it before every await of its own,
// which the test "the shared setup's own awaits follow a static step token"
// checks.
const stepDelegates = new Set(["openObservedPage", "readPublicState"]);

const delegatesItsStep = (node) =>
  ts.isCallExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  stepDelegates.has(node.expression.expression.text) &&
  node.expression.arguments.some(
    (argument) => ts.isIdentifier(argument) && argument.text === "step",
  );

// Awaits inside `root` whose statement is not directly preceded by
// `step("<token>")`.
function unsteppedAwaits(root, source) {
  const bad = [];
  walk(root, (node) => {
    if (!ts.isAwaitExpression(node)) return;
    if (delegatesItsStep(node)) return;
    const owner = enclosingStatement(node);
    const siblings = owner.parent.statements;
    const previous = siblings[siblings.indexOf(owner) - 1];
    if (previous && isStepCall(previous)) return;
    bad.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
  });
  return bad;
}

test("every await in a stage body follows a static step token", () => {
  const bodies = [
    ...stageBodies(setupFile).map((body) => [body, setupFile]),
    ...stageBodies(specFile).map((body) => [body, specFile]),
  ];
  assert.equal(bodies.length, preflightPatterns.main.stages.length);
  for (const [body, source] of bodies)
    assert.deepEqual(unsteppedAwaits(body, source), []);
});

test("the shared setup's own awaits follow a static step token", () => {
  // The two delegates a stage body may await: the public state read and the
  // observed-browser opener, which is the function handed to the observer.
  const delegates = [];
  walk(setupFile, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name.text === "readPublicState")
      delegates.push(node.body);
    if (
      ts.isArrowFunction(node) &&
      ts.isCallExpression(node.parent) &&
      node.parent.expression.getText() === "observe"
    )
      delegates.push(node.body);
  });
  assert.equal(delegates.length, stepDelegates.size);
  for (const body of delegates)
    assert.deepEqual(unsteppedAwaits(body, setupFile), []);
});

test("the await analysis flags an await with no step before it", () => {
  const analyse = (text) => {
    const probe = ts.createSourceFile(
      "probe.mjs",
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    return unsteppedAwaits(probe, probe);
  };
  assert.deepEqual(analyse('step("await-a"); await a();'), []);
  assert.deepEqual(analyse("await a();"), [1]);
  assert.deepEqual(analyse('step("await-a");\nawait a();\nawait b();'), [3]);
  assert.deepEqual(analyse("step(name);\nawait a();"), [2]);
  // A listed helper that is handed the stage's step is checked on its own; any
  // other callee, or the same helper without the step, is flagged.
  assert.deepEqual(analyse("await readPublicState(world, step);"), []);
  assert.deepEqual(analyse("await openObservedPage(step);"), []);
  assert.deepEqual(analyse("await readPublicState(world);"), [1]);
  assert.deepEqual(analyse("await somethingElse(step);"), [1]);
});

test("the spec runs the main stages in the order of the pass pattern", () => {
  // The shared setup runs its stages first, then the spec's own.
  const stages = [];
  for (const source of [setupFile, specFile])
    walk(source, (node) => {
      if (isRunStageCall(node) && ts.isStringLiteral(node.arguments[1]))
        stages.push(node.arguments[1].text);
    });
  assert.deepEqual(stages, preflightPatterns.main.stages);
});

test("the spec spells no selector and never names a control that must not be pressed", () => {
  for (const word of [
    "locator(",
    "getByRole",
    "getByText",
    "spaces-sign-in-again",
    "#moover-form",
    "moveSubmit",
    ".click(",
  ])
    assert.ok(
      !(specSource + setupSource).includes(word),
      `spec spells ${word}`,
    );
  // Spec-only imports of the page are limited to the shared drivers.
  assert.ok(!/\bpage\.(?:fill|click|goto)\b/.test(specSource + setupSource));
});

test("the spec reads no response or body: the recorder and the legs do", () => {
  for (const word of [".text()", ".json()", "headerValue", "postData"])
    assert.ok(!(specSource + setupSource).includes(word), `spec reads ${word}`);
});

test("the destination mark is taken at the driver's own step token", () => {
  const drivers = read("tests/support/outgoing-moover-drivers.mjs");
  const [, token] = specSource.match(
    /const destinationChosenStep = "([a-z-]+)";/,
  );
  const filled = drivers.indexOf('step("await-new-pds-filled")');
  const chosen = drivers.indexOf(`step("${token}")`);
  assert.ok(filled > 0 && chosen > filled);
  assert.equal(drivers.split(`step("${token}")`).length, 2);
});

test("every count the spec can record is a receipt count", () => {
  const legs = read("tests/support/outgoing-moover-legs.mjs");
  const names = new Set(
    [...legs.matchAll(/^\s+"([a-z0-9-]+)": /gm)].map((match) => match[1]),
  );
  for (const name of names)
    if (
      /^(?:par|code|refresh|token|pds|loads|plc|spaces|foreign|move|unexpected|xrpc|production|sandbox)-/.test(
        name,
      )
    )
      assert.ok(preflightCountNames.includes(name), name);
  // Every count the main pattern requires is recorded by one of the legs the
  // spec judges.
  for (const { name } of preflightPatterns.main.counts)
    assert.ok(names.has(name), `no leg records ${name}`);
});

test("each hosted-environment marker still refuses before any dispatch", (t) => {
  for (const key of clearedKeys) {
    const { calls, dispatch } = dispatchSeam();
    process.env[key] =
      key === "DOCKER_HOST"
        ? "tcp://hosted.invalid"
        : foreignContextKeys.includes(key)
          ? "default"
          : "1";
    try {
      assert.throws(
        () =>
          preflightDispatch(
            { sandboxPath: tempSandbox(t), project },
            { inspect: inspectSeam().inspect, dispatch },
          ),
        (error) => error.reason === "environment",
        key,
      );
    } finally {
      delete process.env[key];
    }
    assert.equal(calls.length, 0);
  }
});

// ---- The no-fallback control variant (plan 012 K1b) ----

const controlSpecPath = "tests/browser/outgoing-moover-control.spec.mjs";
const controlConfigPath = "tests/outgoing-moover-control.playwright.config.mjs";

function variantSeams(t, { stdout = "", status = 0, bytes } = {}) {
  const variants = [];
  const dispatched = [];
  const digested = [];
  const snapshot = snapshotFixture();
  const inspect = (sandbox, inspectedProject, variant) => {
    variants.push(variant);
    return {
      snapshot,
      browser: snapshot.containers.find(({ role }) => role === "browser").id,
      access: projectedAccess(),
    };
  };
  const revisionFileBytes = bytes ?? (() => Buffer.from("bytes"));
  const run = (variant) =>
    preflightDispatch(
      { sandboxPath: tempSandbox(t), project, now: Date.now(), variant },
      {
        inspect,
        readPreparation: () => snapshot,
        revisionFileBytes,
        containerFileDigest: (browserId, path) => {
          digested.push(path);
          return sha256(revisionFileBytes(null, path));
        },
        dispatch: (envelope, browserId, config) => {
          dispatched.push(config);
          return { stdout, status };
        },
      },
    );
  return { run, variants, dispatched, digested, snapshot };
}

function cleanControlOutput(adjust = (counts) => counts) {
  const ledger = createPreflightLedger({ variant: "control" });
  for (const stage of preflightPatterns.control.stages)
    ledger.mark(stage, "passed");
  const counts = {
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
    "foreign-attempts": 2,
  };
  for (const [name, n] of Object.entries(adjust(counts))) ledger.count(name, n);
  return ledger.receiptLines();
}

test("the control variant inspects as control, binds its own files and dispatches its own config", (t) => {
  const logs = [];
  t.mock.method(console, "log", (...parts) => logs.push(parts.join(" ")));
  const seams = variantSeams(t, {
    stdout: cleanControlOutput().join("\n"),
  });
  const result = seams.run("control");
  assert.deepEqual(seams.variants, ["control"]);
  assert.deepEqual(seams.dispatched, [controlConfigPath]);
  assert.equal(result.verdict, "a0-control-pass");
  assert.equal(
    logs.filter((text) => text.includes("verdict=")).join("\n"),
    "outgoing-preflight verdict=a0-control-pass",
  );
  for (const path of [...controlPreflightFiles, ...preflightSharedFiles])
    assert.ok(seams.digested.includes(path), `${path} was not digest-checked`);
  // The main spec and config are not what the control run runs.
  assert.ok(!seams.digested.includes(preflightFiles[0]));
  assert.ok(!seams.digested.includes(preflightFiles[1]));
});

test("the main variant is the default, binds the main files and dispatches the main config", (t) => {
  t.mock.method(console, "log", () => {});
  const seams = variantSeams(t, { stdout: cleanMainOutput().join("\n") });
  const result = seams.run(undefined);
  assert.deepEqual(seams.variants, ["main"]);
  assert.deepEqual(seams.dispatched, [preflightFiles[0]]);
  assert.equal(result.verdict, "a0-main-pass");
  for (const path of controlPreflightFiles.slice(0, 2))
    assert.ok(!seams.digested.includes(path), path);
});

test("a control receipt set is not a main verdict and a main set is not a control verdict", (t) => {
  t.mock.method(console, "log", () => {});
  const controlOnMain = variantSeams(t, {
    stdout: cleanControlOutput().join("\n"),
  }).run("main");
  assert.equal(controlOnMain.verdict, null);
  const mainOnControl = variantSeams(t, {
    stdout: cleanMainOutput().join("\n"),
  }).run("control");
  assert.equal(mainOnControl.verdict, null);
});

test("each single-count deviation of the control pattern prints no verdict", (t) => {
  t.mock.method(console, "log", () => {});
  for (const { name } of preflightPatterns.control.counts) {
    const output = cleanControlOutput((counts) => ({ ...counts, [name]: 1 }));
    const { verdict } = variantSeams(t, { stdout: output.join("\n") }).run(
      "control",
    );
    assert.equal(verdict, null, name);
  }
});

test("a stale control spec refuses the control dispatch before any dispatch", (t) => {
  const seams = variantSeams(t, {
    bytes: (revision, path) => Buffer.from(`reviewed ${path}`),
  });
  const input = { sandboxPath: tempSandbox(t), project, variant: "control" };
  const snapshot = seams.snapshot;
  const dispatched = [];
  for (const stale of controlPreflightFiles)
    assert.throws(
      () =>
        preflightDispatch(input, {
          inspect: () => ({
            snapshot,
            browser: snapshot.containers[0].id,
            access: projectedAccess(),
          }),
          readPreparation: () => snapshot,
          revisionFileBytes: (revision, path) =>
            Buffer.from(`reviewed ${path}`),
          containerFileDigest: (browserId, path) =>
            path === stale
              ? digest("9")
              : sha256(Buffer.from(`reviewed ${path}`)),
          dispatch: () => dispatched.push(stale),
        }),
      (error) => error.reason === "files",
      stale,
    );
  assert.equal(dispatched.length, 0);
});

test("an unknown variant is refused before any inspection", (t) => {
  const seams = variantSeams(t);
  assert.throws(() => seams.run("other"));
  assert.deepEqual(seams.variants, []);
  assert.deepEqual(seams.dispatched, []);
});

test("the launcher entry point refuses any argument form but the two exact ones", () => {
  const launcher = join(
    repoRoot,
    "tests/support/run-outgoing-moover-preflight.mjs",
  );
  for (const extra of [
    ["--variant"],
    ["--variant", "main"],
    ["--variant", "control", "extra"],
    ["control"],
  ]) {
    let output = "";
    try {
      output = execFileSync(
        "node",
        [launcher, "/nonexistent", project, ...extra],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch (error) {
      output = String(error.stdout);
    }
    assert.match(output, /dispatch=refused reason=review/, extra.join(" "));
  }
});

test("every file the control run binds exists and is not inspector-bound", () => {
  for (const path of controlPreflightFiles) {
    assert.ok(existsSync(join(repoRoot, path)), path);
    assert.ok(coveredRuntimePaths.has(path), path);
  }
  for (const path of controlPreflightFiles.filter(
    (file) => !file.includes("run-outgoing-moover-preflight"),
  ))
    assert.ok(!inspectorCoveredPaths.includes(path), path);
  assert.equal(
    new Set(controlPreflightFiles).size,
    controlPreflightFiles.length,
  );
  // The launcher is the one file both variants bind.
  assert.deepEqual(
    controlPreflightFiles.filter((file) => preflightFiles.includes(file)),
    ["tests/support/run-outgoing-moover-preflight.mjs"],
  );
});

test("the control spec's whole import closure is bound by the launcher or the inspector", () => {
  const seen = new Set();
  const queue = [controlSpecPath, controlConfigPath];
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    assert.ok(coveredRuntimePaths.has(path), `unbound runtime file ${path}`);
    if (path.endsWith(".mjs"))
      for (const next of relativeImports(path, read(path))) queue.push(next);
  }
});

test("the control config dispatches exactly the control spec with the bounded timeout", () => {
  const config = read(controlConfigPath);
  assert.match(config, /testMatch: "outgoing-moover-control\.spec\.mjs"/);
  assert.match(config, /timeout: preflightTestTimeoutMs/);
  assert.match(config, /workers: 1/);
  assert.match(config, /retries: 0/);
  // Neither config can match the other's spec.
  assert.match(
    read("tests/outgoing-moover-preflight.playwright.config.mjs"),
    /testMatch: "outgoing-moover-preflight\.spec\.mjs"/,
  );
});

const controlSpecSource = read(controlSpecPath);
const controlSpecFile = ts.createSourceFile(
  "outgoing-moover-control.spec.mjs",
  controlSpecSource,
  ts.ScriptTarget.Latest,
  true,
);

test("every await in a control stage body follows a static step token", () => {
  const bodies = [
    ...stageBodies(setupFile).map((body) => [body, setupFile]),
    ...stageBodies(controlSpecFile).map((body) => [body, controlSpecFile]),
  ];
  assert.equal(bodies.length, preflightPatterns.control.stages.length);
  for (const [body, source] of bodies)
    assert.deepEqual(unsteppedAwaits(body, source), []);
});

test("the control spec runs the control stages in the order of the pass pattern", () => {
  const stages = [];
  for (const source of [setupFile, controlSpecFile])
    walk(source, (node) => {
      if (isRunStageCall(node) && ts.isStringLiteral(node.arguments[1]))
        stages.push(node.arguments[1].text);
    });
  assert.deepEqual(stages, preflightPatterns.control.stages);
  assert.match(
    controlSpecSource,
    /createPreflightLedger\(\{ variant: "control" \}\)/,
  );
});

test("the control's closing stage judges its one traffic snapshot after the public-state reads, with nothing awaited after it", () => {
  const stage = [];
  walk(controlSpecFile, (node) => {
    if (
      isRunStageCall(node) &&
      ts.isStringLiteral(node.arguments[1]) &&
      node.arguments[1].text === "canonical-head-unchanged"
    )
      stage.push(node.arguments.at(-1));
  });
  assert.equal(stage.length, 1);
  const awaited = [];
  walk(stage[0], (node) => {
    if (ts.isAwaitExpression(node))
      awaited.push(node.expression.getText(controlSpecFile));
  });
  const snapshots = awaited.filter((text) => text.includes("snapshot("));
  assert.deepEqual(snapshots, ["traffic.snapshot()"]);
  assert.equal(awaited.at(-1), "traffic.snapshot()");
  assert.ok(
    awaited.findIndex((text) => text.startsWith("readPublicState(")) >= 0 &&
      awaited.findIndex((text) => text.startsWith("readPublicState(")) <
        awaited.indexOf("traffic.snapshot()"),
    "the public state is read before the closing snapshot",
  );
  const judgements = [];
  walk(stage[0], (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "judge"
    )
      judgements.push(node);
  });
  assert.equal(judgements.length, 1);
});

test("the control spec spells no selector, presses nothing itself and reads no body", () => {
  for (const word of [
    "locator(",
    "getByRole",
    "getByText",
    "spaces-sign-in-again",
    "moveSubmit",
    ".click(",
    ".text()",
    ".json()",
    "headerValue",
    "postData",
    "page.route",
  ])
    assert.ok(
      !(controlSpecSource + setupSource).includes(word),
      `control spec spells ${word}`,
    );
  assert.ok(
    !/\bpage\.(?:fill|click|goto)\b/.test(controlSpecSource + setupSource),
  );
});

test("the control spec's wrong origin is the gate's, and no production origin is a runtime origin", () => {
  assert.match(
    controlSpecSource,
    /import \{ controlWrongOrigin \} from "\.\.\/support\/outgoing-moover-gate\.mjs";/,
  );
  const origins = [
    ...controlSpecSource.matchAll(/"(https:\/\/[a-z.-]+)"/g),
  ].map((match) => match[1]);
  const hosts = [
    ...new Set(origins.map((origin) => new URL(origin).host)),
  ].sort((a, b) => Number(a > b) - Number(a < b));
  assert.deepEqual(hosts, [
    "bsky.social",
    "cloudflare-dns.com",
    "plc.directory",
    "public.api.bsky.app",
  ]);
  for (const origin of origins)
    assert.ok(!Object.values(expectedRoutes).includes(origin), origin);
});

test("the control spec takes the DID attempt path from the reviewed surface", () => {
  assert.match(
    controlSpecSource,
    /const didPath = forkSurface\.plcDocumentPath\.pathOf\(identity\.did\);/,
  );
  // A literal `/${...did}` would miss the percent-encoded path the fork requests.
  assert.ok(!/`\/\$\{[^}]*did\}`/.test(controlSpecSource));
});

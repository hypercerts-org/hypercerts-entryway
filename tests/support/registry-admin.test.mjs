import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSummary,
  execute,
  healthReached,
  inboundExpectation,
  inboundMismatches,
  lifecycleBody,
  promoteBody,
  successorBody,
  summarize,
  uniqueKey,
} from "./registry-admin.mjs";
import {
  commandArguments,
  commandTimeout,
  failureMessage,
  parseFailure,
} from "./registry-cli.mjs";

const detail = {
  host: {
    hostId: "pds1",
    revision: 3,
    activeRevision: 2,
    lifecycleVersion: 5,
  },
  active: {
    hostId: "pds1",
    revision: 2,
    serviceDid: "did:web:pds1.example.test",
    publicUrl: "https://pds1.example.test",
    internalUrl: "https://pds1.example.test",
    order: 1,
    stagedIncomingMigration: false,
  },
};

test("a successor body has exactly the four keys and the serving identity", () => {
  const body = successorBody(detail, {
    stagedIncomingMigration: true,
    credentials: {},
    idempotencyKey: uniqueKey("stage-mode", "pds1"),
  });
  assert.deepEqual(Object.keys(body).sort(), [
    "credentials",
    "expectedRevision",
    "host",
    "idempotencyKey",
  ]);
  assert.deepEqual(body.host, {
    hostId: "pds1",
    serviceDid: "did:web:pds1.example.test",
    publicUrl: "https://pds1.example.test",
    internalUrl: "https://pds1.example.test",
    order: 1,
    stagedIncomingMigration: true,
  });
  assert.equal(body.expectedRevision, 3);
  assert.deepEqual(body.credentials, {});
  assert.ok(
    body.idempotencyKey.length > 0 && body.idempotencyKey.length <= 128,
  );
});

test("a successor needs an explicit mode and a bounded key", () => {
  assert.throws(() =>
    successorBody(detail, {
      stagedIncomingMigration: undefined,
      credentials: {},
      idempotencyKey: "key",
    }),
  );
  assert.throws(() =>
    successorBody(detail, {
      stagedIncomingMigration: false,
      credentials: {},
      idempotencyKey: "k".repeat(129),
    }),
  );
  assert.throws(() => uniqueKey("stage", "h".repeat(128)));
  assert.notEqual(uniqueKey("x", "pds1"), uniqueKey("x", "pds1"));
});

test("the promote body declares the mode only when it changes", () => {
  const input = {
    revision: 3,
    receiptId: "00000000-0000-4000-8000-000000000000",
    idempotencyKey: "promote-key",
  };
  const plain = promoteBody({ ...input, modeDeclared: false });
  assert.deepEqual(plain, {
    ...input,
    configurationApplied: true,
    restartedBeforeCheck: true,
  });
  assert.equal(Object.hasOwn(plain, "modeDeclared"), false);
  assert.equal(
    promoteBody({ ...input, modeDeclared: true }).modeDeclared,
    true,
  );
});

test("the lifecycle body names the active revision and lifecycle version", () => {
  assert.deepEqual(lifecycleBody(detail.host, "drain", "key-1"), {
    command: "drain",
    revision: 2,
    expectedLifecycleVersion: 5,
    commandKey: "key-1",
  });
});

test("health counts only for the active revision", () => {
  const sample = (health) => ({ host: detail.host, health });
  const fresh = { revision: 2, state: "healthy", fresh: true };
  assert.equal(healthReached(sample(fresh), "healthy"), true);
  assert.equal(
    healthReached(sample({ ...fresh, fresh: false }), "healthy"),
    false,
  );
  assert.equal(
    healthReached(sample({ ...fresh, revision: 1 }), "healthy"),
    false,
  );
  assert.equal(healthReached(sample(null), "healthy"), false);
  assert.equal(
    healthReached(
      sample({ revision: 2, state: "unhealthy", fresh: true }),
      "unhealthy",
    ),
    true,
  );
  assert.equal(healthReached(sample(fresh), "unhealthy"), false);
});

test("process deadlines sit past the CLI's own", () => {
  assert.equal(commandTimeout("check"), 60_000);
  assert.equal(commandTimeout("rewrap"), 150_000);
  for (const command of ["show", "promote", "stage-successor", "lifecycle"])
    assert.equal(commandTimeout(command), 20_000);
});

test("failure codes come only from the fixed stderr shape", () => {
  assert.deepEqual(
    parseFailure("Registry request failed (409 PdsModeChangeBlocked)\n"),
    { status: 409, code: "PdsModeChangeBlocked" },
  );
  assert.deepEqual(parseFailure("Registry request failed (500)"), {
    status: 500,
    code: undefined,
  });
  assert.deepEqual(
    parseFailure("Registry command failed; check protected inputs"),
    {
      status: undefined,
      code: undefined,
    },
  );
});

test("CLI arguments carry the host, revision and request file", () => {
  assert.deepEqual(
    commandArguments("promote", {
      url: "https://entryway.example.test",
      authFile: "/tmp/auth",
      requestFile: "/tmp/request",
      host: "pds1",
    }),
    [
      "scripts/pds-registry.mjs",
      "promote",
      "--url",
      "https://entryway.example.test",
      "--auth-file",
      "/tmp/auth",
      "--host",
      "pds1",
      "--request-file",
      "/tmp/request",
    ],
  );
  assert.deepEqual(
    commandArguments("rewrap", {
      url: "https://e.example.test",
      authFile: "/tmp/auth",
      args: ["--active-key-id", "sandbox-2"],
    }).slice(-2),
    ["--active-key-id", "sandbox-2"],
  );
  assert.ok(
    commandArguments("check", {
      url: "u",
      authFile: "a",
      host: "pds1",
      revision: 2,
    })
      .join(" ")
      .includes("--revision 2"),
  );
});

test("a failed invocation names status, signal, error code and a check reason", () => {
  assert.equal(
    failureMessage("promote", {
      status: null,
      signal: "SIGTERM",
      error: { code: "ETIMEDOUT" },
      stderr: "late\n",
    }),
    "Registry promote failed (status=null signal=SIGTERM error=ETIMEDOUT): late",
  );
  assert.equal(
    failureMessage("check", {
      status: 1,
      stdout: JSON.stringify({
        outbound: { last: { reason: "unreachable", receiptId: "r1" } },
      }),
      stderr: "",
    }),
    "Registry check failed (status=1) reason=unreachable: ",
  );
  assert.equal(
    failureMessage("check", {
      status: 1,
      stdout: JSON.stringify({ outbound: { last: { reason: "a b secret" } } }),
      stderr: "",
    }),
    "Registry check failed (status=1): ",
  );
  assert.equal(
    failureMessage("stage-successor", { status: 1, stdout: "{", stderr: "x" }),
    "Registry stage-successor failed (status=1): x",
  );
});

test("a host summary carries the asserted facts and no credential", () => {
  const summary = summarize({
    ...detail,
    host: { ...detail.host, lifecycle: "enabled", association: "associated" },
    candidate: null,
    health: { state: "healthy", revision: 2, fresh: true },
    unfinished: { incoming: 0 },
  });
  assert.deepEqual(summary, {
    hostId: "pds1",
    revision: 3,
    activeRevision: 2,
    lifecycle: "enabled",
    association: "associated",
    staged: false,
    candidate: "none",
    health: "healthy",
    unfinished: { incoming: 0 },
  });
  assertSummary(summary, [
    "activeRevision=2",
    "staged=false",
    "candidate=none",
  ]);
  assert.throws(
    () => assertSummary(summary, ["activeRevision=3", "lifecycle=enabled"]),
    /activeRevision: expected 3, got 2/,
  );
  assert.throws(
    () => assertSummary(summary, ["unfinished=x"]),
    /InvalidExpectation/,
  );
  assert.throws(() => assertSummary(summary, ["nokey"]), /InvalidExpectation/);
});

test("an inbound rotation's expected verifier answers follow its stages", () => {
  const staged = inboundExpectation("staged", [1, 2, 3]);
  assert.deepEqual(Object.keys(staged), [
    "previousRev1",
    "previousRev2",
    "previousRev3",
    "currentRev1",
    "currentRev2",
    "currentRev3",
  ]);
  // Revision 1 carries the old token forward but never serves a callback.
  assert.deepEqual(staged.previousRev1, { stored: true, callback: false });
  assert.deepEqual(staged.previousRev2, { stored: true, callback: true });
  assert.deepEqual(staged.currentRev3, { stored: true, callback: false });
  const promoted = inboundExpectation("promoted", [1, 2, 3]);
  assert.deepEqual(promoted.previousRev1, { stored: true, callback: false });
  assert.deepEqual(promoted.previousRev2, { stored: true, callback: false });
  assert.deepEqual(promoted.currentRev3, { stored: true, callback: true });
  const revoked = inboundExpectation("revoked", [1, 2, 3]);
  // Revocation is token-level: revision 1 loses the old token too.
  assert.deepEqual(revoked.previousRev1, { stored: false, callback: false });
  assert.deepEqual(revoked.previousRev2, { stored: false, callback: false });
  assert.deepEqual(revoked.currentRev3, { stored: true, callback: true });
  assert.deepEqual(revoked.currentRev1, { stored: false, callback: false });
  assert.deepEqual(inboundMismatches(promoted, promoted), []);
  assert.deepEqual(inboundMismatches(staged, promoted), [
    "previousRev2",
    "currentRev3",
  ]);
  // A revision-only revocation (revision 1 still holds the old token) shows.
  assert.deepEqual(
    inboundMismatches(
      { ...revoked, previousRev1: { stored: true, callback: false } },
      revoked,
    ),
    ["previousRev1"],
  );
  assert.deepEqual(Object.keys(inboundExpectation("staged", [2, 3])), [
    "previousRev2",
    "previousRev3",
    "currentRev2",
    "currentRev3",
  ]);
  assert.throws(() => inboundExpectation("other", [1, 2, 3]), /InvalidStage/);
  assert.throws(() => inboundExpectation("staged", [3]), /InvalidRevisions/);
});

// The drain commands against a fake CLI answering in the shape of
// scripts/pds-registry.mjs. Nothing global is replaced.
function fakeCli(answers) {
  const calls = [];
  const answer = async (command, options = {}) => {
    calls.push({ command, ...options });
    const value = answers[command];
    return typeof value === "function" ? value(calls.length) : value;
  };
  return { calls, run: answer, runExpectingFailure: answer };
}
const go = (cli, line, waits) => execute(cli, line.split(" "), waits);
const sent = (cli, command) =>
  cli.calls.find((call) => call.command === command).body;
const show = (lifecycle = "draining") => ({
  host: { activeRevision: 2, lifecycleVersion: 5, lifecycle },
});
const zero = {
  pending: 0,
  admitted: 0,
  complete: 0,
  cancelled: 0,
  abandoned: 0,
};
const run = (state, counts) => ({
  ...{ hostId: "pds1", id: "run-1", state, version: 4 },
  counts: { ...zero, ...counts },
});
const status = (state, counts, sourceReadable = true) => ({
  ...run(state, counts),
  finishing: 0,
  errors: [],
  gate: { sourceReadable, destinationEligible: true },
});
const patient = { timeoutMs: 5_000, pollMs: 1 };
const expiring = { timeoutMs: 20, pollMs: 1 };

test("drain-start and drain-cancel send exactly their fields, read from the host and the run", async () => {
  const cli = fakeCli({
    show: show("enabled"),
    "drain-start": run("active", { pending: 3 }),
    "drain-status": status("active", { pending: 3 }),
    "drain-cancel": run("cancelled", { cancelled: 3 }),
  });
  assert.equal((await go(cli, "drain-start pds1 pds2")).items, 3);
  const start = { ...sent(cli, "drain-start"), commandKey: 0 };
  assert.deepEqual(start, {
    ...{ revision: 2, expectedLifecycleVersion: 5, targetHostId: "pds2" },
    commandKey: 0,
  });
  assert.equal((await go(cli, "drain-cancel pds1")).state, "cancelled");
  assert.deepEqual(sent(cli, "drain-cancel"), {
    drainId: "run-1",
    expectedVersion: 4,
  });
  const done = fakeCli({ "drain-status": status("complete", { complete: 3 }) });
  await assert.rejects(go(done, "drain-cancel pds1"), /NoActiveDrain/);
  assert.equal(done.calls.length, 1);
  const late = fakeCli({
    "drain-status": status("active", { pending: 3 }),
    "drain-cancel": run("cancelled", { complete: 3 }),
  });
  await assert.rejects(go(late, "drain-cancel pds1"), /before the cancel/);
});

test("drain-status asserts state, counts and gate; wait-drain polls only drain-status and times out naming what it waits for", async () => {
  const cli = fakeCli({
    "drain-status": status("active", { complete: 1, pending: 2 }, false),
  });
  const holds =
    "drain-status pds1 state=active items=3 complete>=1 sourceReadable=false";
  assert.equal((await go(cli, holds)).items, 3);
  await assert.rejects(
    go(cli, "drain-status pds1 complete>=2"),
    /complete: expected >=2, got 1/,
  );
  await assert.rejects(
    go(cli, "drain-status pds1 nokey=1"),
    /InvalidExpectation/,
  );
  const none = fakeCli({ "drain-status": { drain: null } });
  assert.deepEqual(await go(none, "drain-status pds1 state=none"), {
    state: "none",
  });
  const moving = fakeCli({
    "drain-status": (n) =>
      status(n < 3 ? "active" : "complete", { complete: n }),
  });
  const reached = await go(
    moving,
    "wait-drain pds1 complete complete>=3",
    patient,
  );
  assert.equal(reached.waited, "state=complete complete>=3");
  assert.ok(moving.calls.every((call) => call.command === "drain-status"));
  await assert.rejects(
    go(cli, "wait-drain pds1 complete", expiring),
    /Timed out waiting for state=complete: state: expected =complete, got active/,
  );
});

test("drain-quiet fails only when an item leaves pending or the source becomes readable", async () => {
  const steady = fakeCli({
    "drain-status": (n) =>
      status("active", { complete: 1, pending: 2, admitted: n % 2 }, false),
  });
  assert.ok(
    (await go(steady, "drain-quiet pds1 1", { pollMs: 100 })).samples >= 5,
  );
  const leaving = fakeCli({
    "drain-status": (n) =>
      status(
        "active",
        { pending: n < 3 ? 3 : 2, admitted: n < 3 ? 0 : 1 },
        false,
      ),
  });
  await assert.rejects(
    go(leaving, "drain-quiet pds1 1", { pollMs: 1 }),
    /The run changed: pending 3 -> 2/,
  );
  const readable = fakeCli({
    "drain-status": status("active", { pending: 3 }),
  });
  await assert.rejects(
    go(readable, "drain-quiet pds1 1"),
    /source is readable/,
  );
});

test("drain-resumed needs the same run, begun before the restart with items open, and waits for all complete", async () => {
  const resumed = fakeCli({
    "drain-status": (n) =>
      status(n < 3 ? "active" : "complete", {
        complete: n < 3 ? 2 : 6,
        pending: n < 3 ? 4 : 0,
      }),
  });
  const result = await go(resumed, "drain-resumed pds1 run-1 1", patient);
  assert.equal(result.waited, "state=complete complete=6");
  const mismatch = fakeCli({
    "drain-status": status("active", { pending: 3 }),
  });
  await assert.rejects(
    go(mismatch, "drain-resumed pds1 run-9 1"),
    /Another run/,
  );
  const early = fakeCli({
    "drain-status": status("complete", { complete: 6 }),
  });
  await assert.rejects(
    go(early, "drain-resumed pds1 run-1 6"),
    /proved nothing/,
  );
});

test("retire-refused and enable-refused pass only for 409 with the named code on an unchanged host", async () => {
  const refusing = (code, after = "draining") =>
    fakeCli({
      show: (n) => show(n > 2 ? after : "draining"),
      lifecycle: { status: 409, code },
    });
  const retiring = refusing("PdsRetirementBlocked");
  await go(retiring, "retire-refused pds1 PdsRetirementBlocked");
  assert.equal(sent(retiring, "lifecycle").command, "retire");
  const enabling = refusing("PdsDrainConflict");
  await go(enabling, "enable-refused pds1 PdsDrainConflict");
  assert.equal(sent(enabling, "lifecycle").command, "enable");
  const retire = "retire-refused pds1 PdsRetirementBlocked";
  await assert.rejects(
    go(refusing("PdsLifecycleConflict"), retire),
    /PdsLifecycleConflict/,
  );
  await assert.rejects(
    go(refusing("PdsRetirementBlocked", "retired"), retire),
    /retire changed host/,
  );
});

test("release-retention sends the counts just read and all three acknowledgements; retirement-status asserts the report", async () => {
  const obligations = {
    retainedSources: 3,
    reservedKeys: 1,
    deletedAccounts: 0,
  };
  const none = { active: 0, deactivated: 0, provisioning: 0 };
  const cli = fakeCli({
    show: show(),
    "retirement-status": {
      references: "mapped",
      placements: none,
      operations: {
        claimedArrivals: 0,
        outboundMoves: 0,
        uncertainAttempts: 0,
        drain: "none",
      },
      obligations,
      released: { releasedBy: "operator", current: true },
    },
    "release-retention": { releasedBy: "operator", obligations },
  });
  await go(cli, "release-retention pds1");
  const acknowledgements = {
    returnNoLongerPossible: true,
    operatorOwnsPdsDataAndBackups: true,
    spacesDataNotCarried: true,
  };
  assert.deepEqual(
    { ...sent(cli, "release-retention"), commandKey: 0 },
    {
      ...{
        expectedLifecycleVersion: 5,
        expectedObligations: obligations,
        acknowledgements,
      },
      commandKey: 0,
    },
  );
  const report =
    "retirement-status pds1 references=mapped retainedSources=3 released=current";
  assert.equal((await go(cli, report)).active, 0);
  await assert.rejects(
    go(cli, `${report} drain=active`),
    /drain: expected =active, got none/,
  );
});

test("measure-reads times one drain-status and one show and reports the item count", async () => {
  const cli = fakeCli({
    "drain-status": status("complete", { complete: 3 }),
    show: show(),
  });
  const result = await go(cli, "measure-reads pds1");
  assert.deepEqual(
    cli.calls.map((call) => call.command),
    ["drain-status", "show"],
  );
  assert.equal(result.items, 3);
  assert.ok(
    Number.isInteger(result.drainStatusMs) && Number.isInteger(result.showMs),
  );
});

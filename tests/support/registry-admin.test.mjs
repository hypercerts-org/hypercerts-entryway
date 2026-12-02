import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSummary,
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

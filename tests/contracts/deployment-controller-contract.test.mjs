import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  ControllerBindingVerifier,
  controllerBindingBytes,
  controllerDispatchKey,
  controllerFreezeFactsComplete,
  controllerDispatchDisposition,
  controllerQualificationCompletionBytes,
  controllerQualificationResultDigest,
  controllerQualificationResultSchema,
  controllerQualificationWriteOutcomeCorrelates,
  controllerRouteRequestSchema,
  parseControllerJson,
  qualificationDeployment,
  validateControllerLease,
  verifyControllerQualificationRunCorrelation,
} from "../../dist/src/pds/deployment-controller-contract.js";

const digest = `sha256:${"a".repeat(64)}`;
const nonce = "A".repeat(43);
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const statement = {
  version: 1,
  issuer: "controller",
  keyId: "key-a",
  audience: "fleet",
  nonce,
  purpose: "describe-binding",
  controllerEpoch: "epoch-a",
  deploymentId: "deployment",
  hostId: "host",
  revision: 1,
  serviceDid: "did:web:host.example",
  publicEndpoint: "https://host.example/",
  routeId: "route",
  generation: 3,
  imageDigest: digest,
  configDigest: digest,
  launcherDigest: digest,
  incarnation: "process-a",
  observedAt: 1000,
  expiresAt: 2000,
};
const expected = Object.fromEntries(
  [
    "issuer",
    "audience",
    "nonce",
    "controllerEpoch",
    "deploymentId",
    "hostId",
    "revision",
    "serviceDid",
    "publicEndpoint",
  ].map((key) => [key, statement[key]]),
);
const signed = (value = statement, key = privateKey) =>
  JSON.stringify({
    ...value,
    signature: sign(null, controllerBindingBytes(value), key).toString(
      "base64url",
    ),
  });
const memoryConsumer = () => {
  const consumed = new Set();
  return async (binding) => {
    const key = JSON.stringify([
      binding.issuer,
      binding.audience,
      binding.controllerEpoch,
      binding.nonce,
    ]);
    if (consumed.has(key)) return false;
    consumed.add(key);
    return true;
  };
};
const verifier = (consume = memoryConsumer()) =>
  new ControllerBindingVerifier(
    new Map([["controller", new Map([["key-a", publicKey]])]]),
    consume,
  );
const request = {
  version: 1,
  authorityId: "fleet",
  callerId: "worker-a",
  controllerEpoch: "epoch-a",
  deploymentId: "deployment",
  hostId: "host",
  revision: 1,
  generation: 3,
  incarnation: "process-a",
  operationId: "operation",
  attemptId: "attempt",
  requestKey: "request",
  purpose: "staged-arrival",
  method: "com.atproto.server.createAccount",
  intentDigest: digest,
};
const lease = {
  ...request,
  capability: "B".repeat(43),
  issuedAt: 1000,
  expiresAt: 2000,
};

test("signed binding is exact, fresh, single use across workers and scoped to epoch", async () => {
  const consume = memoryConsumer();
  const first = verifier(consume);
  const second = verifier(consume);
  assert.equal(
    (await first.verify(signed(), expected, () => 1500)).hostId,
    "host",
  );
  await assert.rejects(
    second.verify(signed(), expected, () => 1500),
    {
      code: "ControllerChallengeReplayed",
    },
  );
  for (const changed of [
    { hostId: "other" },
    { deploymentId: "other" },
    { nonce: "C".repeat(43) },
    { controllerEpoch: "epoch-b" },
    { audience: "other" },
  ])
    await assert.rejects(
      verifier().verify(signed(), { ...expected, ...changed }, () => 1500),
      { code: "ControllerIdentityMismatch" },
    );
  await assert.rejects(
    verifier().verify(signed(), expected, () => 2000),
    {
      code: "ControllerExpired",
    },
  );
  await assert.rejects(
    verifier().verify(signed(), expected, () => 999),
    {
      code: "ControllerExpired",
    },
  );
  await assert.rejects(
    verifier().verify(
      signed({ ...statement, expiresAt: 32000 }),
      expected,
      () => 1500,
    ),
    { code: "ControllerExpired" },
  );
  await assert.rejects(
    verifier(async () => {
      throw new Error("offline");
    }).verify(signed(), expected, () => 1500),
    { code: "ControllerUnavailable" },
  );
});

test("unknown, forged or retired controller signing keys fail closed", async () => {
  const other = generateKeyPairSync("ed25519");
  await assert.rejects(
    verifier().verify(
      signed(statement, other.privateKey),
      expected,
      () => 1500,
    ),
    { code: "ControllerIdentityMismatch" },
  );
  await assert.rejects(
    new ControllerBindingVerifier(
      new Map([["controller", new Map([["key-b", other.publicKey]])]]),
      memoryConsumer(),
    ).verify(signed(), expected, () => 1500),
    { code: "ControllerIdentityMismatch" },
  );
  const rotated = new ControllerBindingVerifier(
    new Map([
      [
        "controller",
        new Map([
          ["key-a", publicKey],
          ["key-b", other.publicKey],
        ]),
      ],
    ]),
    memoryConsumer(),
  );
  const replacement = { ...statement, keyId: "key-b", nonce: "C".repeat(43) };
  assert.equal(
    (
      await rotated.verify(
        signed(replacement, other.privateKey),
        { ...expected, nonce: replacement.nonce },
        () => 1500,
      )
    ).keyId,
    "key-b",
  );
});

test("bounded strict schemas reject unsupported data and do not expose it", async () => {
  assert.throws(() => parseControllerJson("x".repeat(65537)), {
    code: "ControllerInvalidResponse",
  });
  assert.throws(() => parseControllerJson("{"), {
    code: "ControllerInvalidResponse",
  });
  await assert.rejects(
    verifier().verify(
      JSON.stringify({
        ...JSON.parse(signed()),
        targetUrl: "https://untrusted.example",
      }),
      expected,
      () => 1500,
    ),
    { code: "ControllerInvalidResponse" },
  );
  assert.equal(
    controllerRouteRequestSchema.safeParse({
      ...request,
      method: "com.atproto.admin.deleteAccount",
    }).success,
    false,
  );
  assert.equal(
    controllerRouteRequestSchema.safeParse({
      ...request,
      targetUrl: "https://untrusted.example",
    }).success,
    false,
  );
});

test("lease binds every send fact and leaves enough time for admission", () => {
  assert.equal(
    validateControllerLease(lease, request, 1500, 500).hostId,
    "host",
  );
  for (const changed of [
    { callerId: "worker-b" },
    { hostId: "other" },
    { operationId: "other" },
    { attemptId: "other" },
    { generation: 4 },
    { controllerEpoch: "epoch-b" },
    { incarnation: "other" },
    { method: "com.atproto.repo.uploadBlob" },
    { intentDigest: `sha256:${"b".repeat(64)}` },
  ])
    assert.throws(
      () =>
        validateControllerLease(lease, { ...request, ...changed }, 1500, 500),
      { code: "ControllerIdentityMismatch" },
    );
  assert.throws(() => validateControllerLease(lease, request, 1501, 500), {
    code: "ControllerExpired",
  });
  assert.throws(() => validateControllerLease(lease, request, 2000, 0), {
    code: "ControllerExpired",
  });
  assert.throws(
    () =>
      validateControllerLease({ ...lease, expiresAt: 31001 }, request, 1500, 0),
    { code: "ControllerExpired" },
  );
  assert.equal(
    validateControllerLease({ ...lease, expiresAt: 31000 }, request, 1500, 0)
      .expiresAt,
    31000,
  );
});

test("dispatch deduplication identity survives worker credential rotation", () => {
  assert.equal(
    controllerDispatchKey(request),
    controllerDispatchKey({
      ...request,
      callerId: "worker-b",
      requestKey: "new-lease",
    }),
  );
  assert.notEqual(
    controllerDispatchKey(request),
    controllerDispatchKey({ ...request, authorityId: "other-fleet" }),
  );
  assert.notEqual(
    controllerDispatchKey(request),
    controllerDispatchKey({ ...request, attemptId: "recovery-attempt" }),
  );
});

test("delayed challenge commit cannot extend signed evidence", async () => {
  let now = 1500;
  const check = verifier(async () => {
    now = 2000;
    return true;
  });
  await assert.rejects(
    check.verify(signed(), expected, () => now),
    { code: "ControllerExpired" },
  );
});

test("freeze requires every isolation fact and no unresolved upstream work", () => {
  const status = {
    version: 1,
    deploymentId: "deployment",
    generation: 3,
    controllerEpoch: "epoch-a",
    admissionClosed: true,
    dispatchersIsolated: true,
    ingressDrained: true,
    unresolvedUpstream: 0,
  };
  assert.equal(controllerFreezeFactsComplete(status), true);
  for (const changed of [
    { admissionClosed: false },
    { dispatchersIsolated: false },
    { ingressDrained: false },
    { unresolvedUpstream: 1 },
  ])
    assert.equal(
      controllerFreezeFactsComplete({ ...status, ...changed }),
      false,
    );
  assert.throws(
    () => controllerFreezeFactsComplete({ ...status, version: 2 }),
    {
      code: "ControllerInvalidResponse",
    },
  );
  assert.equal(
    controllerQualificationResultSchema.safeParse({
      version: 1,
      runId: "run",
      runnerId: "runner",
      challengeCommitment: digest,
      testPlanVersion: "plan",
      cases: [
        {
          caseId: "one",
          project: "other",
          status: "passed",
          count: 1,
          artifactDigest: digest,
        },
      ],
    }).success,
    false,
  );
});

test("ambiguous dispatch stays held across a worker credential change", () => {
  const { callerId: _callerId, requestKey: _requestKey, ...binding } = request;
  for (const state of ["pending", "uncertain"]) {
    const receipt = { ...binding, state };
    assert.equal(
      controllerDispatchDisposition(receipt, {
        ...request,
        callerId: "worker-b",
      }),
      "hold",
    );
    assert.throws(
      () =>
        controllerDispatchDisposition(receipt, {
          ...request,
          attemptId: "new-attempt",
        }),
      { code: "ControllerIdentityMismatch" },
    );
  }
  assert.equal(
    controllerDispatchDisposition(
      { ...binding, state: "completed", resultDigest: digest },
      request,
    ),
    "completed",
  );
  assert.throws(
    () =>
      controllerDispatchDisposition(
        { ...binding, state: "completed" },
        request,
      ),
    { code: "ControllerInvalidResponse" },
  );
});

test("concurrent workers consume one issued challenge and never consume an invalid statement", async () => {
  let calls = 0;
  const store = memoryConsumer();
  const consume = async (...args) => {
    calls++;
    return store(...args);
  };
  const first = verifier(consume);
  const second = verifier(consume);
  const outcomes = await Promise.allSettled([
    first.verify(signed(), expected, () => 1500),
    second.verify(signed(), expected, () => 1500),
  ]);
  assert.equal(
    outcomes.filter((entry) => entry.status === "fulfilled").length,
    1,
  );
  assert.equal(
    outcomes.filter(
      (entry) =>
        entry.status === "rejected" &&
        entry.reason.code === "ControllerChallengeReplayed",
    ).length,
    1,
  );
  assert.equal(calls, 2);
  const tampered = { ...JSON.parse(signed()), generation: 4 };
  await assert.rejects(
    first.verify(JSON.stringify(tampered), expected, () => 1500),
    { code: "ControllerIdentityMismatch" },
  );
  assert.equal(calls, 2);
});

test("one trusted controller cannot sign as another trusted issuer", async () => {
  const other = generateKeyPairSync("ed25519");
  const keys = new Map([
    ["controller", new Map([["key-a", publicKey]])],
    ["controller-b", new Map([["key-a", other.publicKey]])],
  ]);
  const forged = { ...statement, issuer: "controller-b", keyId: "key-a" };
  await assert.rejects(
    new ControllerBindingVerifier(keys, memoryConsumer()).verify(
      signed(forged),
      { ...expected, issuer: "controller-b" },
      () => 1500,
    ),
    { code: "ControllerIdentityMismatch" },
  );
});

// Executed cases from staged-qualification-policy.mjs; destination signup is deliberately skipped.
const executedCases = [
  { project: "cutover-at-entryway", caseId: "migration", count: 1 },
  { project: "cutover-at-destination", caseId: "migration", count: 1 },
  { project: "cutover-at-entryway", caseId: "signup", count: 1 },
];

test("qualification result digest requires every distinct pinned passing case", () => {
  const required = executedCases;
  const cases = required.map((item) => ({
    ...item,
    status: "passed",
    artifactDigest: digest,
  }));
  const result = {
    version: 1,
    runId: "run",
    runnerId: "runner",
    challengeCommitment: digest,
    testPlanVersion: "plan",
    cases,
  };
  const actual = controllerQualificationResultDigest(result, required);
  assert.match(actual, /^sha256:[a-f0-9]{64}$/);
  assert.equal(
    controllerQualificationResultDigest(
      { ...result, cases: [...cases].reverse() },
      required,
    ),
    actual,
  );
  assert.notEqual(
    controllerQualificationResultDigest(
      { ...result, runId: "different" },
      required,
    ),
    actual,
  );
  assert.notEqual(
    controllerQualificationResultDigest(
      {
        ...result,
        cases: cases.map((item, index) =>
          index === 0
            ? { ...item, artifactDigest: `sha256:${"b".repeat(64)}` }
            : item,
        ),
      },
      required,
    ),
    actual,
  );
  for (const invalid of [
    { ...result, cases: cases.slice(1) },
    { ...result, cases: [cases[0], cases[0], cases[2]] },
    {
      ...result,
      cases: cases.map((item, index) =>
        index === 0 ? { ...item, status: "skipped" } : item,
      ),
    },
    {
      ...result,
      cases: cases.map((item, index) =>
        index === 0 ? { ...item, count: 0 } : item,
      ),
    },
    {
      ...result,
      cases: cases.map((item, index) =>
        index === 0 ? { ...item, injected: true } : item,
      ),
    },
  ])
    assert.throws(
      () => controllerQualificationResultDigest(invalid, required),
      { code: "ControllerInvalidResponse" },
    );
  assert.throws(
    () =>
      controllerQualificationResultDigest(result, [...required, required[0]]),
    { code: "ControllerInvalidResponse" },
  );
});

test("qualification completion signature is bound to exact run, deployment, runner and time", async () => {
  const { verifyControllerQualificationCompletion } =
    await import("../../dist/src/pds/deployment-controller-contract.js");
  const unsigned = {
    version: 1,
    issuer: "controller",
    keyId: "key-a",
    audience: "fleet",
    purpose: "qualification-complete",
    controllerEpoch: "epoch-a",
    deploymentId: "deployment",
    hostId: "host",
    revision: 1,
    serviceDid: "did:web:host.example",
    publicEndpoint: "https://host.example/",
    routeId: "route",
    generation: 3,
    imageDigest: digest,
    configDigest: digest,
    launcherDigest: digest,
    incarnation: "process-a",
    runId: "run",
    runnerId: "runner",
    runnerDigest: digest,
    fixtureDigest: digest,
    entrywayDigest: digest,
    manifestDigest: digest,
    credentialRefsDigest: digest,
    publicIngressDigest: digest,
    testPlanVersion: "plan",
    challengeCommitment: digest,
    resultDigest: digest,
    startedAt: 1000,
    deadline: 4000,
    finishedAt: 2000,
    expiresAt: 5000,
  };
  const {
    startedAt: _started,
    finishedAt: _finished,
    expiresAt: _expires,
    ...context
  } = unsigned;
  const keys = new Map([["controller", new Map([["key-a", publicKey]])]]);
  const make = (value = unsigned, key = privateKey) =>
    JSON.stringify({
      ...value,
      signature: sign(
        null,
        controllerQualificationCompletionBytes(value),
        key,
      ).toString("base64url"),
    });
  assert.equal(
    verifyControllerQualificationCompletion(make(), context, keys, 3000, 4000)
      .runId,
    "run",
  );
  for (const field of [
    "runId",
    "runnerId",
    "hostId",
    "controllerEpoch",
    "routeId",
    "incarnation",
    "testPlanVersion",
  ]) {
    const changed = { ...unsigned, [field]: "other" };
    assert.throws(
      () =>
        verifyControllerQualificationCompletion(
          make(changed),
          context,
          keys,
          3000,
          4000,
        ),
      { code: "ControllerIdentityMismatch" },
    );
  }
  for (const field of [
    "runnerDigest",
    "imageDigest",
    "configDigest",
    "launcherDigest",
    "manifestDigest",
    "credentialRefsDigest",
    "publicIngressDigest",
    "challengeCommitment",
    "resultDigest",
  ]) {
    const changed = { ...unsigned, [field]: `sha256:${"b".repeat(64)}` };
    assert.throws(
      () =>
        verifyControllerQualificationCompletion(
          make(changed),
          context,
          keys,
          3000,
          4000,
        ),
      { code: "ControllerIdentityMismatch" },
    );
  }
  const other = generateKeyPairSync("ed25519");
  assert.throws(
    () =>
      verifyControllerQualificationCompletion(
        make(unsigned, other.privateKey),
        context,
        new Map([
          ["controller", new Map([["key-a", publicKey]])],
          ["other", new Map([["key-a", other.publicKey]])],
        ]),
        3000,
        4000,
      ),
    { code: "ControllerIdentityMismatch" },
  );
  for (const changed of [
    { finishedAt: 4000 },
    { finishedAt: 4001 },
    { finishedAt: 999 },
    { expiresAt: 1999 },
  ])
    assert.throws(
      () =>
        verifyControllerQualificationCompletion(
          make({ ...unsigned, ...changed }),
          context,
          keys,
          3000,
          4000,
        ),
      { code: "ControllerExpired" },
    );
  assert.throws(
    () =>
      verifyControllerQualificationCompletion(
        make(),
        context,
        keys,
        5000,
        4000,
      ),
    { code: "ControllerExpired" },
  );
  assert.throws(
    () =>
      verifyControllerQualificationCompletion(
        make(),
        context,
        keys,
        3000,
        2999,
      ),
    { code: "ControllerExpired" },
  );
  assert.throws(
    () =>
      verifyControllerQualificationCompletion(
        make({ ...unsigned, version: 2 }),
        context,
        keys,
        3000,
        4000,
      ),
    { code: "ControllerInvalidResponse" },
  );
});

test("deployment qualification checks passing results against a newer authenticated live binding", async () => {
  const {
    nonce: _nonce,
    purpose: _purpose,
    observedAt: _observedAt,
    expiresAt: _expiresAt,
    ...identity
  } = statement;
  const matching = { ...statement, observedAt: 2400, expiresAt: 3500 };
  const context = {
    ...identity,
    purpose: "qualification-complete",
    runId: "run",
    runnerId: "runner",
    runnerDigest: digest,
    fixtureDigest: digest,
    entrywayDigest: digest,
    manifestDigest: digest,
    credentialRefsDigest: digest,
    publicIngressDigest: digest,
    testPlanVersion: "plan",
    challengeCommitment: digest,
    deadline: 2300,
  };
  const requiredCases = [
    { project: "cutover-at-entryway", caseId: "migration", count: 1 },
    { project: "cutover-at-destination", caseId: "migration", count: 1 },
  ];
  const runnerResult = {
    version: 1,
    runId: context.runId,
    runnerId: context.runnerId,
    challengeCommitment: context.challengeCommitment,
    testPlanVersion: context.testPlanVersion,
    cases: requiredCases.map((item) => ({
      ...item,
      status: "passed",
      artifactDigest: digest,
    })),
  };
  const completionFor = (result = runnerResult) => {
    const payload = {
      ...context,
      resultDigest: controllerQualificationResultDigest(result, requiredCases),
      startedAt: 1800,
      finishedAt: 2200,
      expiresAt: 4100,
    };
    return JSON.stringify({
      ...payload,
      signature: sign(
        null,
        controllerQualificationCompletionBytes(payload),
        privateKey,
      ).toString("base64url"),
    });
  };
  const input = {
    rawCompletion: completionFor(),
    expectedCompletion: context,
    runnerResult,
    requiredCases,
    maximumAgeMs: 2000,
  };
  const current = verifier();
  assert.equal(
    (
      await current.verifyQualification(
        signed(matching),
        expected,
        input,
        () => 3000,
      )
    ).incarnation,
    "process-a",
  );
  await assert.rejects(
    current.verifyQualification(signed(matching), expected, input, () => 3000),
    { code: "ControllerChallengeReplayed" },
  );
  for (const replacement of [
    { controllerEpoch: "epoch-b" },
    { deploymentId: "other-deployment" },
    { hostId: "other-host" },
    { revision: 2 },
    { publicEndpoint: "https://other.example/" },
    { routeId: "new-route" },
    { generation: 4 },
    { incarnation: "process-b" },
    { imageDigest: `sha256:${"b".repeat(64)}` },
    { configDigest: `sha256:${"b".repeat(64)}` },
    { launcherDigest: `sha256:${"b".repeat(64)}` },
  ]) {
    const observed = { ...matching, ...replacement };
    // This is a fresh, valid binding for the changed deployment, not bad signing.
    const expectation = Object.fromEntries(
      Object.keys(expected).map((key) => [key, observed[key]]),
    );
    await assert.rejects(
      verifier().verifyQualification(
        signed(observed),
        expectation,
        input,
        () => 3000,
      ),
      { code: "ControllerIdentityMismatch" },
    );
  }
  await assert.rejects(
    verifier().verifyQualification(
      signed({ ...matching, observedAt: 2199 }),
      expected,
      input,
      () => 3000,
    ),
    { code: "ControllerExpired" },
  );
  await assert.rejects(
    verifier().verifyQualification(
      signed(matching),
      expected,
      input,
      () => 3500,
    ),
    { code: "ControllerExpired" },
  );
  const otherRun = { ...runnerResult, runId: "other-run" };
  await assert.rejects(
    verifier().verifyQualification(
      signed(matching),
      expected,
      {
        ...input,
        runnerResult: otherRun,
        rawCompletion: completionFor(otherRun),
      },
      () => 3000,
    ),
    { code: "ControllerIdentityMismatch" },
  );
  await assert.rejects(
    verifier().verifyQualification(
      signed(matching),
      expected,
      {
        ...input,
        runnerResult: { ...runnerResult, cases: runnerResult.cases.slice(1) },
      },
      () => 3000,
    ),
    { code: "ControllerInvalidResponse" },
  );
  await assert.rejects(
    verifier().verifyQualification(
      signed(matching),
      expected,
      {
        ...input,
        runnerResult: {
          ...runnerResult,
          cases: runnerResult.cases.map((item) => ({
            ...item,
            artifactDigest: `sha256:${"b".repeat(64)}`,
          })),
        },
      },
      () => 3000,
    ),
    { code: "ControllerIdentityMismatch" },
  );
});

const differentDigest = `sha256:${"b".repeat(64)}`;
const runExpectation = {
  completion: {
    ...qualificationDeployment(statement),
    keyId: "key-a",
    purpose: "qualification-complete",
    runId: "run",
    runnerId: "runner",
    runnerDigest: digest,
    fixtureDigest: digest,
    entrywayDigest: digest,
    manifestDigest: digest,
    credentialRefsDigest: digest,
    publicIngressDigest: digest,
    testPlanVersion: "plan",
    challengeCommitment: digest,
    deadline: 2300,
  },
  earliestStartedAt: 1800,
  executedCases,
};
const runResult = {
  version: 1,
  runId: "run",
  runnerId: "runner",
  challengeCommitment: digest,
  testPlanVersion: "plan",
  cases: executedCases.map((item) => ({
    ...item,
    status: "passed",
    artifactDigest: digest,
  })),
};
const completionStatement = {
  ...runExpectation.completion,
  resultDigest: controllerQualificationResultDigest(runResult, executedCases),
  startedAt: 1800,
  finishedAt: 2200,
  expiresAt: 4100,
};
const signedCompletion = (changes = {}, key = privateKey) => {
  const value = { ...completionStatement, ...changes };
  return JSON.stringify({
    ...value,
    signature: sign(
      null,
      controllerQualificationCompletionBytes(value),
      key,
    ).toString("base64url"),
  });
};
const completionKeys = new Map([
  ["controller", new Map([["key-a", publicKey]])],
]);
const correlateRun = (
  rawCompletion = signedCompletion(),
  result = runResult,
  expectation = runExpectation,
) =>
  verifyControllerQualificationRunCorrelation(
    rawCompletion,
    result,
    expectation,
    completionKeys,
    3000,
    2000,
  );

test("run correlation accepts the signed pinned run with exactly the executed late-cutover cases", () => {
  assert.equal(correlateRun(), "correlated");
  assert.equal(
    correlateRun(signedCompletion(), {
      ...runResult,
      cases: [...runResult.cases].reverse(),
    }),
    "correlated",
  );
});

test("run correlation rejects well-signed changes to the pinned run context", async (t) => {
  for (const [field, value] of Object.entries({
    runId: "other-run",
    runnerId: "other-runner",
    runnerDigest: differentDigest,
    challengeCommitment: differentDigest,
    publicIngressDigest: differentDigest,
    manifestDigest: differentDigest,
    testPlanVersion: "other-plan",
    fixtureDigest: differentDigest,
    entrywayDigest: differentDigest,
    credentialRefsDigest: differentDigest,
    imageDigest: differentDigest,
    incarnation: "other-process",
    deadline: 2301,
  })) {
    await t.test(field, () => {
      assert.throws(() => correlateRun(signedCompletion({ [field]: value })), {
        code: "ControllerIdentityMismatch",
      });
    });
  }
  await t.test("signature from an unconfigured key", () => {
    const other = generateKeyPairSync("ed25519");
    assert.throws(() => correlateRun(signedCompletion({}, other.privateKey)), {
      code: "ControllerIdentityMismatch",
    });
  });
});

test("run correlation checks the runner report headers separately from its signed digest", async (t) => {
  for (const [field, value] of Object.entries({
    runId: "other-run",
    runnerId: "other-runner",
    challengeCommitment: differentDigest,
    testPlanVersion: "other-plan",
  })) {
    await t.test(field, () => {
      const result = { ...runResult, [field]: value };
      const raw = signedCompletion({
        resultDigest: controllerQualificationResultDigest(
          result,
          executedCases,
        ),
      });
      assert.throws(() => correlateRun(raw, result), {
        code: "ControllerIdentityMismatch",
      });
    });
  }
  await t.test("artifact digest changed after signing", () => {
    const result = {
      ...runResult,
      cases: runResult.cases.map((item) => ({
        ...item,
        artifactDigest: differentDigest,
      })),
    };
    assert.throws(() => correlateRun(signedCompletion(), result), {
      code: "ControllerIdentityMismatch",
    });
  });
});

test("run correlation enforces the pinned start window and the signed finish order and deadline", async (t) => {
  assert.equal(
    correlateRun(signedCompletion({ startedAt: 2299, finishedAt: 2299 })),
    "correlated",
  );
  for (const [name, changes] of Object.entries({
    "start before the supplied window": { startedAt: 1799 },
    "finish before start": { finishedAt: 1799 },
    "start at the deadline": { startedAt: 2300, finishedAt: 2300 },
    "finish at the deadline": { finishedAt: 2300 },
    "finish after the deadline": { finishedAt: 2301 },
  })) {
    await t.test(name, () => {
      assert.throws(() => correlateRun(signedCompletion(changes)), {
        code: "ControllerExpired",
      });
    });
  }
  await t.test("malformed or empty expected window", () => {
    for (const earliestStartedAt of [NaN, -1, 1800.5, 2300]) {
      assert.throws(
        () =>
          correlateRun(signedCompletion(), runResult, {
            ...runExpectation,
            earliestStartedAt,
          }),
        { code: "ControllerInvalidResponse" },
      );
    }
  });
});

test("run correlation preserves the canonical exact executed-case policy", async (t) => {
  const [migration, destinationMigration, signup] = runResult.cases;
  for (const [name, cases] of Object.entries({
    "duplicate case": [migration, migration, signup],
    "missing case": [migration, destinationMigration],
    "extra case": [
      migration,
      destinationMigration,
      signup,
      { ...signup, caseId: "other" },
    ],
    "unexpected case at the correct list length": [
      migration,
      destinationMigration,
      { ...signup, caseId: "other" },
    ],
    "skipped required case": [
      migration,
      destinationMigration,
      { ...signup, status: "skipped" },
    ],
    "wrong count": [migration, destinationMigration, { ...signup, count: 2 }],
    "intentionally skipped duplicate destination signup included": [
      migration,
      destinationMigration,
      signup,
      {
        ...signup,
        project: "cutover-at-destination",
        status: "skipped",
        count: 0,
      },
    ],
  })) {
    await t.test(name, () => {
      assert.throws(
        () => correlateRun(signedCompletion(), { ...runResult, cases }),
        {
          code: "ControllerInvalidResponse",
        },
      );
    });
  }
});

const qualificationScope = {
  revision: 1,
  requestKey: "qualification-request",
  method: "com.atproto.server.createAccount",
  intentDigest: digest,
  purpose: "staged-qualification",
  attemptId: "qualification-attempt-a",
  manifestDigest: digest,
  deployment: qualificationDeployment(statement),
};
const secondScope = {
  ...qualificationScope,
  attemptId: "qualification-attempt-b",
  requestKey: "second-qualification-request",
  intentDigest: differentDigest,
};
const writeKey = { hostId: "host", attemptId: "qualification-attempt-a" };
const secondWriteKey = { ...writeKey, attemptId: "qualification-attempt-b" };
const completedOutcome = (scope = qualificationScope) => ({
  scope: structuredClone(scope),
  state: "completed",
  resultDigest: digest,
});
const assertWriteCorrelation = (key, associations, outcomes, expected) =>
  assert.equal(
    controllerQualificationWriteOutcomeCorrelates(key, associations, outcomes),
    expected,
  );

test("per-write correlation isolates two attempts on the same host, revision and incarnation", () => {
  const associations = [qualificationScope, secondScope];
  const first = completedOutcome();
  const second = completedOutcome(secondScope);
  const swapped = completedOutcome({
    ...qualificationScope,
    attemptId: secondScope.attemptId,
  });
  assert.equal(correlateRun(), "correlated");
  assertWriteCorrelation(writeKey, associations, [first], true);
  assertWriteCorrelation(secondWriteKey, associations, [first], false);
  assertWriteCorrelation(writeKey, associations, [second], false);
  assertWriteCorrelation(secondWriteKey, associations, [second], true);
  assertWriteCorrelation(secondWriteKey, [qualificationScope], [second], false);
  assertWriteCorrelation(secondWriteKey, associations, [swapped], false);
  assertWriteCorrelation(writeKey, associations, [], false);
  assertWriteCorrelation(secondWriteKey, associations, [first, second], true);
});

test("per-write correlation requires both the host and qualification attempt ID", () => {
  const otherHostScope = {
    ...qualificationScope,
    deployment: { ...qualificationScope.deployment, hostId: "other-host" },
  };
  const otherHostKey = { ...writeKey, hostId: "other-host" };
  const first = completedOutcome();
  const other = completedOutcome(otherHostScope);
  const associations = [qualificationScope, otherHostScope];
  assertWriteCorrelation(writeKey, associations, [other], false);
  assertWriteCorrelation(otherHostKey, [qualificationScope], [other], false);
  assertWriteCorrelation(writeKey, associations, [other, first], true);
  assertWriteCorrelation(otherHostKey, associations, [other, first], true);
});

test("per-write correlation compares the full associated qualification scope", async (t) => {
  for (const [field, value] of Object.entries({
    requestKey: "other-request",
    method: "com.atproto.repo.uploadBlob",
    intentDigest: differentDigest,
    purpose: "staged-arrival",
    manifestDigest: differentDigest,
    revision: 2,
  })) {
    await t.test(field, () => {
      const outcome = completedOutcome({
        ...qualificationScope,
        [field]: value,
      });
      assertWriteCorrelation(writeKey, [qualificationScope], [outcome], false);
    });
  }
  for (const [field, value] of Object.entries({
    version: 2,
    issuer: "other-controller",
    audience: "other-fleet",
    controllerEpoch: "other-epoch",
    deploymentId: "other-deployment",
    revision: 2,
    serviceDid: "did:web:other.example",
    publicEndpoint: "https://other.example/",
    routeId: "other-route",
    generation: 4,
    imageDigest: differentDigest,
    configDigest: differentDigest,
    launcherDigest: differentDigest,
    incarnation: "other-process",
  })) {
    await t.test(`deployment ${field}`, () => {
      const scope = {
        ...qualificationScope,
        deployment: { ...qualificationScope.deployment, [field]: value },
      };
      assertWriteCorrelation(
        writeKey,
        [qualificationScope],
        [completedOutcome(scope)],
        false,
      );
    });
  }
});

test("per-write correlation refuses missing, malformed or ambiguous associations", async (t) => {
  const malformedScope = { ...qualificationScope, requestKey: undefined };
  const inconsistentRevision = { ...qualificationScope, revision: 2 };
  for (const [name, [associations, outcome]] of Object.entries({
    "missing association": [[], completedOutcome()],
    "ambiguous associations": [
      [qualificationScope, qualificationScope],
      completedOutcome(),
    ],
    "malformed same-key association": [
      [qualificationScope, malformedScope],
      completedOutcome(),
    ],
    "inconsistent associated revision": [
      [inconsistentRevision],
      completedOutcome(inconsistentRevision),
    ],
  })) {
    await t.test(name, () => {
      assertWriteCorrelation(writeKey, associations, [outcome], false);
    });
  }
});

test("per-write correlation refuses missing, unknown or ambiguous outcomes", async (t) => {
  const first = completedOutcome();
  const { resultDigest: _resultDigest, ...missingDigest } = first;
  const pending = { ...missingDigest, state: "pending" };
  for (const [name, outcomes] of Object.entries({
    "missing outcome": [],
    "unknown outcome state": [{ ...first, state: "unknown" }],
    "pending outcome": [pending],
    "uncertain outcome": [{ ...missingDigest, state: "uncertain" }],
    "completed outcome without a digest": [missingDigest],
    "ambiguous outcomes": [first, first],
    "conflicting same-key outcome": [first, pending],
    "unexpected outcome field": [{ ...first, authenticated: true }],
    "unexpected scope field": [
      completedOutcome({ ...qualificationScope, extra: true }),
    ],
  })) {
    await t.test(name, () => {
      assertWriteCorrelation(writeKey, [qualificationScope], outcomes, false);
    });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { InvalidRequestError } from "@atproto/oauth-provider/errors";
import { renderSignup } from "#entryway-ssr/account-registration";
import { mountSignupRoutes } from "../../../dist/src/features/account-registration/signup-routes.mjs";
import { fakeApp, fakeResponse } from "../../../tests/support/fake-http.mjs";

const email = "owner@example.test";
const row = {
  did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  status: "active",
  email,
};

function fixture({
  existing,
  createError,
  loginHint,
  savedIntent,
  // `random`-mode tests: the flow's stored mode, what handle validation says,
  // and how many creations fail because the handle was taken.
  handleMode,
  validate,
  takenCreations = 0,
  // A stored random handle under an earlier domain.
  assignedHandle,
  // How many creations fail because the handle's domain is no longer hosted,
  // and how many because the handle is no longer valid.
  unhostedCreations = 0,
  invalidCreations = 0,
  selectedPds = "placed",
  handleDomains = ["entryway.example.test"],
  invites = {},
} = {}) {
  const handlers = new Map();
  const created = [];
  const authenticatedCalls = [];
  const pages = [];
  const signupCalls = [];
  const flow = {
    id: "flow",
    requestUri: "request-uri",
    authEmail: email,
    ...(handleMode ? { handleMode } : {}),
    ...(assignedHandle ? { assignedHandle } : {}),
    parameters: {
      redirect_uri: "https://client.example.test/callback",
      login_hint: loginHint,
    },
  };
  let stored = { ...flow };
  mountSignupRoutes({
    app: fakeApp(handlers),
    db: {
      async get(namespace, key) {
        return namespace === "entryway:invites" ? (invites[key] ?? null) : null;
      },
      async transact(operation) {
        return await operation();
      },
    },
    config: { handleDomains },
    defaultHandleMode: async () => undefined,
    accounts: {
      handleDomains: async () => handleDomains,
      storage: {
        async listByEmail() {
          return existing ? [existing] : [];
        },
      },
      async validateHandle(handle) {
        await validate?.(handle);
      },
      async pendingRegistration() {
        return savedIntent ?? null;
      },
      async selectRegistrationPds() {
        return selectedPds;
      },
      async create(input) {
        created.push({ ...input });
        if (created.length <= unhostedCreations)
          throw Object.assign(
            new Error("This service does not host that handle domain"),
            { error: "UnsupportedDomain", status: 400 },
          );
        if (created.length <= unhostedCreations + invalidCreations)
          throw Object.assign(new Error("Invalid handle"), {
            error: "InvalidHandle",
            status: 400,
          });
        if (created.length <= takenCreations)
          throw Object.assign(new Error("Handle is taken"), {
            error: "HandleNotAvailable",
            status: 409,
          });
        if (createError) throw createError;
        return row;
      },
      ownership: {
        async pendingExternal() {
          return null;
        },
      },
    },
    accountAccess: {
      async requireBoundAccount() {
        return row;
      },
    },
    authentication: {
      async requireSession() {
        return { email, emailVerified: true, userId: "user" };
      },
    },
    flows: {
      async getFlow() {
        return { flow: { ...stored }, browser: {} };
      },
      async readFlow() {
        return { ...stored };
      },
      async save(next) {
        stored = { ...next };
      },
      pageForFlow(_res, title, _body, _flow, status) {
        pages.push({ title, status });
      },
      guarded: (handler) => handler,
      form() {},
    },
    signupForm: async (_flow, _browser, options) => {
      signupCalls.push(options);
      return { title: "Create your account", body: "<signup-form>" };
    },
    async authenticated(_req, _res, _flow, _browser, account, options) {
      authenticatedCalls.push({ account, options });
    },
  });
  return {
    authenticatedCalls,
    created,
    pages,
    signupCalls,
    get storedHandle() {
      return stored.assignedHandle;
    },
    submit: (handle = "owner.example.test", extra = {}) =>
      handlers.get("/auth/account")({ body: { handle, ...extra } }, {}),
  };
}

test("only a newly created account is marked as a new account for consent", async () => {
  const created = fixture();
  await created.submit();
  assert.equal(created.authenticatedCalls.length, 1);
  assert.equal(created.authenticatedCalls[0].options.newAccount, true);

  const returning = fixture({ existing: { ...row, status: "active" } });
  await returning.submit();
  assert.equal(returning.authenticatedCalls.length, 1);
  assert.notEqual(returning.authenticatedCalls[0].options.newAccount, true);
});

test("the form cannot choose the data server", async () => {
  const f = fixture();
  await f.submit(undefined, { pdsId: "chosen" });
  assert.equal(f.created[0].pdsId, "placed");
  assert.equal(f.created[0].pdsSelection, "implicit");

  const full = fixture({ selectedPds: null });
  await full.submit(undefined, { pdsId: "chosen" });
  assert.deepEqual(full.created, []);
  assert.deepEqual(
    full.pages.map(({ status }) => status),
    [409],
  );
});

test("a code bound to a data server chooses it, except for a saved signup", async () => {
  const invites = {
    bound: { code: "bound", hostId: "second" },
    unbound: { code: "unbound" },
    disabled: { code: "disabled", hostId: "second", disabled: true },
  };
  const placed = async (inviteCode, options = {}) => {
    const f = fixture({ invites, ...options });
    await f.submit(undefined, { inviteCode });
    return f.created[0]?.pdsId;
  };
  assert.equal(await placed("bound"), "second");
  for (const other of ["unbound", "disabled", "unknown", "", undefined])
    assert.equal(await placed(other), "placed", String(other));
  const savedIntent = {
    email,
    handle: "owner.example.test",
    pdsId: "original",
    recoveryKey: null,
    registrationIdentity: { kind: "better-auth", userId: "user", email },
  };
  assert.equal(await placed("bound", { savedIntent }), "original");
});

test("a bare signup name gets the hosted handle domain; a full handle is kept", async () => {
  const f = fixture();

  await f.submit(" Karma ");
  await f.submit("other.elsewhere.test");

  assert.deepEqual(
    f.created.map((input) => input.handle),
    ["karma.entryway.example.test", "other.elsewhere.test"],
  );
});

test("a failed signup re-renders the form with the failure status", async () => {
  const f = fixture({
    createError: Object.assign(new Error("Handle is taken"), { status: 409 }),
  });

  await f.submit();

  assert.deepEqual(f.authenticatedCalls, []);
  assert.deepEqual(f.pages, [{ title: "Create your account", status: 409 }]);
});

test("a signup for a requested handle or DID can only create that account", async () => {
  const sameHandle = fixture({ loginHint: "Owner.Example.Test" });
  await sameHandle.submit();
  assert.equal(sameHandle.created.length, 1);

  const otherHandle = fixture({ loginHint: "someone.example.test" });
  await assert.rejects(otherHandle.submit(), { status: 403 });
  assert.deepEqual(otherHandle.created, []);

  const otherDid = fixture({ loginHint: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" });
  await assert.rejects(otherDid.submit(), { status: 403 });
  assert.deepEqual(otherDid.created, []);
});

test("browser continuation retains saved selection shape from XRPC and legacy intents", async () => {
  for (const selection of ["implicit", "explicit", undefined]) {
    const savedIntent = {
      email,
      handle: "owner.example.test",
      pdsId: "original",
      recoveryKey: null,
      registrationIdentity: { kind: "better-auth", userId: "user", email },
      ...(selection ? { pdsSelection: selection } : {}),
    };
    for (const existing of [
      undefined,
      {
        ...row,
        status: "provisioning",
        handle: savedIntent.handle,
        pdsId: savedIntent.pdsId,
      },
    ]) {
      const f = fixture({ savedIntent, existing });
      await f.submit();
      assert.equal(f.created[0].pdsId, "original");
      assert.equal(f.created[0].pdsSelection, selection);
    }
  }
});

function lookupFixture({
  flow = { id: "flow", authEmail: email },
  session = { email, emailVerified: true, userId: "user" },
  validate,
  readFlowError,
  adminMode,
  handleDomains = ["entryway.example.test"],
} = {}) {
  const handlers = new Map();
  const validated = [];
  const pages = [];
  const signupCalls = [];
  mountSignupRoutes({
    app: fakeApp(handlers),
    db: {},
    config: { handleDomains },
    accounts: {
      handleDomains: async () => handleDomains,
      async validateHandle(handle) {
        validated.push(handle);
        await validate?.(handle, validated.length);
      },
    },
    accountAccess: {},
    authentication: {
      async requireSession() {
        return session;
      },
    },
    flows: {
      async loadBrowser() {
        return { deviceId: "device", csrf: "csrf" };
      },
      async readFlow(id) {
        if (readFlowError) throw readFlowError;
        if (id !== flow.id) throw new InvalidRequestError("Unknown flow");
        return flow;
      },
      async getFlow() {
        return { flow, browser: { csrf: "csrf" } };
      },
      pageForFlow(_res, title, body, _flow, status, policy) {
        pages.push({ title, body, status, policy });
      },
      guarded: (handler) => handler,
      form() {},
    },
    async signupForm(_flow, _browser, options) {
      signupCalls.push(options);
      return {
        title: "Create your account",
        body: `<form data-handle="${options?.handle ?? ""}">${options?.error ?? ""}</form>`,
        policy: { scriptNonce: "nonce" },
      };
    },
    async authenticated() {},
    defaultHandleMode: async () => adminMode,
  });
  return {
    validated,
    pages,
    signupCalls,
    async check(query) {
      const res = Object.assign(fakeResponse(), {
        json(body) {
          this.jsonBody = body;
          return this;
        },
      });
      let failure;
      await handlers.get("/auth/check-handle")({ query }, res, (error) => {
        failure = error;
      });
      return { res, failure };
    },
    generate: () => handlers.get("/auth/generate-handle")({ body: {} }, {}),
  };
}

test("the availability check answers truthfully and generically", async () => {
  const f = lookupFixture({
    validate(handle) {
      if (handle.startsWith("taken."))
        throw Object.assign(new Error("private detail"), {
          error: "HandleNotAvailable",
        });
      if (handle.startsWith("ab."))
        throw Object.assign(new Error("Invalid handle"), {
          error: "InvalidHandle",
        });
      if (handle.endsWith(".unhosted.example.test"))
        throw Object.assign(new Error("not hosted"), {
          error: "UnsupportedDomain",
        });
    },
  });

  const free = await f.check({ flow: "flow", handle: " Karma " });
  assert.equal(free.res.statusCode, 200);
  assert.deepEqual(free.res.jsonBody, { available: true });
  assert.equal(free.res.headers["Cache-Control"], "no-store");
  assert.deepEqual(f.validated, ["karma.entryway.example.test"]);

  const taken = await f.check({ flow: "flow", handle: "taken" });
  assert.deepEqual(taken.res.jsonBody, {
    available: false,
    reason: "unavailable",
  });
  const invalid = await f.check({ flow: "flow", handle: "ab" });
  assert.deepEqual(invalid.res.jsonBody, {
    available: false,
    reason: "invalid",
  });
  // A domain the operator removed after the page was drawn.
  const unhosted = await f.check({
    flow: "flow",
    handle: "karma.unhosted.example.test",
  });
  assert.deepEqual(unhosted.res.jsonBody, {
    available: false,
    reason: "invalid",
  });
});

test("a full handle is checked as typed and an unexpected failure is not reported as availability", async () => {
  const f = lookupFixture({
    validate() {
      throw new Error("database offline");
    },
  });

  const { res, failure } = await f.check({
    flow: "flow",
    handle: "alice.elsewhere.test",
  });

  assert.deepEqual(f.validated, ["alice.elsewhere.test"]);
  assert.equal(res.jsonBody, undefined);
  assert.equal(failure.message, "database offline");
});

test("malformed handle queries are refused before any lookup", async () => {
  const f = lookupFixture();
  for (const handle of [
    undefined,
    "",
    "   ",
    ["a", "b"],
    { nested: "x" },
    "a b",
    "caf\u00e9",
    "slash/handle",
    "x".repeat(254),
  ]) {
    const { res } = await f.check({ flow: "flow", handle });
    assert.equal(res.statusCode, 400, JSON.stringify(handle));
    assert.deepEqual(res.jsonBody, { error: "InvalidHandle" });
  }
  assert.deepEqual(f.validated, []);
});

test("the availability check needs a flow this browser owns, whose email is verified", async () => {
  const cases = [
    ["no flow in the query", {}, { flow: undefined }, 403],
    ["a flow list", {}, { flow: ["flow", "flow"] }, 403],
    ["an unknown flow", {}, { flow: "other" }, 403],
    [
      "a flow whose email is not verified yet",
      { flow: { id: "flow" } },
      {},
      403,
    ],
    ["no sign-in session", { session: null }, {}, 403],
    [
      "a session for another email",
      { session: { email: "other@example.test", emailVerified: true } },
      {},
      403,
    ],
    [
      "a session whose email is unverified",
      { session: { email, emailVerified: false } },
      {},
      403,
    ],
    [
      "an expired flow",
      { readFlowError: Object.assign(new Error("expired"), { status: 410 }) },
      {},
      410,
    ],
  ];
  for (const [name, options, query, status] of cases) {
    const f = lookupFixture(options);
    const { res } = await f.check({ flow: "flow", handle: "karma", ...query });
    assert.equal(res.statusCode, status, name);
    assert.deepEqual(res.jsonBody, { error: "InvalidFlow" }, name);
    assert.deepEqual(f.validated, [], name);
  }
});

test("a storage failure while reading the flow is passed on, not reported as a refusal", async () => {
  const f = lookupFixture({ readFlowError: new Error("database offline") });
  const { res, failure } = await f.check({ flow: "flow", handle: "karma" });
  assert.equal(failure.message, "database offline");
  assert.equal(res.jsonBody, undefined);
});

test("without the script, generating a handle returns the form with a free random handle", async () => {
  // The first two draws are taken; the third is free.
  const f = lookupFixture({
    flow: { id: "flow", authEmail: email, handleMode: "picker-with-random" },
    validate(_handle, call) {
      if (call < 3)
        throw Object.assign(new Error("taken"), {
          error: "HandleNotAvailable",
        });
    },
  });

  await f.generate();

  assert.equal(f.validated.length, 3);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [200],
  );
  assert.match(f.signupCalls[0].handle, /^[a-z][a-z0-9]{11,15}$/);
  assert.equal(
    f.validated.at(-1),
    `${f.signupCalls[0].handle}.entryway.example.test`,
  );
  assert.deepEqual(f.pages[0].policy, { scriptNonce: "nonce" });
});

test("generating a handle reports failure when every draw is taken", async () => {
  const f = lookupFixture({
    flow: { id: "flow", authEmail: email, handleMode: "picker-with-random" },
    validate() {
      throw Object.assign(new Error("taken"), { error: "HandleNotAvailable" });
    },
  });

  await f.generate();

  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [503],
  );
  assert.match(f.pages[0].body, /Could not find a free handle/);
});

test("generating a handle is offered only where the mode allows it", async () => {
  for (const [name, options] of [
    [
      "picker flow",
      { flow: { id: "flow", authEmail: email, handleMode: "picker" } },
    ],
    [
      "random flow",
      { flow: { id: "flow", authEmail: email, handleMode: "random" } },
    ],
    ["Admin default random", { adminMode: "random" }],
    ["Admin default picker", { adminMode: "picker" }],
  ]) {
    const f = lookupFixture(options);
    await assert.rejects(f.generate(), { message: /not offered/ }, name);
    assert.deepEqual(f.pages, [], name);
  }

  const allowed = lookupFixture({ adminMode: "picker-with-random" });
  await allowed.generate();
  assert.equal(allowed.pages.length, 1);

  const unverified = lookupFixture({
    flow: { id: "flow", handleMode: "picker-with-random" },
  });
  await assert.rejects(unverified.generate(), { message: /Verify your email/ });
});

const ASSIGNED = /^[a-z][a-z0-9]{11,15}\.entryway\.example\.test$/;

test("random mode creates the stored handle whatever the form submitted", async () => {
  const f = fixture({ handleMode: "random" });

  await f.submit("chosen");

  assert.equal(f.created.length, 1);
  assert.match(f.created[0].handle, ASSIGNED);
  assert.equal(f.created[0].handle, f.storedHandle);
  assert.equal(f.authenticatedCalls[0].options.newAccount, true);
});

test("a random-mode handle that failed to create is the same on the next attempt", async () => {
  const f = fixture({
    handleMode: "random",
    createError: Object.assign(new Error("Data server unavailable"), {
      status: 502,
    }),
  });

  await f.submit("one");
  await f.submit("two");

  assert.equal(f.created.length, 2);
  assert.equal(f.created[0].handle, f.created[1].handle);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [502, 502],
  );
});

test("a stored random handle that was taken is replaced, a bounded number of times", async () => {
  const f = fixture({ handleMode: "random", takenCreations: 2 });

  await f.submit();

  assert.equal(f.created.length, 3);
  assert.equal(new Set(f.created.map(({ handle }) => handle)).size, 3);
  assert.equal(f.storedHandle, f.created[2].handle);
  assert.equal(f.authenticatedCalls.length, 1);

  const hopeless = fixture({ handleMode: "random", takenCreations: 9 });
  await hopeless.submit();
  assert.equal(hopeless.created.length, 3);
  assert.deepEqual(hopeless.authenticatedCalls, []);
  assert.deepEqual(
    hopeless.pages.map(({ status }) => status),
    [409],
  );
});

test("random mode with no free handle renders the retry form and creates nothing", async () => {
  const f = fixture({
    handleMode: "random",
    validate() {
      throw Object.assign(new Error("taken"), { error: "HandleNotAvailable" });
    },
  });

  await f.submit("chosen");

  assert.deepEqual(f.created, []);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [503],
  );
  assert.equal(
    f.signupCalls[0].error,
    "Could not find a free handle. Try again.",
  );
});

test("a saved random-mode setup keeps its own handle", async () => {
  const savedIntent = {
    email,
    handle: "saved.entryway.example.test",
    pdsId: "original",
    recoveryKey: null,
    registrationIdentity: { kind: "better-auth", userId: "user", email },
  };
  const f = fixture({ handleMode: "random", savedIntent });

  await f.submit("chosen");

  assert.equal(f.created[0].handle, "saved.entryway.example.test");
});

test("random mode offers no availability lookup", async () => {
  for (const options of [
    { flow: { id: "flow", authEmail: email, handleMode: "random" } },
    { adminMode: "random" },
  ]) {
    const f = lookupFixture(options);
    const { res } = await f.check({ flow: "flow", handle: "karma" });
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.jsonBody, { error: "HandleChoiceNotOffered" });
    assert.deepEqual(f.validated, []);
  }
});

test("generating a handle passes on a failure that is not 'no free handle'", async () => {
  const f = lookupFixture({
    flow: { id: "flow", authEmail: email, handleMode: "picker-with-random" },
    validate() {
      throw new Error("database offline");
    },
  });

  await assert.rejects(f.generate(), { message: "database offline" });
  assert.deepEqual(f.pages, []);
  assert.deepEqual(f.signupCalls, []);
});

test("a failed replacement shows the retry form, not the taken handle", async () => {
  let draws = 0;
  const f = fixture({
    handleMode: "random",
    takenCreations: 1,
    validate() {
      draws += 1;
      if (draws > 1)
        throw Object.assign(new Error("taken"), {
          error: "HandleNotAvailable",
        });
    },
  });

  await f.submit();

  assert.equal(f.created.length, 1);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [503],
  );
  assert.match(f.signupCalls[0].error, /Could not find a free handle/);
});

test("a typed name gets the domain its page displayed, even after the list is reordered", async () => {
  const f = fixture({
    handleDomains: ["second.example.test", "first.example.test"],
  });

  // The page was rendered while first.example.test led the list.
  await f.submit("karma", { handleDomain: "first.example.test" });

  assert.deepEqual(
    f.created.map((input) => input.handle),
    ["karma.first.example.test"],
  );
});

test("a page that displayed a domain that is no longer hosted creates nothing", async () => {
  for (const handleDomain of ["removed.example.test", ["x"], "evil.test"]) {
    const f = fixture();

    await f.submit("karma", { handleDomain });

    assert.deepEqual(f.created, []);
    assert.deepEqual(f.authenticatedCalls, []);
    assert.deepEqual(
      f.pages.map(({ status }) => status),
      [409],
    );
  }
});

test("the availability check uses the domain its page displayed and refuses a removed one", async () => {
  const f = lookupFixture({
    handleDomains: ["second.example.test", "first.example.test"],
  });
  const query = { flow: "flow", handle: "karma" };

  const shown = await f.check({ ...query, domain: "first.example.test" });
  assert.deepEqual(shown.res.jsonBody, { available: true });
  assert.deepEqual(f.validated, ["karma.first.example.test"]);

  const removed = await f.check({ ...query, domain: "removed.example.test" });
  assert.deepEqual(removed.res.jsonBody, {
    available: false,
    reason: "invalid",
  });
  assert.deepEqual(f.validated, ["karma.first.example.test"]);
});

test("a random handle under a removed domain is replaced and shown before anything is created under it", async () => {
  const stale = "abcdefghijkl.removed.example.test";
  const f = fixture({
    handleMode: "random",
    assignedHandle: stale,
    unhostedCreations: 1,
  });

  await f.submit();

  assert.deepEqual(
    f.created.map(({ handle }) => handle),
    [stale],
  );
  assert.deepEqual(f.authenticatedCalls, []);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [400],
  );
  assert.match(f.storedHandle, ASSIGNED);
});

test("a random handle the service now calls invalid is replaced and shown before anything is created under it", async () => {
  const stale = "abcdefghijkl.removed.example.test";
  const f = fixture({
    handleMode: "random",
    assignedHandle: stale,
    invalidCreations: 1,
  });

  await f.submit();

  assert.deepEqual(
    f.created.map(({ handle }) => handle),
    [stale],
  );
  assert.deepEqual(f.authenticatedCalls, []);
  assert.deepEqual(
    f.pages.map(({ status }) => status),
    [400],
  );
  assert.match(f.storedHandle, ASSIGNED);
});

test("the signup page points people who already have an account to the email form", () => {
  const { body } = renderSignup({
    flow: "flow",
    csrf: "csrf",
    handle: {
      value: "",
      placeholder: "you",
      readonly: false,
      suffix: ".example.test",
      hint: "",
      suggestions: null,
    },
  });
  assert.match(
    body,
    /Have an account here\? <a href="\/recover\/email">Set your account email<\/a>/,
  );
});

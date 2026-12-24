import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { openTestDatabase } from "../../../tests/support/database-fixture.mjs";
import { createAccountAccess } from "../../../dist/src/accounts/account-access.mjs";
import { createBrowserFlow } from "../../../dist/src/http/browser-flow.mjs";
import { createConsent } from "../../../dist/src/features/oauth-authorization/consent.mjs";
import { createLoginForms } from "../../../dist/src/features/email-login/page.mjs";
import { mountEmailLogin } from "../../../dist/src/features/email-login/routes.mjs";
import { fakeApp, fakeResponse } from "../../../tests/support/fake-http.mjs";

async function fixture(t, { realForms = false } = {}) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const handlers = new Map();
  let sent = 0;
  const app = fakeApp(handlers);
  const browser = { deviceId: "test-browser" };
  const save = (flow) => db.set("auth-flows", flow.id, flow);
  const flows = {
    getFlow: async (req) => ({
      flow: await db.get("auth-flows", req.body.flow),
      browser,
    }),
    refreshFlow: async (flow) => db.get("auth-flows", flow.id),
    save,
    guarded: (fn) => fn,
    form: () => {},
    pageForFlow(res, title, body, flow, status = 200, options) {
      res.result = {
        status,
        title,
        body,
        email: flow.email,
        count: flow.otpRequestCount,
        options,
      };
    },
  };
  const authentication = {
    async sendSignInCode() {
      sent++;
    },
    async queueSignInCode() {
      return {
        async deliver() {
          sent++;
        },
      };
    },
  };
  const { startEmailCode } = mountEmailLogin({
    app,
    db,
    issuer: "https://entryway.example.test",
    flows,
    authentication,
    mail: { async supersedeOtp() {} },
    forms: realForms
      ? createLoginForms(flows)
      : {
          otpForm: (_flow, _browser, message) => message,
          loginForm: () => "",
          loginPage: (
            res,
            title,
            flow,
            _browser,
            { before = "", status } = {},
          ) => flows.pageForFlow(res, title, before, flow, status),
        },
  });
  const originalGet = db.get;
  db.get = async (namespace, key) => {
    const value = await originalGet(namespace, key);
    // Widen the former read/write gap. With a transaction the second request
    // cannot read this budget until the first reservation has committed.
    if (namespace === "otp-limits") await nextTurn();
    return value;
  };
  return {
    db,
    flows,
    authentication,
    startEmailCode,
    get sent() {
      return sent;
    },
    async flow(id, extra = {}) {
      const value = {
        id,
        deviceId: browser.deviceId,
        createdAt: new Date(),
        ...extra,
      };
      await save(value);
      return value;
    },
    async handoff(flow, body = {}) {
      const res = fakeResponse();
      await handlers.get("/auth/atmosphere-handoff")(
        { body: { flow: flow.id, ...body } },
        res,
      );
      return res;
    },
    async route(path, flow, body = {}) {
      const res = {};
      await handlers.get(path)({ body: { flow: flow.id, ...body } }, res);
      return res.result;
    },
    async request(flow, email) {
      const res = {};
      await handlers.get("/auth/email")(
        { body: { flow: flow.id, email } },
        res,
      );
      return res.result;
    },
  };
}

test("sign-in rejects nonstring and malformed email before reserving budgets or queuing mail", async (t) => {
  const f = await fixture(t);
  const flow = await f.flow("invalid-email", { email: "prior@example.com" });
  let queued = 0;
  f.authentication.queueSignInCode = async () => {
    queued++;
    return { async deliver() {} };
  };
  for (const email of [
    ["alice@example.com"],
    null,
    {},
    123,
    "a@b..c",
    `${"a".repeat(65)}@example.com`,
    {
      toString() {
        assert.fail("Email must not be coerced");
      },
    },
  ]) {
    await assert.rejects(f.request(flow, email), /Enter a valid email address/);
    assert.deepEqual(await f.db.get("auth-flows", flow.id), flow);
    assert.deepEqual(await f.db.list("otp-limits"), []);
    assert.equal(queued, 0);
    assert.equal(f.sent, 0);
  }
});

test("concurrent sign-in flows reserve the existing five-code normalized email budget atomically", async (t) => {
  const f = await fixture(t),
    email = "owner@example.test";
  await f.db.set(
    "otp-limits",
    `${email}/${Math.floor(Date.now() / 600_000)}`,
    4,
  );
  const a = await f.flow("a"),
    b = await f.flow("b");
  const results = await Promise.all([
    f.request(a, " OWNER@example.test "),
    f.request(b, email),
  ]);
  assert.deepEqual(results.map((row) => row.status).sort(), [200, 429]);
  assert.equal(f.sent, 1);
  assert.equal(
    (await f.db.list("otp-limits")).reduce((sum, row) => sum + row.value, 0),
    5,
  );
});

test("concurrent requests for one sign-in flow preserve count, cooldown and latest email intent", async (t) => {
  const f = await fixture(t),
    flow = await f.flow("shared", { otpRequestCount: 4 });
  const results = await Promise.all([
    f.request(flow, "first@example.test"),
    f.request(flow, "second@example.test"),
  ]);
  assert.deepEqual(results.map((row) => row.status).sort(), [200, 429]);
  assert.equal(f.sent, 1);
  const current = await f.db.get("auth-flows", flow.id);
  assert.equal(current.otpRequestCount, 5);
  assert.equal(current.email, results.find((row) => row.status === 200).email);
  assert.equal(
    (await f.db.list("otp-limits")).reduce((sum, row) => sum + row.value, 0),
    1,
  );
});

test("the code page masks the address after an automatic send, a resend and a typed address", async (t) => {
  const f = await fixture(t, { realForms: true }),
    flow = await f.flow("masked");
  const masked = (body, shown) => {
    assert.ok(body.includes(shown));
    assert.doesNotMatch(body, /(owner|other)@example\.test/);
  };
  const res = {};
  await f.startEmailCode(res, flow, {}, "owner@example.test", {
    maskEmail: true,
  });
  masked(res.result.body, "ow***@example.test");
  // The previous release reads this marker to mask its own code page.
  assert.equal((await f.db.get("auth-flows", flow.id)).maskEmail, true);

  const age = async () =>
    f.db.set("auth-flows", flow.id, {
      ...(await f.db.get("auth-flows", flow.id)),
      lastOtpSentAt: 0,
    });
  await age();
  const resent = await f.route("/auth/resend", flow);
  assert.equal(resent.status, 200);
  masked(resent.body, "ow***@example.test");

  await age();
  const typed = await f.request(flow, "other@example.test");
  assert.equal(typed.status, 200);
  masked(typed.body, "ot***@example.test");
  assert.equal(f.sent, 3);
});

test("automatic code requests spend their own per-account budget, never the email's shared one", async (t) => {
  const f = await fixture(t),
    email = "owner@example.test",
    did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  // Every hinted authorization starts a fresh flow, so per-flow limits reset.
  const automatic = async (id) => {
    const res = {};
    const result = await f.startEmailCode(res, await f.flow(id), {}, email, {
      maskEmail: true,
      automatic: { did },
    });
    return { result, rendered: res.result };
  };

  for (const id of ["hint-1", "hint-2"])
    assert.equal((await automatic(id)).rendered.status, 200);
  const refused = await automatic("hint-3");
  assert.deepEqual(
    [refused.result, refused.rendered, f.sent],
    ["auto-limit", undefined, 2],
  );

  const [row, ...others] = await f.db.list("otp-limits");
  assert.deepEqual(others, []);
  assert.ok(row.key.startsWith(`auto/${did}/`));
  assert.equal(row.value, 2);
  assert.equal((await f.request(await f.flow("typed"), email)).status, 200);
  assert.equal(f.sent, 3);
});

test("resending a code the user never typed the address for stays on the automatic budget until the address is typed", async (t) => {
  const f = await fixture(t),
    email = "owner@example.test",
    did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const flow = await f.flow("hinted");
  await f.startEmailCode({}, flow, {}, email, {
    maskEmail: true,
    automatic: { did },
  });
  const wait = async () =>
    f.db.set("auth-flows", flow.id, {
      ...(await f.db.get("auth-flows", flow.id)),
      lastOtpSentAt: 0,
    });
  const sharedRows = async () =>
    (await f.db.list("otp-limits")).filter(
      ({ key }) => !key.startsWith("auto/"),
    );

  await wait();
  assert.equal((await f.route("/auth/resend", flow)).status, 200);
  await wait();
  const refused = await f.route("/auth/resend", flow);
  assert.deepEqual([refused.status, f.sent, await sharedRows()], [429, 2, []]);

  assert.equal((await f.request(flow, email)).status, 200);
  await wait();
  assert.equal((await f.route("/auth/resend", flow)).status, 200);
  assert.deepEqual(
    (await sharedRows()).map(({ value }) => value),
    [2],
  );
});

test("a refused change of email never reveals the masked address it would replace", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("masked-cooldown");
  await f.startEmailCode({}, flow, {}, "owner@example.test", {
    maskEmail: true,
  });

  // Still inside the resend cooldown, so the new address is refused.
  const refused = await f.request(flow, "other@example.test");

  assert.equal(refused.status, 429);
  assert.doesNotMatch(refused.body, /owner@example\.test/);
});

test("a first masked code request refused by the email limit does not reveal that email", async (t) => {
  const f = await fixture(t, { realForms: true });
  const owner = "owner@example.test";
  await f.db.set(
    "otp-limits",
    `${owner}/${Math.floor(Date.now() / 600_000)}`,
    5,
  );
  const flow = await f.flow("masked-first");
  const res = {};
  await f.startEmailCode(res, flow, {}, owner, { maskEmail: true });
  assert.equal(res.result.status, 429);
  assert.doesNotMatch(res.result.body, /owner@example\.test/);
  // No code was sent, so the page offers the email form, not a resend.
  assert.doesNotMatch(res.result.body, /\/auth\/resend/);
  assert.match(res.result.body, /action="\/auth\/email"/);
  assert.match(res.result.body, /Too many codes were requested/);
});

test("refusals state the time left instead of a permanent limit", async (t) => {
  const f = await fixture(t, { realForms: true });
  const owner = "owner@example.test";
  // The resend cooldown: five seconds since the last code leaves three.
  const cooling = await f.flow("cooling", {
    email: owner,
    lastOtpSentAt: Date.now() - 2_000,
  });
  const cooldown = await f.route("/auth/resend", cooling);
  assert.equal(cooldown.status, 429);
  assert.match(
    cooldown.body,
    /Wait [23] seconds before requesting another code\./,
  );
  assert.doesNotMatch(cooldown.body, /Wait five seconds/);
  // The email budget: the window's remaining minutes.
  await f.db.set(
    "otp-limits",
    `${owner}/${Math.floor(Date.now() / 600_000)}`,
    5,
  );
  const limited = await f.flow("limited", {
    email: owner,
    lastOtpSentAt: 0,
  });
  const emailLimit = await f.route("/auth/resend", limited);
  assert.equal(emailLimit.status, 429);
  assert.match(
    emailLimit.body,
    /Too many codes were requested for this email\. Try again in (a minute|\d+ minutes)\./,
  );
  // The per-flow count: the sign-in can start again once the flow expires.
  const spent = await f.flow("spent", {
    email: owner,
    lastOtpSentAt: 0,
    otpRequestCount: 5,
  });
  const flowLimit = await f.route("/auth/resend", spent);
  assert.equal(flowLimit.status, 429);
  assert.match(
    flowLimit.body,
    /Too many code requests for this sign-in\. Start again in \d+ minutes\./,
  );
  assert.equal(f.sent, 0);
});

test("a refused send for a newly typed address shows the email form with that address, never the code form for the old one", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("change", {
    email: "old@example.test",
    lastOtpSentAt: Date.now(),
  });
  const refused = await f.request(flow, "new@example.test");
  assert.equal(refused.status, 429);
  assert.match(refused.body, /action="\/auth\/email"/);
  assert.match(refused.body, /value="new@example\.test"/);
  assert.match(
    refused.body,
    /Wait [1-5] seconds before requesting another code\./,
  );
  assert.doesNotMatch(
    refused.body,
    /action="\/auth\/verify"|action="\/auth\/resend"/,
  );
  assert.doesNotMatch(refused.body, /old@example\.test|\*\*\*@/);
  assert.equal(
    (await f.db.get("auth-flows", flow.id)).email,
    "old@example.test",
  );
});

test("a refused send for the address the flow holds keeps the code form, unless the address was a hint's", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("same", {
    email: "owner@example.test",
    lastOtpSentAt: Date.now(),
  });
  // A double click or a reload inside the cooldown: the code is still valid.
  const again = await f.request(flow, "owner@example.test");
  assert.equal(again.status, 429);
  assert.match(again.body, /action="\/auth\/verify"/);
  assert.match(again.body, /ow\*\*\*@example\.test/);
  assert.doesNotMatch(again.body, /owner@example\.test|action="\/auth\/email"/);

  // A hinted account's address: the page must not confirm a guess of it.
  const hinted = await f.flow("hinted", {
    email: "owner@example.test",
    automaticDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    lastOtpSentAt: Date.now(),
  });
  const guess = await f.request(hinted, "owner@example.test");
  assert.equal(guess.status, 429);
  assert.match(guess.body, /action="\/auth\/email"/);
  assert.match(guess.body, /value="owner@example\.test"/);
  assert.doesNotMatch(guess.body, /action="\/auth\/verify"|\*\*\*@/);
});

test("a send that fails before anything is committed offers the email form, and a failed resend the unchanged code form", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("undelivered", {
    email: "old@example.test",
    otpRequestCount: 1,
    lastOtpSentAt: 0,
  });
  f.authentication.queueSignInCode = async () => {
    throw new Error("queue unavailable");
  };

  const typed = await f.request(flow, "new@example.test");
  assert.equal(typed.status, 503);
  assert.match(typed.body, /action="\/auth\/email"/);
  assert.match(typed.body, /value="new@example\.test"/);
  assert.match(typed.body, /We could not send your code right now/);
  assert.doesNotMatch(typed.body, /action="\/auth\/verify"|\*\*\*@/);
  // Nothing changed in storage, so a resend continues the same code.
  const stored = await f.db.get("auth-flows", flow.id);
  assert.equal(stored.email, "old@example.test");
  assert.equal(stored.otpRequestCount, 1);
  const resend = await f.route("/auth/resend", flow);
  assert.equal(resend.status, 503);
  assert.match(resend.body, /action="\/auth\/verify"/);
  assert.match(resend.body, /o\*\*\*@example\.test/);
  assert.match(resend.body, /could not deliver your code/);
  assert.equal((await f.db.get("auth-flows", flow.id)).otpRequestCount, 1);

  // After the commit the code exists, so a failed delivery keeps the code page.
  f.authentication.queueSignInCode = async () => ({
    async deliver() {
      throw new Error("smtp unavailable");
    },
  });
  const committed = await f.route("/auth/resend", flow);
  assert.equal(committed.status, 503);
  assert.match(committed.body, /action="\/auth\/verify"/);
  assert.equal((await f.db.get("auth-flows", flow.id)).otpRequestCount, 2);
});

test("a resend shows the confirmation and keeps the address masked", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("masked-code", {
    email: "first@example.test",
    maskEmail: true,
    requestUri: "request",
    lastOtpSentAt: 0,
  });
  const page = await f.route("/auth/resend", flow);
  assert.equal(page.status, 200);
  assert.match(page.title, /^Enter your code$/);
  assert.match(
    page.body,
    /Sent! Make sure to use the new code; earlier ones no longer work\. It may\s+be in your spam folder\./,
  );
  assert.match(page.body, /fi\*\*\*@example\.test/);
  assert.doesNotMatch(page.body, /first@example\.test/);
  // The first code page masks too, typed or not.
  const first = await f.request(
    await f.flow("typed-code", { requestUri: "request" }),
    "second@example.test",
  );
  assert.equal(first.status, 200);
  assert.match(first.body, /se\*\*\*@example\.test/);
  assert.doesNotMatch(first.body, /second@example\.test/);
});

test("same-flow concurrent resend preserves the existing five-second cooldown below the flow limit", async (t) => {
  const f = await fixture(t, { realForms: true }),
    flow = await f.flow("cooldown", { email: "owner@example.test" });
  const results = await Promise.all([
    f.route("/auth/resend", flow),
    f.route("/auth/resend", flow),
  ]);
  assert.deepEqual(results.map((row) => row.status).sort(), [200, 429]);
  // The code form stays, heading included; the refusal shows next to the code.
  const refused = results.find((row) => row.status === 429);
  assert.equal(refused.title, "Enter your code");
  assert.match(
    refused.body,
    /Wait \d seconds? before requesting another code\./,
  );
  assert.equal((await f.db.get("auth-flows", flow.id)).otpRequestCount, 1);
  assert.equal(f.sent, 1);
});

test("paused SMTP holds no database transaction and cannot overwrite a newer sign-in flow intent", async (t) => {
  const f = await fixture(t),
    flow = await f.flow("intent");
  let entered,
    release,
    first = true;
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  const proceed = new Promise((resolve) => {
    release = resolve;
  });
  f.authentication.queueSignInCode = async () => ({
    async deliver() {
      if (first) {
        first = false;
        entered();
        await proceed;
      }
    },
  });
  const old = f.request(flow, "old@example.test");
  await ready;
  const persisted = await f.db.get("auth-flows", flow.id);
  await f.db.set("auth-flows", flow.id, {
    ...persisted,
    lastOtpSentAt: Date.now() - 5001,
  });
  const current = await f.request(flow, "current@example.test");
  assert.equal(current.status, 200);
  release();
  await old;
  const final = await f.db.get("auth-flows", flow.id);
  assert.equal(final.email, "current@example.test");
  assert.equal(final.otpRequestCount, 2);
});

test("fresh-flow validation failure retains its guarded error rather than becoming a mail failure", async (t) => {
  const f = await fixture(t),
    flow = await f.flow("expired");
  // Refresh uses the current persisted state, not the earlier request snapshot.
  const get = f.db.get;
  let reads = 0;
  f.db.get = async (namespace, key) => {
    if (namespace === "auth-flows" && ++reads === 2)
      throw Object.assign(Error("Sign-in expired"), { status: 410 });
    return get(namespace, key);
  };
  await assert.rejects(
    f.request(flow, "owner@example.test"),
    (error) => error.status === 410,
  );
  assert.equal(f.sent, 0);
});

function barrier() {
  let enter, release;
  const ready = new Promise((resolve) => {
    enter = resolve;
  });
  const proceed = new Promise((resolve) => {
    release = resolve;
  });
  return {
    ready,
    release,
    async pause() {
      enter();
      await proceed;
    },
  };
}

test("actual resend resolves the latest persisted email after an earlier flow read pauses", async (t) => {
  const f = await fixture(t),
    gate = barrier();
  const flow = await f.flow("resend", {
    email: "old@example.test",
    authEmail: "old@example.test",
    authDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    otpRequestCount: 1,
    lastOtpSentAt: Date.now() - 5001,
  });
  const get = f.db.get;
  let first = true;
  f.db.get = async (namespace, key) => {
    const value = await get(namespace, key);
    if (first && namespace === "auth-flows") {
      first = false;
      await gate.pause();
    }
    return value;
  };
  const old = f.route("/auth/resend", flow);
  await gate.ready;
  assert.equal((await f.request(flow, "current@example.test")).status, 200);
  const current = await f.db.get("auth-flows", flow.id);
  await f.db.set("auth-flows", flow.id, {
    ...current,
    lastOtpSentAt: Date.now() - 5001,
  });
  gate.release();
  assert.equal((await old).status, 200);
  const final = await f.db.get("auth-flows", flow.id);
  assert.equal(final.email, "current@example.test");
  assert.equal(final.otpRequestCount, 3);
  assert.equal(final.authEmail, undefined);
  assert.equal(final.authDid, undefined);
});

async function verificationFixture(
  t,
  stage,
  {
    inactivePrimary = false,
    primaryStatus = inactivePrimary ? "deactivated" : "active",
    inactiveSecond = false,
    standalone = false,
    loginHint,
    // What the random-handle provisioner answers; omitted, the form follows.
    provisioned,
  } = {},
) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const provisionCalls = [];
  const signupCalls = [];
  const gate = barrier(),
    handlers = new Map(),
    browser = { deviceId: "browser" };
  const row = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "old@example.test",
    handle: "owner.example.test",
    status: primaryStatus,
  };
  const secondRow = {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    email: "old@example.test",
    handle: "second.example.test",
    status: inactiveSecond ? "deactivated" : "active",
  };
  let boundRows = stage === "multiple-accounts" ? [row, secondRow] : [row];
  let session = null;
  let sent = 0;
  let cookies = 0;
  let loginEmailResolutions = 0;
  // Every queued code the routes superseded.
  const superseded = [];
  // Overrides the signup-eligibility answer, modelling a mailbox whose
  // bindings change after the code was verified.
  let resolutionOverride = null;
  let consentMembership;
  const checkedAccounts = [];
  const provider = {
    deviceManager: {
      async load() {
        return browser;
      },
    },
    checkLoginRequired: (membership) => membership.loginRequired === true,
    requestManager: { async get() {} },
    accountManager: {
      async getDeviceAccount(deviceId, did) {
        assert.equal(deviceId, browser.deviceId);
        return consentMembership === undefined
          ? { account: { did, handle: row.handle } }
          : consentMembership;
      },
      async upsertDeviceAccount(deviceId, did) {
        await db.set("fixture-device-accounts", deviceId, did);
      },
    },
  };
  const flows = createBrowserFlow({
    db,
    provider,
    config: {
      issuer: "https://entryway.example.test",
      clientUrl: "https://client.example.test",
    },
  });
  const getFlow = flows.getFlow;
  let pausedVerification = false;
  flows.getFlow = async (req, res) => {
    const loaded = await getFlow(req, res);
    if (
      stage === "verification" &&
      !pausedVerification &&
      req.body?.otp !== undefined
    ) {
      pausedVerification = true;
      await gate.pause();
    }
    return loaded;
  };
  const loadBrowser = flows.loadBrowser;
  flows.loadBrowser = async (req, res, rotate) => {
    const loaded = await loadBrowser(req, res, rotate);
    if (stage === "continuation" && rotate) await gate.pause();
    return loaded;
  };
  const accountAccess =
    stage === "multiple-accounts"
      ? createAccountAccess({
          async isVerifiedUserEmail({ userId, email }) {
            return userId === "verified-user" && email === "old@example.test";
          },
          async listBoundAccounts(userId) {
            return userId === "verified-user" ? boundRows : [];
          },
        })
      : {
          async requireBoundAccount(_identity, did) {
            const account = {
              ...row,
              did,
              ...(stage === "hint-race"
                ? { handle: "changed.example.test" }
                : {}),
            };
            checkedAccounts.push(account);
            return account;
          },
        };
  const { authenticated, getFreshDeviceAccount } = createConsent({
    pendingArrival: { isPending: async () => false },
    db,
    provider,
    flows,
    accountAccess,
    stores: {
      async account(did) {
        if (stage === "consent") await gate.pause();
        // The unbound stage models one account, so an answer for another DID
        // stays faithful to the requested DID.
        return (
          boundRows.find((candidate) => candidate.did === did) ?? {
            ...row,
            did,
          }
        );
      },
    },
  });
  const flow = await flows.newFlow(browser, {
    email: row.email,
    otpRequestCount: 1,
    lastOtpSentAt: Date.now() - 10_000,
    requestUri: standalone ? undefined : "request",
    clientId: "client-id",
    client: { trusted: false, name: "Example Client" },
    parameters: {
      redirect_uri: "https://client.example.test/callback",
      scope: "atproto transition:generic",
      state: "original-state",
      ...(loginHint ? { login_hint: loginHint } : {}),
    },
  });
  await db.set("browser", browser.deviceId, {
    csrf: "test-csrf",
    createdAt: new Date(),
  });
  const emailRoutes = mountEmailLogin({
    app: fakeApp(handlers),
    db,
    flows,
    authenticated,
    getFreshDeviceAccount,
    consentForm: async (flow, _browser, account) => ({
      title: "Authorize",
      body: `<form action="/auth/consent">${flow.id} ${account.did}</form>`,
      policy: { screen: "authorize" },
    }),
    authentication: {
      async queueSignInCode() {
        return {
          async deliver() {
            sent++;
          },
        };
      },
      async verifySignInCode({ email, otp }) {
        if (stage === "multiple-accounts" && otp !== "valid-proof")
          return { ok: false, status: 400 };
        const principal = {
          email,
          userId: "verified-user",
          emailVerified: true,
        };
        session = { ...principal, sessionId: "verified-session" };
        return {
          ok: true,
          principal,
          commitCookies() {
            cookies++;
          },
        };
      },
      async requireSession() {
        return session;
      },
    },
    mail: {
      async supersedeOtp({ email, type }) {
        superseded.push({ email, type });
      },
    },
    forms: createLoginForms(flows),
    async signupForm(_flow, _browser, options) {
      signupCalls.push(options);
      if (stage === "signup") await gate.pause();
      return { title: "Create your account", body: "Signup form" };
    },
    ...(provisioned
      ? {
          async provisionRandomHandleAccount(args) {
            provisionCalls.push(args);
            // A list answers one call each; anything else, every call.
            return Array.isArray(provisioned)
              ? provisioned.shift()
              : provisioned;
          },
        }
      : {}),
    getAccountSecurity: () => ({
      async assertLoginEmail(identity) {
        loginEmailResolutions++;
        if (resolutionOverride) return resolutionOverride;
        if (stage === "signup" || stage === "unbound")
          return { kind: "unbound" };
        if (stage === "repair-required")
          return { kind: "account-requires-repair" };
        if (stage === "multiple-accounts")
          return await accountAccess.resolveBoundAccounts(identity);
        return { kind: "single", account: row };
      },
    }),
  });
  return {
    db,
    flow,
    superseded,
    async resume(id = flow.id) {
      const res = fakeResponse();
      await emailRoutes.resumeFlow({}, res, await db.get("auth-flows", id), {
        ...browser,
        csrf: "test-csrf",
      });
      return res;
    },
    gate,
    provisionCalls,
    signupCalls,
    setConsentMembership(membership) {
      consentMembership = membership;
    },
    get cookies() {
      return cookies;
    },
    get sent() {
      return sent;
    },
    get loginEmailResolutions() {
      return loginEmailResolutions;
    },
    setResolution(kind) {
      resolutionOverride =
        kind === "repair-required"
          ? { kind: "account-requires-repair" }
          : kind === "multiple-accounts"
            ? { kind: "selection-required", accounts: [row, secondRow] }
            : { kind: "single", account: row };
    },
    get checkedAccounts() {
      return checkedAccounts;
    },
    removeBoundAccount(did) {
      boundRows = boundRows.filter((account) => account.did !== did);
    },
    async request(path, body) {
      const res = fakeResponse();
      await handlers.get(path)(
        {
          headers: { origin: "https://entryway.example.test" },
          body: { flow: flow.id, csrf: "test-csrf", ...body },
        },
        res,
        (error) => {
          throw error;
        },
      );
      return res;
    },
  };
}

for (const stage of ["verification", "continuation", "consent", "signup"]) {
  test(`valid proof paused at ${stage} cannot authenticate an obsolete flow or overwrite newer counters`, async (t) => {
    const f = await verificationFixture(t, stage);
    const old = f.request("/auth/verify", { otp: "controlled-proof" });
    await f.gate.ready;
    assert.equal(
      (await f.request("/auth/email", { email: "current@example.test" }))
        .statusCode,
      200,
    );
    f.gate.release();
    const rejected = await old;
    assert.equal(rejected.statusCode, 400);
    assert.match(rejected.body, /Use the latest code we sent\./);
    // The page names the address the latest code went to, masked as always.
    assert.match(rejected.body, /cu\*\*\*@example\.test/);
    assert.doesNotMatch(rejected.body, /current@example\.test/);
    assert.match(rejected.body, /action="\/auth\/verify"/);
    assert.match(rejected.body, /action="\/auth\/resend"/);
    assert.match(rejected.body, /name="flow" value="[^"]+"/);
    const current = await f.db.get("auth-flows", f.flow.id);
    assert.equal(current.email, "current@example.test");
    assert.equal(current.otpRequestCount, 2);
    assert.equal(current.authEmail, undefined);
    assert.equal(current.authDid, undefined);
    assert.equal(f.cookies, 0);
    assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
    // The retained flow accepts the current proof without resetting its budget.
    assert.equal(
      (await f.request("/auth/verify", { otp: "current-controlled-proof" }))
        .statusCode,
      200,
    );
    const recovered = await f.db.get("auth-flows", f.flow.id);
    assert.equal(recovered.authEmail, "current@example.test");
    assert.equal(recovered.otpRequestCount, 2);
    assert.equal(
      recovered.authDid,
      stage === "signup" ? undefined : "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    );
    assert.equal(f.cookies, 1);
  });
}

test("standalone verified login continues to the selected DID account page", async (t) => {
  const f = await verificationFixture(t, "standalone", { standalone: true });
  const selectedDid = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 303);
  assert.equal(
    response.redirectUrl,
    `/account?did=${encodeURIComponent(selectedDid)}`,
  );
  assert.equal(f.cookies, 1);
  assert.equal(
    await f.db.get("fixture-device-accounts", "browser"),
    selectedDid,
  );
  assert.equal(await f.db.get("auth-flows", f.flow.id), null);
});

test("inactive account continuation records the device sign-in its settings link requires", async (t) => {
  const f = await verificationFixture(t, "inactive-account", {
    inactivePrimary: true,
  });
  const selectedDid = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 403);
  assert.match(response.body, /Account unavailable/);
  assert.ok(
    response.body.includes(
      `href="/account?did=${encodeURIComponent(selectedDid)}"`,
    ),
  );
  assert.equal(f.cookies, 1);
  // The account console redirects to sign-in without fresh device membership,
  // so omitting it here would loop the settings link back to /login.
  assert.equal(
    await f.db.get("fixture-device-accounts", "browser"),
    selectedDid,
  );
});

test("verified multi-DID sign-in withholds bindings until OTP and continues only the explicitly chosen account", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  const invalid = await f.request("/auth/verify", { otp: "wrong-proof" });

  assert.equal(invalid.statusCode, 400);
  assert.doesNotMatch(
    invalid.body,
    /owner\.example\.test|second\.example\.test|did:plc:/,
  );
  assert.equal(f.loginEmailResolutions, 0);

  const verified = await f.request("/auth/verify", { otp: "valid-proof" });
  assert.equal(verified.statusCode, 200);
  assert.match(verified.body, /action="\/auth\/select"/);
  assert.match(verified.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.match(verified.body, /did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/);
  assert.match(verified.body, /owner\.example\.test/);
  assert.match(verified.body, /second\.example\.test/);
  assert.equal(f.loginEmailResolutions, 1);

  let current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authEmail, "old@example.test");
  assert.equal(current.authUserId, "verified-user");
  assert.equal(current.authDid, undefined);
  assert.equal(f.cookies, 1);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);

  const selectedDid = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const consent = await f.request("/auth/select", { did: selectedDid });
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, /action="\/auth\/consent"/);
  assert.match(consent.body, new RegExp(`name="did" value="${selectedDid}"`));
  current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authDid, selectedDid);
  assert.equal(current.requestUri, "request");
  assert.equal(current.clientId, "client-id");
  assert.equal(current.parameters.scope, "atproto transition:generic");
  assert.equal(current.parameters.state, "original-state");
  assert.equal(
    await f.db.get("fixture-device-accounts", "browser"),
    selectedDid,
  );

  assert.equal(current.authUserId, "verified-user");
  assert.match(consent.body, /action="\/auth\/choose"/);
});

test("another email starts a new flow while retaining the request and budgets", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  await f.request("/auth/select", { did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" });
  const old = await f.db.get("auth-flows", f.flow.id);
  const response = await f.request("/auth/another-account", {});
  // The POST answers with a redirect to the authorization entry, so a reload
  // resumes the replacement instead of re-posting the retired flow id.
  assert.equal(response.statusCode, 303);
  assert.equal(
    response.redirectUrl,
    `/oauth/authorize?client_id=${encodeURIComponent(old.clientId)}&request_uri=${encodeURIComponent(old.requestUri)}`,
  );
  const replacement = (await f.db.list("auth-flows")).find(
    ({ value }) => value.id !== old.id,
  )?.value;
  assert.ok(replacement);
  assert.equal(await f.db.get("auth-flows", old.id), null);
  assert.notEqual(replacement.id, old.id);
  for (const key of [
    "requestUri",
    "clientId",
    "otpRequestCount",
    "lastOtpSentAt",
  ])
    assert.equal(replacement[key], old[key]);
  assert.deepEqual(replacement.parameters, old.parameters);
  assert.deepEqual(replacement.client, old.client);
  assert.equal(
    new Date(replacement.createdAt).getTime(),
    new Date(old.createdAt).getTime(),
  );
  for (const key of ["email", "authEmail", "authUserId", "authDid"])
    assert.equal(replacement[key], undefined);
  // Going back supersedes the queued code, so it cannot verify anymore.
  assert.deepEqual(f.superseded, [
    { email: "old@example.test", type: "sign-in" },
  ]);
});

// The code page's "Use a different email" and the chooser's "Another account"
// reach this route before any email is verified, so it asks for no identity.
test("going back to the email form needs no verified identity and discards only the sign-in's state", async (t) => {
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const f = await verificationFixture(t, "multiple-accounts", {
    loginHint: "owner.example.test",
  });
  await f.db.set("auth-flows", f.flow.id, {
    ...f.flow,
    automaticDid: did,
    accountHint: did,
    consentDid: did,
  });
  const old = await f.db.get("auth-flows", f.flow.id);

  const response = await f.request("/auth/another-account", {});

  assert.equal(response.statusCode, 303);
  assert.equal(
    response.redirectUrl,
    `/oauth/authorize?client_id=${encodeURIComponent(old.clientId)}&request_uri=${encodeURIComponent(old.requestUri)}`,
  );
  const replacement = (await f.db.list("auth-flows")).find(
    ({ value }) => value.id !== old.id,
  )?.value;
  assert.ok(replacement);
  assert.equal(await f.db.get("auth-flows", old.id), null);
  // The PAR login_hint and the code counters stay: going back resets neither
  // the resend cooldown nor the per-flow limit, and the hint still binds.
  assert.equal(replacement.parameters.login_hint, "owner.example.test");
  assert.equal(replacement.otpRequestCount, old.otpRequestCount);
  assert.equal(replacement.lastOtpSentAt, old.lastOtpSentAt);
  for (const key of [
    "email",
    "authEmail",
    "authUserId",
    "authDid",
    "consentDid",
    "automaticDid",
    // An authorization's selected account is dropped too.
    "accountHint",
  ])
    assert.equal(replacement[key], undefined, key);
  // The replacement has no verified identity, so no account can be selected
  // with it; its Back only restarts the authorization at its entry.
  const select = await f.request("/auth/select", {
    flow: replacement.id,
    did,
  });
  assert.equal(select.statusCode, 400);
  assert.match(select.body, /Verified sign-in session expired/);
  const choose = await f.request("/auth/choose", { flow: replacement.id });
  assert.equal(choose.statusCode, 303);
  assert.match(
    choose.redirectUrl,
    /^\/oauth\/authorize\?client_id=client-id&request_uri=request$/,
  );
  assert.equal(f.sent, 0);
});

test("another email on a standalone sign-in redirects to a fresh login, keeping any account hint", async (t) => {
  const hinted = await verificationFixture(t, "multiple-accounts", {
    standalone: true,
  });
  const stored = await hinted.db.get("auth-flows", hinted.flow.id);
  await hinted.db.set("auth-flows", hinted.flow.id, {
    ...stored,
    accountHint: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  await hinted.request("/auth/verify", { otp: "valid-proof" });
  const hintedResponse = await hinted.request("/auth/another-account", {});
  // /login starts a fresh flow, so nothing is left behind to accumulate.
  assert.deepEqual(await hinted.db.list("auth-flows"), []);
  assert.equal(hintedResponse.statusCode, 303);
  assert.equal(
    hintedResponse.redirectUrl,
    `/login?did=${encodeURIComponent("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa")}`,
  );

  const plain = await verificationFixture(t, "multiple-accounts", {
    standalone: true,
  });
  await plain.request("/auth/verify", { otp: "valid-proof" });
  const plainResponse = await plain.request("/auth/another-account", {});
  assert.deepEqual(await plain.db.list("auth-flows"), []);
  assert.equal(plainResponse.statusCode, 303);
  assert.equal(plainResponse.redirectUrl, "/login");
});

test("a verified chooser can change its account before consent is granted", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  const first = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const second = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  await f.request("/auth/select", { did: first });

  const chooser = await f.request("/auth/choose", {});
  assert.equal(chooser.statusCode, 200);
  assert.match(chooser.body, new RegExp(`name="did" value="${first}"`));
  assert.match(chooser.body, new RegExp(`name="did" value="${second}"`));

  const consent = await f.request("/auth/select", { did: second });
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, new RegExp(`name="did" value="${second}"`));
  assert.doesNotMatch(consent.body, new RegExp(`name="did" value="${first}"`));
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authDid, second);
  assert.equal(current.authUserId, "verified-user");
});

test("Back from consent restarts when an account hint narrows a shared email to one account", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  const first = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  await f.request("/auth/select", { did: first });
  const current = await f.db.get("auth-flows", f.flow.id);
  await f.db.set("auth-flows", f.flow.id, { ...current, accountHint: first });

  const back = await f.request("/auth/choose", {});
  assert.equal(back.statusCode, 303);
  assert.match(
    back.redirectUrl,
    /^\/oauth\/authorize\?client_id=client-id&request_uri=request$/,
  );
  const replacement = (await f.db.list("auth-flows")).find(
    ({ value }) => value.id !== f.flow.id,
  )?.value;
  assert.ok(replacement);
  assert.equal(replacement.initialEntry, true);
  assert.equal(replacement.accountHint, undefined);
});

test("changing the chooser account requires the same verified user", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  await f.request("/auth/select", { did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" });
  const current = await f.db.get("auth-flows", f.flow.id);
  await f.db.set("auth-flows", f.flow.id, {
    ...current,
    authUserId: "another-user",
  });

  for (const path of ["/auth/choose", "/auth/select"]) {
    const response = await f.request(path, {
      did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.body, /Verified sign-in session expired/);
  }
  assert.equal(
    (await f.db.get("auth-flows", f.flow.id)).authDid,
    "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  );
});

test("shared-email account choice stays mandatory and is constrained to login_hint", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts", {
    loginHint: "second.example.test",
  });
  const verified = await f.request("/auth/verify", { otp: "valid-proof" });

  assert.equal(verified.statusCode, 200);
  assert.ok(verified.body.includes('action="/auth/select"'));
  assert.match(verified.body, /did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/);
  assert.doesNotMatch(verified.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(verified.body, /owner\.example\.test/);
  assert.match(verified.body, /second\.example\.test/);

  const sibling = await f.request("/auth/select", {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(sibling.statusCode, 400);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);

  const selected = await f.request("/auth/select", {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(selected.statusCode, 200);
  assert.match(selected.body, /did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/);
  assert.equal(
    (await f.db.get("auth-flows", f.flow.id)).authDid,
    "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  );
});

test("a DID hint selects the matching shared-email account", async (t) => {
  const did = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  const f = await verificationFixture(t, "multiple-accounts", {
    loginHint: did,
  });
  const verified = await f.request("/auth/verify", { otp: "valid-proof" });
  assert.equal(verified.statusCode, 200);
  assert.match(verified.body, new RegExp(did));
  assert.doesNotMatch(verified.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(verified.body, /owner\.example\.test/);
  // The hint narrows the chooser; the flow records only the choice.
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);
  const sibling = await f.request("/auth/select", {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(sibling.statusCode, 400);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
  const selected = await f.request("/auth/select", { did });
  assert.equal(selected.statusCode, 200);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, did);
  // A PAR login_hint binds the request to one account, so the consent page
  // offers no way back to another one.
  assert.match(selected.body, /method="post" action="\/auth\/consent"/);
  assert.doesNotMatch(selected.body, /formaction="\/auth\/choose"/);
  assert.doesNotMatch(selected.body, /another-account/);
  assert.equal(f.sent, 0);
});

test("a consent page offered after a binding is lost offers Back, which restarts at the entry instead of a one-account chooser", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });

  // One binding goes away between the chooser and the selection.
  f.removeBoundAccount("did:plc:bbbbbbbbbbbbbbbbbbbbbbbb");
  const selected = await f.request("/auth/select", {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(selected.statusCode, 200);
  // The real consent form, not the fixture's stub, which omits the method.
  assert.match(selected.body, /method="post" action="\/auth\/consent"/);
  assert.match(selected.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  // Without a PAR hint the page offers Back.
  assert.match(selected.body, /formaction="\/auth\/choose"/);
  // Back finds one linked account, so it restarts at the authorization entry
  // rather than showing a one-account chooser, and keeps the code counters.
  const back = await f.request("/auth/choose", {});
  assert.equal(back.statusCode, 303);
  assert.match(
    back.redirectUrl,
    /^\/oauth\/authorize\?client_id=client-id&request_uri=request$/,
  );
  const replacement = (await f.db.list("auth-flows")).find(
    ({ value }) => value.id !== f.flow.id,
  )?.value;
  assert.ok(replacement);
  assert.equal(replacement.initialEntry, true);
  assert.equal(replacement.otpRequestCount, f.flow.otpRequestCount);
  for (const key of ["authEmail", "authUserId", "authDid", "accountHint"])
    assert.equal(replacement[key], undefined, key);

  // A fresh code request on the same flow clears the recorded identity.
  const resent = await verificationFixture(t, "multiple-accounts");
  await resent.request("/auth/verify", { otp: "valid-proof" });
  assert.equal(
    (await resent.db.get("auth-flows", resent.flow.id)).authUserId,
    "verified-user",
  );
  await resent.request("/auth/email", { email: "old@example.test" });
  const reset = await resent.db.get("auth-flows", resent.flow.id);
  assert.equal(reset.authUserId, undefined);
});

test("an inactive chooser choice preserves verified identity so an active sibling can continue", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts", {
    inactiveSecond: true,
  });
  await f.request("/auth/verify", { otp: "valid-proof" });

  const unavailable = await f.request("/auth/select", {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(unavailable.statusCode, 403);
  const pending = await f.db.get("auth-flows", f.flow.id);
  assert.equal(pending.authEmail, "old@example.test");
  assert.equal(pending.authUserId, "verified-user");
  assert.equal(pending.authDid, undefined);
  // Device membership lets the inactive account open its settings to
  // reactivate; authDid stays unset, so it cannot continue the OAuth request.
  assert.equal(
    await f.db.get("fixture-device-accounts", "browser"),
    "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  );

  const activeDid = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const consent = await f.request("/auth/select", { did: activeDid });
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, new RegExp(`name="did" value="${activeDid}"`));
  assert.doesNotMatch(
    consent.body,
    /name="did" value="did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"/,
  );
  const selected = await f.db.get("auth-flows", f.flow.id);
  assert.equal(selected.authDid, activeDid);
  assert.equal(selected.authUserId, "verified-user");
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), activeDid);
});

test("chooser submission rejects a DID whose binding changed after proof", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  f.removeBoundAccount("did:plc:bbbbbbbbbbbbbbbbbbbbbbbb");

  const response = await f.request("/auth/select", {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.body, /not linked to this verified identity/i);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
});

test("chooser submission rejects foreign-flow and superseded-flow requests", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  const did = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";

  const stored = await f.db.get("auth-flows", f.flow.id);
  await f.db.set("auth-flows", "foreign-flow", {
    ...stored,
    id: "foreign-flow",
    deviceId: "another-browser",
  });
  const foreign = await f.request("/auth/select", {
    flow: "foreign-flow",
    did,
  });
  assert.equal(foreign.statusCode, 400);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);

  await f.request("/auth/resend", {});
  const superseded = await f.request("/auth/select", { did });
  assert.equal(superseded.statusCode, 400);
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authEmail, undefined);
  assert.equal(current.authUserId, undefined);
  assert.equal(current.authDid, undefined);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
});

test("live account binding is rechecked against login_hint before device freshness is updated", async (t) => {
  const f = await verificationFixture(t, "hint-race", {
    loginHint: "owner.example.test",
  });
  assert.equal(f.flow.parameters.login_hint, "owner.example.test");

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });
  assert.equal(response.statusCode, 400);
  assert.match(
    response.body,
    /Sign in to the account requested by this application/,
  );
  assert.equal(f.cookies, 0);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, undefined);
});

test("a verified unbound email whose account was provisioned automatically continues as a new account", async (t) => {
  const row = {
    did: "did:plc:cccccccccccccccccccccccc",
    email: "old@example.test",
    handle: "randomhandle1.example.test",
    status: "active",
  };
  const f = await verificationFixture(t, "unbound", {
    provisioned: { row },
  });

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.body, /Signup form/);
  assert.match(response.body, new RegExp(row.did));
  assert.equal(f.cookies, 1);
  assert.equal(f.provisionCalls.length, 1);
  assert.equal(f.provisionCalls[0].flow.authEmail, "old@example.test");
  assert.equal(f.provisionCalls[0].identity.userId, "verified-user");
  assert.equal((await f.db.get("auth-flows", f.flow.id)).authDid, row.did);
});

test("a failed automatic provisioning shows the signup form with its failure status", async (t) => {
  const f = await verificationFixture(t, "unbound", {
    provisioned: { error: "Could not find a free handle.", status: 503 },
  });

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 503);
  assert.match(response.body, /Signup form/);
  assert.equal(f.cookies, 1);
  assert.equal(
    (await f.db.get("auth-flows", f.flow.id)).authEmail,
    "old@example.test",
  );
});

test("reopening the authorization link retries an automatic creation that failed", async (t) => {
  const row = {
    did: "did:plc:cccccccccccccccccccccccc",
    email: "old@example.test",
    handle: "randomhandle1.example.test",
    status: "active",
  };
  const f = await verificationFixture(t, "unbound", {
    provisioned: [{ error: "Data server unavailable", status: 502 }, { row }],
  });
  const verified = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });
  assert.equal(verified.statusCode, 502);
  assert.match(verified.body, /Signup form/);

  const resumed = await f.resume();

  assert.equal(resumed.statusCode, 200);
  assert.doesNotMatch(resumed.body, /Signup form/);
  assert.match(resumed.body, new RegExp(row.did));
  assert.equal(f.provisionCalls.length, 2);
  assert.equal(f.provisionCalls[1].flow.authEmail, "old@example.test");
  assert.equal(f.provisionCalls[1].identity.userId, "verified-user");
});

test("reopening the authorization link shows the form when no automatic creation applies, with the failure status", async (t) => {
  const f = await verificationFixture(t, "unbound", {
    provisioned: [null, { error: "Data server unavailable", status: 502 }],
  });
  await f.request("/auth/verify", { otp: "controlled-proof" });

  const resumed = await f.resume();

  assert.equal(resumed.statusCode, 502);
  assert.match(resumed.body, /Signup form/);
});

test("a failed search for a free handle tells the signup form to offer a retry, at verification and on reopening", async (t) => {
  const failure = {
    error: "Could not find a free handle. Try again.",
    status: 503,
    unassigned: true,
  };
  const f = await verificationFixture(t, "unbound", {
    provisioned: [failure, failure],
  });

  const verified = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });
  const resumed = await f.resume();

  assert.equal(verified.statusCode, 503);
  assert.equal(resumed.statusCode, 503);
  assert.deepEqual(
    f.signupCalls.map(({ error, unassigned }) => ({ error, unassigned })),
    [
      { error: failure.error, unassigned: true },
      { error: failure.error, unassigned: true },
    ],
  );
});

test("an unbound DID login_hint cannot turn verified email into a different signup", async (t) => {
  const f = await verificationFixture(t, "unbound", {
    loginHint: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });

  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 403);
  assert.match(response.body, /not linked to the requested account/i);
  assert.doesNotMatch(response.body, /Signup form/);
  assert.equal(f.cookies, 0);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);

  // The page offers a way out: the same flow, so the request and restriction stay.
  assert.match(response.body, /<form method="post" action="\/auth\/email"/);
  assert.match(response.body, new RegExp(`name="flow" value="${f.flow.id}"`));
  const retried = await f.request("/auth/email", {
    email: "other@example.test",
  });
  assert.equal(retried.statusCode, 200);
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.email, "other@example.test");
  assert.equal(current.requestUri, "request");
  assert.equal(
    current.parameters.login_hint,
    "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  );
});

// Any page of an authorization flow can end in a redirect to the client (for
// example a signup consent skip), and the submitting page's form-action applies
// to that redirect. Which origins are emitted is tested at pageForFlow.
test("the code page allows the client's redirect origin as a form target only for an authorization flow", async (t) => {
  const authorization = await verificationFixture(t, "resend");
  const standalone = await verificationFixture(t, "resend", {
    standalone: true,
  });

  const withClient = await authorization.request("/auth/resend", {});
  const without = await standalone.request("/auth/resend", {});

  assert.match(withClient.body, /action="\/auth\/verify"/);
  assert.match(
    withClient.headers["Content-Security-Policy"],
    /form-action 'self' https:\/\/client\.example\.test;/,
  );
  assert.match(without.body, /action="\/auth\/verify"/);
  assert.match(
    without.headers["Content-Security-Policy"],
    /form-action 'self';/,
  );
});

test("an existing unbound account gets a repair page instead of signup", async (t) => {
  const f = await verificationFixture(t, "repair-required");
  const response = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });

  assert.equal(response.statusCode, 409);
  assert.match(response.body, /Account requires repair/);
  assert.match(response.body, /needs repair before sign-in can continue/);
  assert.match(
    response.body,
    /If your account's email was never confirmed.*<a href="\/recover\/email">Set your account email<\/a>/,
  );
  assert.match(response.body, /contact support for help/);
  assert.doesNotMatch(response.body, /Signup form/);
  assert.equal(f.cookies, 0);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authEmail, undefined);
  assert.equal(current.authDid, undefined);
});

test("consent association and final flow save roll back together before committing proof cookies", async (t) => {
  const f = await verificationFixture(t, "rollback");
  const set = f.db.set;
  f.db.set = async (namespace, key, value) => {
    if (namespace === "auth-flows" && value.authDid)
      throw Error("Controlled final flow write failure");
    return set(namespace, key, value);
  };
  const failed = await f.request("/auth/verify", { otp: "controlled-proof" });
  assert.equal(failed.statusCode, 500);
  assert.doesNotMatch(failed.body, /Controlled final flow write failure/);
  assert.equal(f.cookies, 0);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.authEmail, undefined);
  assert.equal(current.authDid, undefined);
  assert.equal(current.otpRequestCount, 1);
});

test("a newer resend for the same email invalidates a paused flow authentication result", async (t) => {
  const f = await verificationFixture(t, "verification");
  const old = f.request("/auth/verify", { otp: "controlled-proof" });
  await f.gate.ready;
  assert.equal((await f.request("/auth/resend", {})).statusCode, 200);
  f.gate.release();
  assert.equal((await old).statusCode, 400);
  const current = await f.db.get("auth-flows", f.flow.id);
  assert.equal(current.email, "old@example.test");
  assert.equal(current.otpRequestCount, 2);
  assert.equal(current.authEmail, undefined);
  assert.equal(current.authDid, undefined);
  assert.equal(f.cookies, 0);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
  assert.equal(
    (await f.request("/auth/verify", { otp: "current-controlled-proof" }))
      .statusCode,
    200,
  );
  assert.equal(f.cookies, 1);
});

test("refresh restores OTP, verified chooser and selected consent without sending a code", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  assert.match((await f.resume()).body, /action="\/auth\/verify"/);
  await f.request("/auth/verify", { otp: "valid-proof" });
  assert.match((await f.resume()).body, /action="\/auth\/select"/);
  const did = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
  await f.request("/auth/select", { did });
  const consent = await f.resume();
  assert.match(consent.body, /action="\/auth\/consent"/);
  assert.match(consent.body, new RegExp(did));
  f.setConsentMembership({ account: { did }, loginRequired: true });
  await assert.rejects(f.resume(), {
    message: "Sign in to this account first",
  });
  // No resume step queued or delivered a sign-in code.
  assert.equal(f.sent, 0);
});

test("remembered consent resumes only for a fresh active device account matching the hint", async (t) => {
  const f = await verificationFixture(t, "remembered-consent", {
    loginHint: "owner.example.test",
  });
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  await f.db.set("auth-flows", f.flow.id, { ...f.flow, consentDid: did });
  const account = { did, handle: "owner.example.test", deactivated: false };
  f.setConsentMembership({ account });
  const resumed = await f.resume();
  assert.equal(resumed.statusCode, 200);
  assert.match(resumed.body, /action="\/auth\/consent"/);
  assert.ok(resumed.body.includes(did));

  for (const membership of [
    null,
    { account, loginRequired: true },
    { account: { ...account, deactivated: true } },
    { account: { ...account, handle: "changed.example.test" } },
  ]) {
    f.setConsentMembership(membership);
    await assert.rejects(f.resume(), {
      message: "Sign in to this account first",
    });
  }
  assert.equal(f.sent, 0);
});

test("same mailbox reproof does not restore the retired chooser", async (t) => {
  const f = await verificationFixture(t, "multiple-accounts");
  await f.request("/auth/verify", { otp: "valid-proof" });
  const old = f.flow.id;
  const response = await f.request("/auth/another-account", {});
  assert.equal(response.statusCode, 303);
  const replacementId = (await f.db.list("auth-flows")).find(
    ({ value }) => value.id !== old,
  )?.value.id;
  assert.ok(replacementId);
  const send = await f.request("/auth/email", {
    flow: replacementId,
    email: "old@example.test",
  });
  assert.equal(send.statusCode, 200);
  const verified = await f.request("/auth/verify", {
    flow: replacementId,
    otp: "valid-proof",
  });
  assert.equal(verified.statusCode, 200);
  const stale = await f.request("/auth/select", {
    flow: old,
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(stale.statusCode, 400);
  assert.equal(
    (await f.db.get("auth-flows", replacementId)).authDid,
    undefined,
  );
  const valid = await f.request("/auth/select", {
    flow: replacementId,
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(valid.statusCode, 200);
});

test("refresh after single-account verification resumes at consent without a new code", async (t) => {
  // A stage the fixture does not gate: eligibility resolves to the single
  // binding without pausing any delivery or lookup.
  const f = await verificationFixture(t, "single");
  const verifiedPage = await f.request("/auth/verify", {
    otp: "controlled-proof",
  });
  const verified = await f.db.get("auth-flows", f.flow.id);
  assert.equal(verified.authEmail, "old@example.test");
  assert.equal(verified.authUserId, "verified-user");
  assert.equal(verified.authDid, "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  // The real consent page rendered after verification. Its Back restarts at
  // the authorization entry; the sign-in has no other account to choose.
  assert.match(verifiedPage.body, /method="post" action="\/auth\/consent"/);
  assert.match(verifiedPage.body, /formaction="\/auth\/choose"/);
  assert.doesNotMatch(verifiedPage.body, /another-account/);

  const consent = await f.resume();
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, /action="\/auth\/consent"/);
  assert.match(consent.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.equal(f.sent, 0);
  // The resume re-ran the eligibility resolution once (chooser identity
  // re-check) and queued no code.
  assert.equal(f.loginEmailResolutions, 2);
});

test("refresh after unbound verification resumes at the signup form without a new code", async (t) => {
  const f = await verificationFixture(t, "unbound");
  await f.request("/auth/verify", { otp: "controlled-proof" });
  const verified = await f.db.get("auth-flows", f.flow.id);
  assert.equal(verified.authEmail, "old@example.test");
  assert.equal(verified.authUserId, undefined);

  const signup = await f.resume();
  assert.equal(signup.statusCode, 200);
  assert.match(signup.body, /Signup form/);
  assert.equal(f.sent, 0);
  // The resume re-ran the eligibility resolution once.
  assert.equal(f.loginEmailResolutions, 2);
});

test("a pending account's verified email gets a session and the signup notice, never consent or a remembered device", async (t) => {
  const f = await verificationFixture(t, "single", {
    primaryStatus: "provisioning",
    loginHint: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  const verified = await f.request("/auth/verify", { otp: "controlled-proof" });
  const resumed = await f.resume();
  for (const shown of [verified, resumed]) {
    assert.equal(shown.statusCode, 200);
    assert.match(shown.body, /Signup form/);
    assert.doesNotMatch(shown.body, /action="\/auth\/(?:consent|select)"/);
  }
  assert.equal(f.cookies, 1);
  const flow = await f.db.get("auth-flows", f.flow.id);
  assert.equal(flow.authEmail, "old@example.test");
  assert.equal(flow.authDid, undefined);
  assert.equal(await f.db.get("fixture-device-accounts", "browser"), null);
});

test("a resumed signup resumes as chooser or consent once the mailbox gained a binding", async (t) => {
  const f = await verificationFixture(t, "unbound");
  await f.request("/auth/verify", { otp: "controlled-proof" });
  assert.equal(f.loginEmailResolutions, 1);

  // The mailbox now names one bound account.
  f.setResolution("single");
  const consent = await f.resume();
  assert.equal(consent.statusCode, 200);
  assert.match(consent.body, /action="\/auth\/consent"/);
  assert.match(consent.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  const resumed = await f.db.get("auth-flows", f.flow.id);
  assert.equal(resumed.authEmail, "old@example.test");
  assert.equal(resumed.authUserId, "verified-user");
  assert.equal(resumed.authDid, "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(f.sent, 0);

  // A mailbox bound to several accounts resumes at the chooser instead, and
  // the rendered chooser can complete: the identity is persisted, so the
  // selection passes the stored-user-id check and reaches consent without a
  // new code.
  const chooserFixture = await verificationFixture(t, "unbound");
  await chooserFixture.request("/auth/verify", { otp: "controlled-proof" });
  chooserFixture.setResolution("multiple-accounts");
  const chooser = await chooserFixture.resume();
  assert.equal(chooser.statusCode, 200);
  assert.match(chooser.body, /action="\/auth\/select"/);
  assert.match(chooser.body, /did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.match(chooser.body, /did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/);
  const selected = await chooserFixture.request("/auth/select", {
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(selected.statusCode, 200);
  assert.match(selected.body, /action="\/auth\/consent"/);
  assert.match(
    selected.body,
    new RegExp(`name="did" value="did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"`),
  );
  const bound = await chooserFixture.db.get(
    "auth-flows",
    chooserFixture.flow.id,
  );
  assert.equal(bound.authUserId, "verified-user");
  assert.equal(bound.authDid, "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(chooserFixture.sent, 0);

  // A hint matching none of the new bindings refuses with the same page
  // /auth/verify uses, never signup.
  const hintedFixture = await verificationFixture(t, "unbound", {
    loginHint: "third.example.test",
  });
  await hintedFixture.request("/auth/verify", { otp: "controlled-proof" });
  hintedFixture.setResolution("multiple-accounts");
  const before = await hintedFixture.db.get(
    "auth-flows",
    hintedFixture.flow.id,
  );
  const mismatch = await hintedFixture.resume();
  assert.equal(mismatch.statusCode, 403);
  assert.match(mismatch.body, /not linked to the requested account/);
  assert.doesNotMatch(mismatch.body, /Signup form/);
  assert.equal(hintedFixture.sent, 0);
  // The refusal saved nothing: the record is exactly as verification left it.
  assert.deepEqual(
    await hintedFixture.db.get("auth-flows", hintedFixture.flow.id),
    before,
  );
});

test("a resumed signup still refuses a mailbox whose account needs repair", async (t) => {
  const f = await verificationFixture(t, "unbound");
  await f.request("/auth/verify", { otp: "controlled-proof" });
  f.setResolution("repair-required");
  const repair = await f.resume();
  assert.equal(repair.statusCode, 409);
  assert.match(repair.body, /Account requires repair/);
  assert.match(repair.body, /needs repair before sign-in can continue/);
  assert.match(
    repair.body,
    /If your account's email was never confirmed.*<a href="\/recover\/email">Set your account email<\/a>/,
  );
  assert.match(repair.body, /contact support for help/);
  assert.doesNotMatch(repair.body, /Signup form/);
  assert.equal(f.sent, 0);
});

const handoffTarget =
  "https://client.example.test/atmosphere?mode=signin&iss=old";

test("the Atmosphere hand-off redirects to the client's URL with handle, issuer and state", async (t) => {
  const f = await fixture(t);
  const flow = await f.flow("handoff", {
    requestUri: "request-uri",
    handleLoginUrl: handoffTarget,
    parameters: { state: "client state/1" },
  });

  const res = await f.handoff(flow, { handle: "  alice.bsky.social " });

  assert.equal(res.statusCode, 303);
  const location = new URL(res.redirectUrl);
  assert.equal(
    location.origin + location.pathname,
    "https://client.example.test/atmosphere",
  );
  // The client's own parameters stay; the reserved ones are overwritten.
  assert.equal(location.searchParams.get("mode"), "signin");
  assert.deepEqual(location.searchParams.getAll("iss"), [
    "https://entryway.example.test",
  ]);
  assert.equal(location.searchParams.get("handle"), "alice.bsky.social");
  assert.equal(location.searchParams.get("state"), "client state/1");
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.headers["Referrer-Policy"], "no-referrer");
});

test("the Atmosphere hand-off drops a client-supplied state when the request has none", async (t) => {
  const f = await fixture(t);
  const flow = await f.flow("handoff-no-state", {
    requestUri: "request-uri",
    handleLoginUrl: `${handoffTarget}&state=forged`,
    parameters: {},
  });

  const res = await f.handoff(flow, { handle: "alice.bsky.social" });

  assert.equal(new URL(res.redirectUrl).searchParams.has("state"), false);
});

test("the Atmosphere hand-off refuses a missing or unsafe target and an unusable handle", async (t) => {
  const f = await fixture(t);
  const withTarget = await f.flow("handoff-target", {
    requestUri: "request-uri",
    handleLoginUrl: handoffTarget,
    parameters: {},
  });
  for (const extra of [
    { requestUri: "request-uri" },
    { requestUri: "request-uri", handleLoginUrl: "javascript:alert(1)" },
    // A standalone sign-in has no client to hand off to.
    { handleLoginUrl: handoffTarget },
  ]) {
    const flow = await f.flow(
      `handoff-refused-${JSON.stringify(extra).length}`,
      extra,
    );
    await assert.rejects(
      f.handoff(flow, { handle: "alice.bsky.social" }),
      /not available/,
    );
  }
  for (const handle of [
    undefined,
    "",
    "   ",
    ["a.example"],
    "a\nb.example",
    "a".repeat(256),
  ])
    await assert.rejects(
      f.handoff(withTarget, { handle }),
      /Enter your Atmosphere handle/,
    );
});

test("the Atmosphere hand-off ignores a target posted with the form", async (t) => {
  const f = await fixture(t);
  const flow = await f.flow("handoff-posted-target", {
    requestUri: "request-uri",
    handleLoginUrl: handoffTarget,
    parameters: {},
  });

  const res = await f.handoff(flow, {
    handle: "alice.bsky.social",
    handleLoginUrl: "https://evil.example.test/",
  });

  assert.equal(new URL(res.redirectUrl).origin, "https://client.example.test");
});

test("an authorization flow's code pages carry one nonced heartbeat and the policy it needs", async (t) => {
  const f = await fixture(t, { realForms: true });
  const flow = await f.flow("oauth-heartbeat", {
    requestUri: "request",
    email: "owner@example.test",
  });
  const pages = [
    await f.route("/auth/resend", flow),
    // Refused by the cooldown, still the code page.
    await f.route("/auth/resend", flow),
  ];

  assert.deepEqual(
    pages.map((rendered) => rendered.status),
    [200, 429],
  );
  for (const rendered of pages) {
    const nonces = [...rendered.body.matchAll(/<script nonce="([^"]+)">/g)].map(
      (match) => match[1],
    );
    assert.ok(nonces.length >= 1);
    assert.equal(new Set(nonces).size, 1);
    assert.equal(rendered.body.match(/data-ping-url="/g)?.length, 1);
    assert.deepEqual(rendered.options, {
      scriptNonce: nonces[0],
      connectSelf: true,
    });
  }
});

test("a standalone sign-in's code page and an authorization flow's email form get no heartbeat", async (t) => {
  const f = await fixture(t, { realForms: true });
  const standalone = await f.flow("standalone-code", {
    email: "owner@example.test",
  });
  const rendered = await f.route("/auth/resend", standalone);
  assert.equal(rendered.status, 200);
  assert.doesNotMatch(rendered.body, /data-par-heartbeat|data-ping-url/);
  assert.equal(rendered.options?.connectSelf, undefined);

  // Nothing was sent, so the refusal shows the email form, not a code page.
  const unsent = await f.flow("oauth-unsent", {
    requestUri: "request",
    otpRequestCount: 5,
  });
  const refused = await f.request(unsent, "owner@example.test");
  assert.equal(refused.status, 429);
  assert.doesNotMatch(refused.body, /data-par-heartbeat|data-ping-url/);
  assert.equal(refused.options?.connectSelf, undefined);
});

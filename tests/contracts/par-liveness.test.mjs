import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { fakeApp, fakeResponse } from "../support/fake-http.mjs";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createBrowserFlow } from "../../dist/src/http/browser-flow.mjs";
import { createLoginForms } from "../../dist/src/features/email-login/page.mjs";
import { mountEmailLogin } from "../../dist/src/features/email-login/routes.mjs";
import { mountSignupRoutes } from "../../dist/src/features/account-registration/signup-routes.mjs";
import { authorizationRedirect } from "../../dist/src/features/oauth-authorization/redirect.mjs";

const issuer = "https://entryway.example.test";
const clientId = "https://client.example.test/metadata.json";
const requestId = "par-request";
const requestUri = `urn:ietf:params:oauth:request_uri:${requestId}`;
const parameters = {
  redirect_uri: "https://client.example.test/callback",
  scope: "atproto",
  state: "client-state",
};
const csrf = "test-csrf";
const lapsed = () => new Date(Date.now() - 16 * 60_000);

// A request carrying the browser's device cookies, as the real provider reads them.
const cookieHeader = (res) =>
  [res.setHeaders["Set-Cookie"] ?? []]
    .flat()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

async function fixture(t, { requestExpiresIn = 60_000, flow = {} } = {}) {
  const { RequestManager } =
    await import("../../node_modules/@atproto/oauth-provider/dist/request/request-manager.js");
  const { DeviceManager } =
    await import("../../node_modules/@atproto/oauth-provider/dist/device/device-manager.js");
  const db = await openTestDatabase();
  t.after(() => db.close());
  const stores = createOAuthStores(db, { get: async () => null }, {});
  const requestManager = new RequestManager(stores, null, null, {}, {});
  // The provider's own device manager over our device store, so cookies,
  // session rotation and device rows behave as in production.
  const deviceManager = new DeviceManager(stores, {
    cookie: { secure: false },
  });
  const provider = { deviceManager, requestManager };
  const flows = createBrowserFlow({
    db,
    config: { issuer, clientUrl: "https://client.example.test" },
    provider,
    stores,
    redirectAuthorizationError: (res, error) =>
      authorizationRedirect(res, issuer, error.parameters, error.toJSON()),
  });
  const respond = () => {
    const res = fakeResponse();
    const set = res.set;
    res.set = function (header, value) {
      return set.call(
        this,
        typeof header === "string" ? { [header]: value } : header,
      );
    };
    res.type = function (type) {
      this.contentType = type;
      return this;
    };
    res.setHeaders = {};
    res.getHeader = (name) => res.setHeaders[name];
    res.setHeader = (name, value) => {
      res.setHeaders[name] = value;
    };
    return res;
  };
  const requestFrom = (cookie, extra) => ({
    headers: {
      origin: issuer,
      "user-agent": "test-agent",
      ...(cookie ? { cookie } : {}),
    },
    socket: { remoteAddress: "127.0.0.1", remotePort: 4000 },
    ...extra,
  });
  // A browser the way a first page load makes it: device, cookies, CSRF row.
  const newBrowser = async () => {
    const res = respond();
    const { deviceId } = await deviceManager.load(requestFrom(), res);
    await db.set("browser", deviceId, { csrf, createdAt: new Date() });
    return { deviceId, cookie: cookieHeader(res), csrf };
  };
  const owner = await newBrowser();
  await stores.createRequest(requestId, {
    clientId,
    deviceId: null,
    did: null,
    code: null,
    parameters,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const authFlow = await stores.admitAuthorization(
    clientId,
    owner.deviceId,
    () => requestManager.peekClientId(requestUri),
    async ({ requestId: recordId, owner: entryOwner }) => {
      const created = await flows.newFlow(
        { deviceId: owner.deviceId },
        {
          requestUri,
          requestRecordId: recordId,
          requestOwner: entryOwner,
          clientId,
          parameters,
          email: "owner@example.test",
          ...flow,
        },
      );
      await flows.bindFlow(created);
      return created;
    },
  );
  // Admission refuses an already expired request, so the clock runs out after it.
  await stores.updateRequest(requestId, {
    expiresAt: new Date(Date.now() + requestExpiresIn),
  });

  const handlers = new Map();
  const app = fakeApp(handlers);
  const queued = [];
  const verified = [];
  const authentication = {
    async queueSignInCode(email) {
      queued.push(email);
      return { async deliver() {} };
    },
    async verifySignInCode(input) {
      verified.push(input);
      return { ok: false };
    },
    async requireSession() {
      return null;
    },
  };
  mountEmailLogin({
    app,
    db,
    authentication,
    mail: { async supersedeOtp() {} },
    flows,
    forms: createLoginForms(),
  });
  mountSignupRoutes({
    app,
    db,
    authentication,
    flows,
    accounts: {},
    accountAccess: {},
    signupForm: async () => ({ title: "", body: "" }),
    authenticated: async () => {},
  });

  return {
    db,
    stores,
    flows,
    owner,
    newBrowser,
    flow: authFlow,
    queued,
    verified,
    async post(
      path,
      { id = authFlow.id, as = owner, csrf: token, query, ...extra } = {},
    ) {
      const res = respond();
      await handlers.get(path)(
        requestFrom(as.cookie, {
          query,
          body: {
            flow: id,
            csrf: token ?? as.csrf,
            otp: "12345678",
            email: "owner@example.test",
            ...extra,
          },
        }),
        res,
      );
      return res;
    },
    async ping({ id = authFlow.id, cookie = owner.cookie } = {}) {
      const res = respond();
      await handlers.get("/auth/ping")(
        requestFrom(cookie, { query: { flow: id } }),
        res,
      );
      return { res, body: JSON.parse(res.body) };
    },
    // Every row a ping could touch on the device and browser side.
    async sessionRows() {
      return {
        devices: await db.list("oauth:devices"),
        browsers: await db.list("browser"),
      };
    },
  };
}

const redirectTo = (res) => new URL(res.redirectUrl);

function assertClientExit(res) {
  assert.equal(res.statusCode, 303);
  const location = redirectTo(res);
  assert.equal(
    `${location.origin}${location.pathname}`,
    parameters.redirect_uri,
  );
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(
    location.searchParams.get("error_description"),
    "Sign-in session expired",
  );
  assert.equal(location.searchParams.get("iss"), issuer);
  assert.equal(location.searchParams.get("state"), parameters.state);
}

test("ping renews only the request's inactivity window and reports it alive", async (t) => {
  const f = await fixture(t, { requestExpiresIn: 1_000 });
  const flowBefore = await f.db.get("auth-flows", f.flow.id);
  const limitsBefore = await f.db.list("otp-limits");
  const requestBefore = await f.stores.readRequest(requestId);

  const { res, body } = await f.ping();

  assert.deepEqual(body, { ok: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.ok(
    new Date((await f.stores.readRequest(requestId)).expiresAt) >
      new Date(requestBefore.expiresAt).getTime() + 60_000,
  );
  assert.deepEqual(await f.db.get("auth-flows", f.flow.id), flowBefore);
  assert.deepEqual(await f.db.list("otp-limits"), limitsBefore);
  assert.deepEqual(f.queued, []);
});

test("ping leaves the device session alone: no cookie, no rotation, no new rows", async (t) => {
  const f = await fixture(t);
  // An old session is what makes the provider's own load() rotate it.
  const device = await f.db.get("oauth:devices", f.owner.deviceId);
  await f.db.set("oauth:devices", f.owner.deviceId, {
    ...device,
    lastSeenAt: new Date(Date.now() - 3_600_000),
  });
  const before = await f.sessionRows();

  const { res, body } = await f.ping();

  assert.deepEqual(body, { ok: true });
  assert.equal(res.setHeaders["Set-Cookie"], undefined);
  assert.deepEqual(await f.sessionRows(), before);

  // A request without cookies can only be told the flow is gone, and creates nothing.
  const cookieless = await f.ping({ cookie: "" });
  assert.deepEqual(cookieless.body, { ok: false, reason: "flow_expired" });
  assert.equal(cookieless.res.setHeaders["Set-Cookie"], undefined);
  assert.deepEqual(await f.sessionRows(), before);
});

test("ping reports an expired request as par_expired", async (t) => {
  const f = await fixture(t, { requestExpiresIn: -1_000 });
  const { res, body } = await f.ping();
  assert.deepEqual(body, { ok: false, reason: "par_expired" });
  assert.equal(res.headers["Cache-Control"], "no-store");
  // The provider removed the dead request; the heartbeat keeps answering.
  assert.deepEqual((await f.ping()).body, {
    ok: false,
    reason: "par_expired",
  });
});

test("ping reports a lapsed flow without renewing its request", async (t) => {
  const f = await fixture(t, { requestExpiresIn: 1_000 });
  await f.db.set("auth-flows", f.flow.id, { ...f.flow, createdAt: lapsed() });
  const before = (await f.stores.readRequest(requestId)).expiresAt;

  assert.deepEqual((await f.ping()).body, {
    ok: false,
    reason: "flow_expired",
  });
  assert.deepEqual((await f.stores.readRequest(requestId)).expiresAt, before);
});

test("ping answers an unknown flow, another browser's flow and a standalone flow without detail", async (t) => {
  const f = await fixture(t);
  await f.db.set("auth-flows", "standalone", {
    id: "standalone",
    deviceId: f.owner.deviceId,
    createdAt: new Date(),
  });
  assert.deepEqual((await f.ping({ id: "missing" })).body, {
    ok: false,
    reason: "flow_expired",
  });
  assert.deepEqual((await f.ping({ id: "standalone" })).body, {
    ok: false,
    reason: "no_par",
  });
  const other = await f.newBrowser();
  assert.deepEqual((await f.ping({ cookie: other.cookie })).body, {
    ok: false,
    reason: "flow_expired",
  });
});

test("ping reports a session it cannot match as transient without logging a failure", async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, "error", () => {});
  const other = await f.newBrowser();
  // The owner's device with a session id the store does not hold, as when
  // another request has just rotated it.
  const stale = `${f.owner.cookie.split("; ")[0]}; ${other.cookie.split("; ")[1]}`;
  const { res, body } = await f.ping({ cookie: stale });
  assert.deepEqual(body, { ok: false, reason: "transient" });
  assert.equal(res.statusCode, 503);
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(log.mock.callCount(), 0);
});

test("ping logs a store failure with a stable code only and answers transient", async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, "error", () => {});
  f.db.get = async () => {
    throw new Error("secret-detail user@example.test");
  };

  const { res, body } = await f.ping();

  assert.deepEqual(body, { ok: false, reason: "transient" });
  assert.equal(res.statusCode, 503);
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  assert.equal(JSON.parse(line).event, "par.ping-failed");
  assert.equal(JSON.parse(line).code, "RequestFailed");
  assert.doesNotMatch(line, /secret-detail|example\.test/);
});

test("abort returns the client to its validated redirect_uri and retires the flow and request", async (t) => {
  const f = await fixture(t);

  assertClientExit(await f.post("/auth/abort"));

  assert.equal(await f.db.get("auth-flows", f.flow.id), null);
  assert.equal(await f.stores.readRequest(requestId), null);
});

test("abort works for a flow whose lifetime and request have lapsed", async (t) => {
  const f = await fixture(t, { requestExpiresIn: -1_000 });
  await f.db.set("auth-flows", f.flow.id, { ...f.flow, createdAt: lapsed() });
  assertClientExit(await f.post("/auth/abort"));
});

test("abort needs the browser's CSRF token and ends nothing without it", async (t) => {
  const f = await fixture(t);

  const res = await f.post("/auth/abort", { csrf: "forged" });

  assert.equal(res.redirectUrl, undefined);
  assert.equal(res.statusCode, 400);
  assert.ok(await f.db.get("auth-flows", f.flow.id));
  assert.ok(await f.stores.readRequest(requestId));
});

test("abort never redirects for a flow it cannot attribute to this browser", async (t) => {
  const f = await fixture(t);
  const other = await f.newBrowser();

  for (const id of [f.flow.id, "missing"]) {
    const res = await f.post("/auth/abort", { id, as: other });
    assert.equal(res.redirectUrl, undefined);
    assert.equal(res.statusCode, 410);
    assert.match(res.body, /Your sign-in session expired/);
  }
  assert.ok(await f.db.get("auth-flows", f.flow.id));
  assert.ok(await f.stores.readRequest(requestId));
});

test("abort with reason=cancelled returns access_denied 'The user declined access' and retires the flow", async (t) => {
  const f = await fixture(t);

  // The Cancel button sends the reason in the address, as its formaction does.
  const res = await f.post("/auth/abort", { query: { reason: "cancelled" } });

  assert.equal(res.statusCode, 303);
  const location = redirectTo(res);
  assert.equal(location.searchParams.get("error"), "access_denied");
  assert.equal(
    location.searchParams.get("error_description"),
    "The user declined access",
  );
  assert.equal(location.searchParams.get("state"), parameters.state);
  assert.equal(await f.db.get("auth-flows", f.flow.id), null);
  assert.equal(await f.stores.readRequest(requestId), null);
});

test("abort with reason=cancelled on a sign-in without an authorization returns to /login", async (t) => {
  const f = await fixture(t);
  const standalone = await f.flows.newFlow({ deviceId: f.owner.deviceId }, {});

  const res = await f.post("/auth/abort", {
    id: standalone.id,
    reason: "cancelled",
  });

  assert.equal(res.statusCode, 303);
  assert.equal(res.redirectUrl, "/login");
  assert.equal(await f.db.get("auth-flows", standalone.id), null);
});

test("abort that cannot remove the request logs a stable code and fails instead of telling the client it ended", async (t) => {
  const f = await fixture(t);
  const log = t.mock.method(console, "error", () => {});
  const { transact } = f.db;
  f.db.transact = async () => {
    throw new Error("secret-detail user@example.test");
  };

  const res = await f.post("/auth/abort");
  f.db.transact = transact;

  assert.equal(res.redirectUrl, undefined);
  assert.equal(res.statusCode, 500);
  assert.match(res.body, /could not be ended/);
  assert.doesNotMatch(res.body, /secret-detail/);
  assert.equal(log.mock.callCount(), 1);
  const [line] = log.mock.calls[0].arguments;
  assert.equal(JSON.parse(line).event, "par.retire-failed");
  assert.equal(JSON.parse(line).code, "RequestFailed");
  assert.doesNotMatch(line, /secret-detail|example\.test/);
  assert.ok(await f.stores.readRequest(requestId));
  assert.ok(await f.db.get("auth-flows", f.flow.id));
});

for (const [name, route] of [
  ["resend", "/auth/resend"],
  ["change email", "/auth/email"],
]) {
  test(`${name} with an expired request leaves through the client and queues no mail`, async (t) => {
    const f = await fixture(t, { requestExpiresIn: -1_000 });
    const before = await f.db.get("auth-flows", f.flow.id);

    assertClientExit(await f.post(route));
    // The provider deleted the request; a retry leaves the same way.
    assertClientExit(await f.post(route));

    assert.deepEqual(f.queued, []);
    assert.deepEqual(await f.db.list("otp-limits"), []);
    assert.deepEqual(await f.db.get("auth-flows", f.flow.id), before);
  });
}

test("resend with a live request still queues its code", async (t) => {
  const f = await fixture(t, {
    flow: { otpRequestCount: 1, lastOtpSentAt: Date.now() - 60_000 },
  });
  const res = await f.post("/auth/resend");
  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.queued, ["owner@example.test"]);
});

for (const [name, route] of [
  ["code verification", "/auth/verify"],
  ["account creation", "/auth/account"],
]) {
  for (const [state, requestExpiresIn] of [
    ["expired", -1_000],
    ["removed", 60_000],
  ]) {
    test(`${name} for a ${state} request returns the user to the client`, async (t) => {
      const f = await fixture(t, { requestExpiresIn });
      if (state === "removed") await f.stores.deleteRequest(requestId);

      assertClientExit(await f.post(route));

      assert.deepEqual(f.verified, []);
    });
  }
}

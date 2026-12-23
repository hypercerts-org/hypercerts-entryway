import assert from "node:assert/strict";
import test from "node:test";
import { fakeResponse } from "../../tests/support/fake-http.mjs";
import { createLoginForms } from "../../dist/src/features/email-login/page.mjs";
import { createConsent } from "../../dist/src/features/oauth-authorization/consent.mjs";
import { renderAccountChooser } from "#entryway-ssr/ui";
import {
  AccessDeniedError,
  InvalidRequestError,
} from "@atproto/oauth-provider/errors";
import {
  createBrowserFlow,
  DeadRequestError,
} from "../../dist/src/http/browser-flow.mjs";

const { pageForFlow } = createBrowserFlow({
  db: {},
  provider: {},
  config: {
    issuer: "https://entryway.example.test",
    clientUrl: "https://client.example.test",
  },
});

// The page's form-action directive and the whole header.
function policyFor(flow, body = "<p>Body</p>", options) {
  const res = {
    headers: {},
    set(headers) {
      Object.assign(this.headers, headers);
      return this;
    },
    status() {
      return this;
    },
    type() {
      return this;
    },
    send(html) {
      this.html = html;
      return this;
    },
  };
  pageForFlow(res, "Title", body, flow, 200, options);
  const header = res.headers["Content-Security-Policy"];
  return {
    header,
    html: res.html,
    formAction: /form-action ([^;]*);/.exec(header)[1],
  };
}
const authorization = (redirectUri) => ({
  requestUri: "request",
  parameters: redirectUri ? { redirect_uri: redirectUri } : {},
});

// The client's redirect_uri is only URI-validated, so a hostile or odd one must
// not widen the page policy or add a directive; a native client's private-use
// scheme is the one non-http source worth allowing.
for (const [name, redirectUri, source] of [
  [
    "a plain https origin",
    "https://client.example.test/cb",
    "https://client.example.test",
  ],
  [
    "an https origin with a port",
    "https://client.example.test:8443/cb",
    "https://client.example.test:8443",
  ],
  ["a wildcard host", "https://*.com/cb", undefined],
  [
    "a host that starts another directive",
    "https://a.example;sandbox/cb",
    undefined,
  ],
  ["a private-use scheme", "com.example.app:/cb", "com.example.app:"],
  ["a scheme without a dot", "javascript:alert(1)", undefined],
  ["no redirect_uri", undefined, undefined],
]) {
  test(`form-action for ${name} allows ${source ?? "nothing beyond 'self'"}`, () => {
    const { header, formAction } = policyFor(authorization(redirectUri));

    assert.equal(formAction, source ? `'self' ${source}` : "'self'");
    assert.doesNotMatch(header, /sandbox|\*/);
  });
}

const withOptions = (flow, options) => policyFor(flow, "<p>Body</p>", options);

test("a page that names a form origin allows it next to the client's and carries its own nonce", () => {
  // The same-origin POST is answered with a cross-origin 303; Chromium checks
  // form-action on that redirect.
  const { header, formAction } = withOptions(
    authorization("https://client.example.test/cb"),
    {
      scriptNonce: "page-nonce",
      formOrigins: ["https://login.partner.example.org:8443"],
    },
  );

  assert.equal(
    formAction,
    "'self' https://client.example.test https://login.partner.example.org:8443",
  );
  assert.match(header, /script-src 'nonce-page-nonce'/);
});

test("a form origin equal to the redirect origin is listed once", () => {
  const { formAction } = withOptions(
    authorization("https://client.example.test/cb"),
    { formOrigins: ["https://client.example.test"] },
  );

  assert.equal(formAction, "'self' https://client.example.test");
});

test("a form origin that is not a strict source never widens the policy", () => {
  const { header, formAction } = withOptions(
    authorization("https://client.example.test/cb"),
    { formOrigins: ["https://*.com", "https://a.example;sandbox"] },
  );

  assert.equal(formAction, "'self' https://client.example.test");
  assert.doesNotMatch(header, /sandbox|\*/);
});

test("a page given no options keeps the client's policy and allows only nonced script", () => {
  const { header } = policyFor(authorization("https://client.example.test/cb"));

  assert.match(header, /script-src 'nonce-[A-Za-z0-9+/=]{24}';/);
  assert.doesNotMatch(header, /connect-src/);
});

const parameters = {
  redirect_uri: "https://client.example.test/cb",
  state: "client-state",
};
const config = {
  issuer: "https://entryway.example.test",
  clientUrl: "https://client.example.test",
};
const oauthFlow = (extra = {}) => ({
  id: "flow",
  deviceId: "device",
  createdAt: new Date(),
  requestUri: "request",
  requestRecordId: "record",
  clientId: "client",
  parameters,
  ...extra,
});

function liveness({ get, assert: assertActive } = {}) {
  const calls = { get: 0, assert: 0, redirected: [] };
  const flows = createBrowserFlow({
    db: {},
    config,
    provider: {
      requestManager: {
        async get(...args) {
          calls.get++;
          return get?.(...args);
        },
      },
    },
    stores: {
      async assertAuthorizationFlow() {
        calls.assert++;
        return assertActive?.();
      },
      runAuthorizationFlow: (_flow, operation) => operation(),
    },
    redirectAuthorizationError: (_res, error) => calls.redirected.push(error),
  });
  return { flows, calls };
}

for (const [name, setup, expected] of [
  ["a live request", {}, { ok: true }],
  [
    "a request the provider reports expired",
    {
      get: () => {
        throw new AccessDeniedError(parameters, "This request has expired");
      },
    },
    { ok: false, reason: "par_expired" },
  ],
  [
    "a request row that is gone",
    {
      assert: () => {
        throw new InvalidRequestError(
          "Authorization attempt is no longer active",
        );
      },
    },
    { ok: false, reason: "par_expired" },
  ],
  [
    "a store failure",
    {
      get: () => {
        throw new Error("database unavailable");
      },
    },
    { ok: false, reason: "transient" },
  ],
]) {
  test(`pingPar reports ${name}`, async () => {
    const { flows } = liveness(setup);
    assert.deepEqual(
      await flows.pingPar(oauthFlow(), { deviceId: "device" }),
      expected,
    );
  });
}

test("pingPar renews only through the provider and never for a standalone or lapsed flow", async () => {
  const { flows, calls } = liveness();
  const browser = { deviceId: "device" };

  assert.deepEqual(await flows.pingPar(oauthFlow(), browser), { ok: true });
  assert.equal(calls.get, 1);

  assert.deepEqual(
    await flows.pingPar(oauthFlow({ requestUri: undefined }), browser),
    { ok: false, reason: "no_par" },
  );
  assert.deepEqual(
    await flows.pingPar(
      oauthFlow({ createdAt: new Date(Date.now() - 16 * 60_000) }),
      browser,
    ),
    { ok: false, reason: "flow_expired" },
  );
  assert.equal(
    calls.get,
    1,
    "a standalone or lapsed flow must not renew the request",
  );
});

test("cleanExit returns an authorization flow to its validated redirect_uri as access_denied", () => {
  const { flows, calls } = liveness();
  flows.cleanExit({}, oauthFlow());
  const [error] = calls.redirected;
  assert.ok(error instanceof AccessDeniedError);
  assert.equal(error.parameters, parameters);
  assert.deepEqual(error.toJSON(), {
    error: "access_denied",
    error_description: "Sign-in session expired",
  });
});

test("cleanExit never redirects without a validated authorization redirect_uri", () => {
  const { flows, calls } = liveness();
  for (const flow of [
    undefined,
    oauthFlow({ parameters: {} }),
    oauthFlow({ requestUri: undefined }),
  ]) {
    const res = fakeResponse();
    flows.cleanExit(res, flow);
    assert.equal(res.statusCode, 410);
    assert.match(res.body, /Your sign-in session expired/);
  }
  assert.deepEqual(calls.redirected, []);
});

test("an authorization flow whose request row is gone fails with the flow attached", async () => {
  const flow = oauthFlow();
  const flows = createBrowserFlow({
    db: { get: async () => flow },
    config,
    provider: {},
    stores: {
      assertAuthorizationFlow() {
        throw new InvalidRequestError(
          "Authorization attempt is no longer active",
        );
      },
    },
  });
  const error = await flows
    .readFlow("flow", { deviceId: "device" })
    .catch((caught) => caught);
  assert.ok(error instanceof DeadRequestError);
  assert.equal(error.flow, flow);
  assert.ok(error instanceof InvalidRequestError);
});

test("an expired request leaves through the clean exit with one description", async () => {
  const { flows, calls } = liveness({
    get: () => {
      throw new AccessDeniedError(parameters, "This request has expired");
    },
  });
  const flow = oauthFlow();
  const error = await flows
    .request(flow, { deviceId: "device" })
    .catch((caught) => caught);

  assert.ok(error instanceof DeadRequestError);
  assert.equal(error.flow, flow);
  await flows.guarded(async () => {
    throw error;
  })({}, fakeResponse(), () => assert.fail("handled"));
  assert.equal(calls.redirected.length, 1);
  assert.equal(
    calls.redirected[0].toJSON().error_description,
    "Sign-in session expired",
  );
});

for (const reason of [
  "This request was already authorized",
  "This request was initiated for another client",
  "This request was initiated from another device",
]) {
  test(`the provider's refusal "${reason}" keeps its own error`, async () => {
    const refusal = new AccessDeniedError(parameters, reason);
    const { flows, calls } = liveness({
      get: () => {
        throw refusal;
      },
    });
    const error = await flows
      .request(oauthFlow(), { deviceId: "device" })
      .catch((caught) => caught);

    assert.equal(error, refusal);
    await flows.guarded(async () => {
      throw error;
    })({}, fakeResponse(), () => assert.fail("handled"));
    assert.equal(calls.redirected[0].toJSON().error_description, reason);
  });
}

test("a page uses the caller's script nonce, and gets connect access only when the caller asks", () => {
  const render = (options) => {
    const res = fakeResponse();
    res.type = () => res;
    pageForFlow(
      res,
      "Title",
      "<p>Body</p>",
      authorization("https://client.example.test/cb"),
      200,
      options,
    );
    return res.headers["Content-Security-Policy"];
  };

  const plain = render();
  assert.doesNotMatch(plain, /connect-src/);
  assert.notEqual(plain, render(), "each response draws a fresh nonce");
  const widened = render({ scriptNonce: "nonce-value", connectSelf: true });
  assert.match(widened, /script-src 'nonce-nonce-value';/);
  assert.match(widened, /connect-src 'self';/);
  // The flow's own form-action policy survives the merge.
  assert.match(widened, /form-action 'self' https:\/\/client\.example\.test;/);
});

test("a page with script passes its nonce into the page policy, and others get their own", () => {
  const send = (options) => {
    const res = {
      headers: {},
      set(headers) {
        Object.assign(this.headers, headers);
        return this;
      },
      status() {
        return this;
      },
      type() {
        return this;
      },
      send() {
        return this;
      },
    };
    pageForFlow(res, "Title", "<p>Body</p>", authorization(), 200, options);
    return res.headers["Content-Security-Policy"];
  };
  assert.match(send({ scriptNonce: "abc123" }), /script-src 'nonce-abc123'/);
  assert.match(send(), /script-src 'nonce-(?!abc123)[^']+';/);
});

// The deployment's terms of service and privacy policy.
const links = {
  termsOfServiceUrl: "https://entryway.example.test/terms",
  privacyPolicyUrl: "https://entryway.example.test/privacy",
};
const SENTENCE =
  /By signing in, you agree to Certified's <a href="https:\/\/entryway\.example\.test\/terms"[^>]*>Terms of Use<\/a> and <a href="https:\/\/entryway\.example\.test\/privacy"[^>]*>Privacy Policy<\/a>\./;
const SHORT_LINKS =
  /<div class="terms card-links"><a href="https:\/\/entryway\.example\.test\/terms"[^>]*>Terms<\/a><a href="https:\/\/entryway\.example\.test\/privacy"[^>]*>Privacy<\/a><\/div>/;

function termsFixture(readTerms) {
  const res = () => {
    const response = fakeResponse();
    response.type = () => response;
    return response;
  };
  const flows = createBrowserFlow({ db: {}, provider: {}, config, readTerms });
  const forms = createLoginForms(flows);
  const { consentForm } = createConsent({
    db: {},
    provider: {},
    flows,
    pendingArrival: { isPending: async () => false },
  });
  return { flows, forms, consentForm, res };
}

test("only the email form shows the terms sentence, and only the authorize screens the short links", async () => {
  let reads = 0;
  const { flows, forms, consentForm, res } = termsFixture(async () => {
    reads++;
    return links;
  });
  const browser = { csrf: "token" };
  const flow = {
    ...oauthFlow(),
    consentDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  };
  const terms = (response) => {
    const html = response.body;
    assert.equal(html.includes("entryway.example.test/terms"), true);
    return html;
  };
  const noTerms = (response) =>
    assert.doesNotMatch(
      response.body,
      /entryway\.example\.test\/terms|class="terms"/,
    );

  const email = res();
  await forms.loginPage(email, "Sign in", flow, browser);
  assert.match(terms(email), SENTENCE);
  // The sentence sits under the card, not in it.
  assert.ok(
    email.body.indexOf('class="terms"') > email.body.indexOf("</main>"),
  );

  const code = res();
  await flows.pageForFlow(
    code,
    "Enter your code",
    (await forms.otpForm({ ...flow, email: "ka@example.test" }, browser)).body,
    { ...flow, email: "ka@example.test" },
    200,
    { scriptNonce: "nonce" },
  );
  noTerms(code);

  const notice = res();
  await flows.pageForFlow(
    notice,
    "Sign-in expired",
    "<p>Your sign-in expired.</p>",
    flow,
    410,
  );
  noTerms(notice);

  // Both account choosers and the consent page are authorize cards.
  const chooser = res();
  await flows.pageForFlow(
    chooser,
    "Choose an account",
    renderAccountChooser({
      accounts: [{ did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", handle: "alice" }],
      action: "/auth/remembered-login",
      fields: [],
      prompt: "Choose one account.",
    }).body,
    flow,
    200,
    { screen: "authorize", terms: true },
  );
  assert.match(terms(chooser), SHORT_LINKS);
  assert.doesNotMatch(chooser.body, /By signing in/);

  const consent = await consentForm(flow, browser, {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    handle: "alice",
  });
  const consentPage = res();
  await flows.pageForFlow(
    consentPage,
    consent.title,
    consent.body,
    flow,
    200,
    consent.policy,
  );
  assert.match(terms(consentPage), SHORT_LINKS);
  assert.doesNotMatch(consentPage.body, /By signing in/);
  assert.equal(reads, 3);
});

test("a failed terms read costs the page its line, logs one safe line, and never fails the page", async (t) => {
  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(line);
  t.after(() => (console.error = original));
  const { forms, res } = termsFixture(async () => {
    throw Object.assign(new Error("settings-private-marker"), {
      error: "DatabaseStatementTimeout",
    });
  });
  const browser = { csrf: "token" };
  const response = res();
  response.locals = { operationId: "operation-1" };

  await forms.loginPage(response, "Sign in", oauthFlow(), browser);

  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(response.body, /class="terms"/);
  assert.match(response.body, /action="\/auth\/email"/);
  assert.deepEqual(lines, [
    JSON.stringify({
      event: "terms.read-failed",
      code: "DatabaseStatementTimeout",
      operationId: "operation-1",
    }),
  ]);
  assert.ok(!lines[0].includes("settings-private-marker"));
});

test("an expired flow still gets its page while the settings read fails, and nothing escapes guarded", async (t) => {
  const original = console.error;
  console.error = () => assert.fail("the expired page reads no setting");
  t.after(() => (console.error = original));
  const expired = {
    ...oauthFlow(),
    createdAt: new Date(Date.now() - 16 * 60_000),
  };
  const flows = createBrowserFlow({
    db: { get: async () => expired },
    provider: {},
    stores: { assertAuthorizationFlow: async () => {} },
    config,
    redirectAuthorizationError: () => assert.fail("not an authorization error"),
    readTerms: async () => {
      throw new Error("settings-private-marker");
    },
  });
  const response = fakeResponse();
  await flows.guarded(async () =>
    flows.readFlow("flow", { deviceId: "device" }),
  )({ body: { flow: "flow" } }, response, (error) =>
    assert.fail(error?.message ?? "next was called"),
  );

  assert.equal(response.statusCode, 410);
  assert.match(response.body, /Your sign-in expired/);
  assert.doesNotMatch(response.body, /class="terms"/);
});

test("a failure while rendering an error page reaches the error middleware", async () => {
  const flows = createBrowserFlow({ db: {}, provider: {}, config });
  // A response whose socket closed: every attempt to answer it fails.
  const failure = new Error("socket closed");
  const res = {
    headersSent: false,
    set: () => {
      throw failure;
    },
  };
  const forwarded = await flows.guarded(async () => {
    throw new InvalidRequestError("refused");
  })({}, res, (error) => error);

  assert.equal(forwarded, failure);
});

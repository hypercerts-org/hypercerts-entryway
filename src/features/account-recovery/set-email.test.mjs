import assert from "node:assert/strict";
import test from "node:test";
import { mountSetEmailPage } from "../../../dist/src/features/account-recovery/page.mjs";
import { HttpError } from "../../../dist/src/http/http-error.mjs";

function setEmailRoutes({ start, complete, limit, checkCsrf } = {}) {
  const routes = {};
  const calls = { limit: [], start: [], complete: [] };
  const app = {
    get: (path, ...handlers) => (routes[`GET ${path}`] = handlers.at(-1)),
    post: (path, ...handlers) => (routes[`POST ${path}`] = handlers.at(-1)),
  };
  mountSetEmailPage({
    app,
    oauth: {
      loadBrowser: async () => ({ csrf: "csrf", deviceId: "device-1" }),
      checkCsrf: checkCsrf ?? (() => {}),
    },
    security: {
      startSetEmail: async (input) => {
        calls.start.push(input);
        return (await start?.(input)) ?? { challengeId: "challenge" };
      },
      completeSetEmail: async (input) => {
        calls.complete.push(input);
        return (
          (await complete?.(input)) ?? {
            email: "new@example.test",
            changed: true,
          }
        );
      },
    },
    rateLimit: async (...args) => {
      calls.limit.push(args);
      await limit?.(...args);
    },
    console: { guarded: (handler) => handler, needed() {} },
  });
  const send = async (route, body = {}) => {
    const res = {
      statusCode: 200,
      headers: {},
      set(headers) {
        Object.assign(this.headers, headers);
        return this;
      },
      status(code) {
        this.statusCode = code;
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
    await routes[route]({ body, ip: "203.0.113.9" }, res);
    return res;
  };
  return { send, calls };
}

const startBody = {
  csrf: "csrf",
  identifier: "dave.example.test",
  password: "not-the-password",
  email: "dave@example.test",
};
const refusedLogin = (message) => () => {
  throw new HttpError(401, "AuthenticationRequired", message);
};

test("a wrong password, an app password and an unknown handle get the same page, which keeps the form but not the password", async () => {
  const pages = [];
  for (const message of [
    "wrong password",
    "an app password was used",
    "no such account",
  ]) {
    const { send } = setEmailRoutes({ start: refusedLogin(message) });
    pages.push(await send("POST /recover/email/start", startBody));
  }
  // Every page draws its own script nonce; nothing else may differ.
  const sameButNonce = (res) =>
    res.html.replaceAll(/<script nonce="[^"]+">/g, "<script>");
  for (const res of pages) {
    assert.equal(res.statusCode, 401);
    assert.equal(sameButNonce(res), sameButNonce(pages[0]));
  }
  assert.match(pages[0].html, /Use your main password, not an app password\./);
  assert.match(pages[0].html, /value="dave\.example\.test"/);
  assert.match(pages[0].html, /value="dave@example\.test"/);
  assert.ok(!pages[0].html.includes("not-the-password"));
});

test("the password reaches the operation as typed, with the browser's device", async () => {
  const { send, calls } = setEmailRoutes();
  const res = await send("POST /recover/email/start", {
    ...startBody,
    identifier: " dave.example.test ",
    password: "  spaced out  ",
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.start, [
    {
      identifier: "dave.example.test",
      password: "  spaced out  ",
      email: "dave@example.test",
      deviceId: "device-1",
    },
  ]);
  assert.match(res.html, /name="challengeId" value="challenge"/);
});

test("the sign-in attempt limit is counted before the operation and refuses with 429", async () => {
  const { send, calls } = setEmailRoutes({
    limit: () => {
      throw new HttpError(429, "RateLimitExceeded", "Too many attempts");
    },
  });
  const res = await send("POST /recover/email/start", startBody);
  assert.deepEqual(calls.limit, [["login-ip:203.0.113.9", 60]]);
  assert.equal(calls.start.length, 0);
  assert.equal(res.statusCode, 429);
  assert.match(res.html, /Too many attempts/);
});

test("a failed CSRF check reaches neither the limit nor an operation", async () => {
  const { send, calls } = setEmailRoutes({
    checkCsrf: () => {
      throw new HttpError(403, "InvalidCsrf", "Invalid request");
    },
  });
  for (const route of [
    "POST /recover/email/start",
    "POST /recover/email/confirm",
  ])
    await assert.rejects(send(route, startBody), { status: 403 });
  assert.deepEqual(calls, { limit: [], start: [], complete: [] });
});

test("a refused code shows the code step again for the same challenge, and a server fault is not shown", async () => {
  const body = {
    csrf: "csrf",
    challengeId: "challenge-7",
    email: "n@example.test",
    token: "12345678",
  };
  const refused = setEmailRoutes({
    complete: () => {
      throw new HttpError(400, "InvalidToken", "internal detail");
    },
  });
  const res = await refused.send("POST /recover/email/confirm", body);
  assert.equal(res.statusCode, 400);
  assert.match(res.html, /name="challengeId" value="challenge-7"/);
  assert.match(res.html, /Invalid or expired code/);
  assert.ok(!res.html.includes("internal detail"));
  assert.deepEqual(refused.calls.complete, [
    { token: "challenge-7.12345678", deviceId: "device-1" },
  ]);

  const broken = setEmailRoutes({
    complete: () => {
      throw new HttpError(500, "InternalServerError", "database is down");
    },
  });
  await assert.rejects(broken.send("POST /recover/email/confirm", body), {
    status: 500,
  });
});

test("an expired code gets its own message, and only a wrong code is marked invalid", async () => {
  const body = {
    csrf: "csrf",
    challengeId: "challenge-7",
    email: "n@example.test",
    token: "12345678",
  };
  const shown = async (error) => {
    const { send } = setEmailRoutes({
      complete: () => {
        throw error;
      },
    });
    return send("POST /recover/email/confirm", body);
  };
  const expired = await shown(
    new HttpError(400, "ExpiredToken", "This token has expired"),
  );
  assert.match(expired.html, /This code has expired\. Start again/);
  const codeInput = (res) => /<input[^>]*name="token"[^>]*>/.exec(res.html)[0];
  assert.match(codeInput(expired), /aria-invalid="true"/);
  for (const error of [
    new HttpError(409, "EmailConfirmed", "Already confirmed"),
    new HttpError(429, "RateLimitExceeded", "Too many attempts"),
  ]) {
    const res = await shown(error);
    assert.equal(res.statusCode, error.status);
    assert.match(res.html, /role="alert"/);
    assert.doesNotMatch(codeInput(res), /aria-invalid/, error.error);
  }
});

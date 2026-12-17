import assert from "node:assert/strict";
import test from "node:test";
import { mountRecoveryPage } from "../../../dist/src/features/account-recovery/page.mjs";

function recoveryRoutes() {
  const routes = {};
  const app = {
    get: (path, ...handlers) => (routes[`GET ${path}`] = handlers.at(-1)),
    post: (path, ...handlers) => (routes[`POST ${path}`] = handlers.at(-1)),
  };
  mountRecoveryPage({
    app,
    oauth: {
      loadBrowser: async () => ({ csrf: "csrf" }),
      checkCsrf() {},
    },
    security: {
      requestRecoveryForBrowser: async () => ({ challengeId: "challenge" }),
      completeRecoveryForBrowser: async () => ({ challengeId: "challenge" }),
      completeRecoveryEmail: async () => ({}),
    },
    console: { guarded: (handler) => handler, needed() {} },
  });
  const send = async (route, body = {}, params = {}) => {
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
    await routes[route]({ body, params }, res);
    return res;
  };
  return { send };
}

const nonceOf = (res) => /<script nonce="([^"]+)">/.exec(res.html)?.[1];

test("the recovery code steps run their input script under that response's nonce", async () => {
  const { send } = recoveryRoutes();
  const seen = new Set();
  for (const [action, body] of [
    ["request", { email: "owner@example.test" }],
    [
      "verify",
      { challengeId: "c", token: "12345678", newEmail: "n@example.test" },
    ],
  ]) {
    const res = await send("POST /recover/:action", body, { action });
    const nonce = nonceOf(res);
    assert.ok(nonce, action);
    assert.equal(res.html.match(/<script/g)?.length, 1);
    assert.match(res.html, /<input[^>]*data-otp-length="8"/);
    assert.ok(
      res.headers["Content-Security-Policy"].includes(
        `script-src 'nonce-${nonce}'`,
      ),
    );
    seen.add(nonce);
  }
  assert.equal(seen.size, 2, "each response draws a fresh nonce");
});

test("steps without a code input allow no script", async () => {
  const { send } = recoveryRoutes();
  const start = await send("GET /recover");
  assert.ok(!start.html.includes("<script"));
  assert.ok(!start.headers["Content-Security-Policy"].includes("script-src"));
  const done = await send(
    "POST /recover/:action",
    { token: "12345678" },
    {
      action: "complete",
    },
  );
  assert.ok(!done.html.includes("<script"));
});

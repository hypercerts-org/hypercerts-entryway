import assert from "node:assert/strict";
import test from "node:test";
import { mountRecoveryPage } from "../../../dist/src/features/account-recovery/page.mjs";
import { otpInputScript } from "../../../dist/src/ui/otp-input.js";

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
  const codeScript = otpInputScript();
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
    assert.ok(res.html.includes(`<script nonce="${nonce}">${codeScript}`));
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

test("steps without a code input carry only the submit feedback", async () => {
  const { send } = recoveryRoutes();
  const onlyFeedback = (res) => {
    const scripts = [...res.html.matchAll(/<script nonce="([^"]+)">([^<]*)/g)];
    assert.equal(scripts.length, 1);
    const [, nonce, source] = scripts[0];
    assert.match(source, /^\(function installSubmitFeedback\(/);
    assert.ok(
      res.headers["Content-Security-Policy"].includes(
        `script-src 'nonce-${nonce}'`,
      ),
    );
  };
  onlyFeedback(await send("GET /recover"));
  onlyFeedback(
    await send(
      "POST /recover/:action",
      { token: "12345678" },
      {
        action: "complete",
      },
    ),
  );
});

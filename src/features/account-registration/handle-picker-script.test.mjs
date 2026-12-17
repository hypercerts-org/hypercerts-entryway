import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import { handlePickerScript } from "../../../dist/src/features/account-registration/handle-picker-script.mjs";

const LABEL = /^[a-z][a-z0-9]{11,15}$/;

// Runs the page script against a minimal DOM, with timers the test fires and
// a fetch it answers.
function page({ withRandomButton = true, answers = [] } = {}) {
  const listeners = { input: [], click: [] };
  const input = {
    value: "",
    attributes: { "data-check-url": "/auth/check-handle?flow=flow-1" },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener(type, listener) {
      listeners.input.push([type, listener]);
    },
  };
  const status = {
    textContent: "",
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
  };
  const randomButton = {
    disabled: false,
    addEventListener(_type, listener) {
      listeners.click.push(listener);
    },
  };
  const timers = [];
  const requests = [];
  const sandbox = {
    document: {
      getElementById: (id) =>
        ({
          handle: input,
          "handle-status": status,
          "random-handle": withRandomButton ? randomButton : null,
        })[id] ?? null,
    },
    encodeURIComponent,
    Uint8Array,
    AbortController,
    setTimeout(callback) {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout(id) {
      timers[id - 1] = undefined;
    },
    fetch(url, options) {
      requests.push({ url, options });
      const answer = answers.shift();
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer);
    },
  };
  sandbox.window = {
    fetch: sandbox.fetch,
    AbortController,
    crypto: webcrypto,
  };
  const element = handlePickerScript("nonce");
  const open = '<script nonce="nonce">';
  const close = "</script>";
  assert.ok(element.startsWith(open) && element.endsWith(close));
  const source = element.slice(open.length, -close.length);
  vm.runInNewContext(source, sandbox);
  return {
    input,
    status,
    randomButton,
    requests,
    type(value) {
      input.value = value;
      for (const [, listener] of listeners.input) listener();
    },
    async fireTimers() {
      while (timers.length) timers.shift()?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    click() {
      let prevented = false;
      for (const listener of listeners.click)
        listener({ preventDefault: () => (prevented = true) });
      return prevented;
    },
    async settle() {
      for (let i = 0; i < 5; i += 1)
        await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const reply = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test("typing checks the handle once, after the pause, and announces the answer", async () => {
  const p = page({ answers: [reply(200, { available: true })] });

  p.type(" Karma ");
  p.type("Karmar ");
  assert.equal(p.status.textContent, "Checking…");
  assert.equal(p.requests.length, 0);
  await p.fireTimers();
  await p.settle();

  assert.equal(p.requests.length, 1);
  assert.equal(
    p.requests[0].url,
    "/auth/check-handle?flow=flow-1&handle=karmar",
  );
  assert.equal(p.requests[0].options.credentials, "same-origin");
  assert.equal(p.status.textContent, "Available.");
  assert.equal(p.input.getAttribute("aria-invalid"), null);
});

test("each answer has its own truthful message, and only a refusal marks the field invalid", async () => {
  const cases = [
    [
      reply(200, { available: false, reason: "unavailable" }),
      "Not available.",
      "true",
    ],
    [
      reply(200, { available: false, reason: "invalid" }),
      /^Use 3 to 18 letters/,
      "true",
    ],
    [reply(400, { error: "InvalidHandle" }), /^Use 3 to 18 letters/, "true"],
    [reply(429, { error: "RateLimitExceeded" }), /^Too many checks/, null],
    [
      reply(403, { error: "InvalidFlow" }),
      "Could not check availability.",
      null,
    ],
    [new Error("offline"), "Could not check availability.", null],
  ];
  for (const [answer, message, invalid] of cases) {
    const p = page({ answers: [answer] });
    p.type("karma");
    await p.fireTimers();
    await p.settle();
    if (message instanceof RegExp) assert.match(p.status.textContent, message);
    else assert.equal(p.status.textContent, message);
    assert.equal(p.input.getAttribute("aria-invalid"), invalid);
  }
});

test("clearing the field clears the status without asking the server", async () => {
  const p = page();
  p.type("karma");
  p.type("");
  await p.fireTimers();

  assert.equal(p.status.textContent, "");
  assert.equal(p.requests.length, 0);
});

test("the generate button fills in a free random handle instead of posting", async () => {
  const p = page({
    answers: [
      reply(200, { available: false, reason: "unavailable" }),
      reply(200, { available: false, reason: "unavailable" }),
      reply(200, { available: true }),
    ],
  });

  assert.equal(p.click(), true);
  assert.equal(p.randomButton.disabled, true);
  await p.settle();

  assert.equal(p.requests.length, 3);
  assert.match(p.input.value, LABEL);
  assert.equal(
    p.requests[2].url,
    `/auth/check-handle?flow=flow-1&handle=${p.input.value}`,
  );
  assert.equal(p.status.textContent, "Available.");
  assert.equal(p.randomButton.disabled, false);
  assert.notEqual(
    new URL(p.requests[0].url, "https://x.test").searchParams.get("handle"),
    p.input.value,
  );
});

test("the generate button gives up after three taken handles and can be pressed again", async () => {
  const taken = reply(200, { available: false, reason: "unavailable" });
  const p = page({ answers: [taken, taken, taken] });

  p.click();
  await p.settle();

  assert.equal(p.requests.length, 3);
  assert.equal(
    p.status.textContent,
    "Could not find a free handle. Try again.",
  );
  assert.equal(p.randomButton.disabled, false);
});

test("typing while a generated handle is being checked stops the generation and frees the button", async () => {
  const p = page({
    answers: [reply(200, { available: false, reason: "unavailable" })],
  });

  p.click();
  p.type("mine");
  await p.settle();

  assert.equal(p.randomButton.disabled, false);
  assert.equal(p.input.value, "mine");
  assert.equal(p.requests.length, 1);
});

test("without the status region or the check URL the script does nothing", () => {
  const p = page({ withRandomButton: false });
  assert.equal(p.click(), false);
});

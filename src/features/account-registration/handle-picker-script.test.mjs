import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import test from "node:test";
import vm from "node:vm";
import { handlePickerScript } from "../../../dist/src/features/account-registration/handle-picker-script.mjs";

const LABEL = /^[a-z][a-z0-9]{11,15}$/;

// Runs the page script against a minimal DOM, with timers the test fires and
// a fetch it answers.
// `submitDisabled` is a Create button the page itself disabled.
function page({
  withRandomButton = true,
  answers = [],
  submitDisabled = false,
} = {}) {
  const listeners = { input: [], click: [], submit: [], pageshow: [] };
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
    className: "status",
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
  const fakeElement = () => ({
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
  });
  const suffix = fakeElement();
  const submit = { ...fakeElement(), disabled: submitDisabled };
  const timers = [];
  const requests = [];
  const sandbox = {
    document: {
      getElementById: (id) =>
        ({
          handle: input,
          "handle-status": status,
          "random-handle": withRandomButton ? randomButton : null,
          "handle-suffix": suffix,
          "signup-submit": submit,
        })[id] ?? null,
      addEventListener(type, listener) {
        listeners[type].push(listener);
      },
    },
    encodeURIComponent,
    Uint8Array,
    AbortController,
    setTimeout(callback, delay = 0) {
      timers.push({ callback, delay });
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
    addEventListener(type, listener) {
      listeners[type].push(listener);
    },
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
    suffix,
    submit,
    requests,
    // The user presses Enter or the Create button.
    submitPage(event = {}) {
      for (const listener of listeners.submit) listener(event);
    },
    // The page comes back from the back-forward cache.
    restore() {
      for (const listener of listeners.pageshow) listener({ persisted: true });
    },
    type(value) {
      input.value = value;
      for (const [, listener] of listeners.input) listener();
    },
    async fireTimers() {
      while (timers.length) timers.shift()?.callback();
      await new Promise((resolve) => setImmediate(resolve));
    },
    async fireImmediate() {
      for (let i = 0; i < timers.length; i += 1) {
        if (timers[i]?.delay === 0) {
          const entry = timers[i];
          timers[i] = undefined;
          entry.callback();
        }
      }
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
  assert.equal(p.status.textContent, "✓ Available!");
  assert.equal(p.input.getAttribute("aria-invalid"), null);
  assert.equal(p.submit.disabled, false);
  assert.equal(p.status.className, "status available");
});

test("each answer has its own truthful message, and only a refusal marks the field invalid", async () => {
  const cases = [
    [
      reply(200, { available: false, reason: "unavailable" }),
      "✗ Not available.",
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
  assert.equal(p.status.textContent, "✓ Available!");
  assert.equal(p.randomButton.disabled, false);
  // The field shows a bare name again, so the suffix is back.
  assert.notEqual(p.suffix.attributes.hidden, "");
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

test("the Create button is disabled only while the value is confirmed refused", async () => {
  const p = page({
    answers: [
      reply(200, { available: false, reason: "unavailable" }),
      reply(429, { error: "RateLimitExceeded" }),
      reply(200, { available: false, reason: "invalid" }),
      new Error("offline"),
    ],
  });

  p.type("taken");
  await p.fireTimers();
  await p.settle();
  assert.equal(p.status.textContent, "✗ Not available.");
  assert.equal(p.status.className, "status unavailable");
  assert.equal(p.submit.disabled, true);

  // Any edit enables the button again, before the next answer and after a
  // rate-limited one.
  p.type("mine");
  assert.equal(p.submit.disabled, false);
  assert.equal(p.status.textContent, "Checking…");
  assert.equal(p.status.className, "status checking");
  await p.fireTimers();
  await p.settle();
  assert.match(p.status.textContent, /^Too many checks/);
  assert.equal(p.status.className, "status limited");
  assert.equal(p.submit.disabled, false);

  p.type("a");
  await p.fireTimers();
  await p.settle();
  assert.match(p.status.textContent, /^Use 3 to 18 letters/);
  assert.equal(p.status.className, "status invalid");
  assert.equal(p.submit.disabled, true);

  p.type("");
  assert.equal(p.status.className, "status");
  assert.equal(p.submit.disabled, false);
  p.type("mine");
  await p.fireTimers();
  await p.settle();
  assert.equal(p.status.textContent, "Could not check availability.");
  assert.equal(p.status.className, "status unknown");
  assert.equal(p.submit.disabled, false);
});

test("a Create button the page disabled stays disabled", async () => {
  const p = page({
    submitDisabled: true,
    answers: [reply(200, { available: true })],
  });

  p.type("mine");
  assert.equal(p.submit.disabled, true);
  await p.fireTimers();
  await p.settle();
  assert.equal(p.status.textContent, "✓ Available!");
  assert.equal(p.submit.disabled, true);
});

test("the suffix hides once the value has a dot and returns when the dot is gone", () => {
  const p = page();

  assert.notEqual(p.suffix.attributes.hidden, "");
  p.type("alice");
  assert.notEqual(p.suffix.attributes.hidden, "");
  p.type("alice.example");
  assert.equal(p.suffix.attributes.hidden, "");
  p.type("alice.example.test");
  assert.equal(p.suffix.attributes.hidden, "");
  p.type("alice");
  assert.notEqual(p.suffix.attributes.hidden, "");
});

test("a submission in flight keeps the Create button disabled until the page returns", async () => {
  const p = page({
    answers: [
      reply(200, { available: false, reason: "invalid" }),
      reply(200, { available: false, reason: "invalid" }),
      reply(200, { available: true }),
    ],
  });

  p.type("a");
  await p.fireTimers();
  await p.settle();
  assert.equal(p.submit.disabled, true);
  p.type("alice");
  assert.equal(p.submit.disabled, false);

  p.submitPage();
  // The button stays enabled during the submit event itself, then disables
  // when the timer runs so form data is not affected.
  assert.equal(p.submit.disabled, false);
  await p.fireImmediate();
  assert.equal(p.submit.disabled, true);
  // The submit feedback disabled the generate button too; typing keeps it so.
  p.randomButton.disabled = true;
  p.type("other");
  assert.equal(p.randomButton.disabled, true);
  assert.equal(p.submit.disabled, true);

  // The page.s submit feedback restores every button on its own; the value
  // is still refused, so the script disables the Create button again.
  p.submit.disabled = false;
  p.restore();
  await p.fireTimers();
  assert.equal(p.submit.disabled, true);
  p.type("alice");
  assert.equal(p.submit.disabled, false);
  await p.fireTimers();
  await p.settle();
  assert.equal(p.status.textContent, "✓ Available!");
  assert.equal(p.submit.disabled, false);
});

test("a prevented submit event does not lock the Create button disabled", async () => {
  const p = page({
    answers: [reply(200, { available: true })],
  });

  p.type("alice");
  await p.fireTimers();
  await p.settle();
  assert.equal(p.submit.disabled, false);

  p.submitPage({ defaultPrevented: true });
  await p.fireTimers();
  assert.equal(p.submit.disabled, false);
});

import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parHeartbeatScript } from "../../../dist/src/features/email-login/par-heartbeat.js";
import { createLoginForms } from "../../../dist/src/features/email-login/page.mjs";

// Runs the shipped script against a minimal document, timer and fetch.
function heartbeat({ answers, hidden = false }) {
  const forms = [{ hidden: false }, { hidden: false }];
  const message = { textContent: "" };
  const exit = { hidden: true };
  const listeners = {};
  const requests = [];
  let tick;
  let cleared = false;
  const document = {
    hidden,
    querySelector: (selector) =>
      selector === "[data-par-heartbeat]"
        ? { getAttribute: () => "/auth/ping?flow=flow" }
        : null,
    getElementById: (id) =>
      ({ "par-expired-message": message, "par-expired-form": exit })[id] ??
      null,
    querySelectorAll: (selector) =>
      selector === "[data-par-live]" ? forms : [],
    addEventListener: (type, listener) => (listeners[type] = listener),
  };
  const context = {
    document,
    window: { fetch: true },
    fetch: (url, init) => {
      requests.push({ url, init });
      const answer = answers.shift();
      return answer instanceof Error
        ? Promise.reject(answer)
        : Promise.resolve({ json: async () => answer });
    },
    setInterval: (fn, ms) => {
      assert.equal(ms, 60_000);
      tick = fn;
      return 1;
    },
    clearInterval: () => (cleared = true),
  };
  const script = parHeartbeatScript("n").replace(
    /^<script[^>]*>|<\/script>$/g,
    "",
  );
  runInNewContext(script, context);
  return {
    forms,
    message,
    exit,
    requests,
    document,
    listeners,
    get cleared() {
      return cleared;
    },
    async tick() {
      tick();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test("the script carries the nonce it is given", () => {
  assert.match(parHeartbeatScript("abc"), /^<script nonce="abc">/);
});

test("the heartbeat keeps polling through live and transient answers", async () => {
  const page = heartbeat({
    answers: [
      { ok: true },
      { ok: false, reason: "transient" },
      new Error("offline"),
      { ok: true },
    ],
  });
  for (let i = 0; i < 4; i++) await page.tick();

  assert.equal(page.requests.length, 4);
  assert.equal(page.requests[0].url, "/auth/ping?flow=flow");
  assert.equal(page.requests[0].init.credentials, "same-origin");
  assert.equal(page.cleared, false);
  assert.ok(page.forms.every((form) => !form.hidden));
  assert.equal(page.message.textContent, "");
  assert.equal(page.exit.hidden, true);
});

for (const reason of ["par_expired", "flow_expired"]) {
  test(`the heartbeat ends the sign-in on ${reason}`, async () => {
    const page = heartbeat({ answers: [{ ok: false, reason }] });
    await page.tick();

    assert.ok(page.forms.every((form) => form.hidden));
    assert.match(page.message.textContent, /sign-in session expired/);
    assert.equal(page.exit.hidden, false);
    assert.equal(page.cleared, true);
  });
}

test("the heartbeat does not poll a hidden tab, and checks at once when it returns", async () => {
  const page = heartbeat({ hidden: true, answers: [{ ok: true }] });
  await page.tick();
  assert.equal(page.requests.length, 0);

  page.document.hidden = false;
  page.listeners.visibilitychange();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.requests.length, 1);
});

// The script finds these by attribute and id, so the form must carry them.
test("an authorization code page carries what the heartbeat script looks for", async () => {
  const { otpForm } = createLoginForms();
  const html = await otpForm(
    { id: "flow+id", email: "a@example.test", requestUri: "request" },
    { csrf: "token" },
  );

  assert.match(html, /data-par-heartbeat/);
  assert.match(html, /data-ping-url="\/auth\/ping\?flow=flow%2Bid"/);
  // The code-sending forms and the cooldown note are hidden together.
  assert.equal(html.match(/data-par-live/g).length, 3);
  // The alert is empty until the script writes the message into it.
  assert.match(html, /<p id="par-expired-message" role="alert"><\/p>/);
  assert.match(
    html,
    /<form id="par-expired-form" method="post" action="\/auth\/abort" hidden[^>]*>/,
  );
  assert.match(html, /name="csrf" value="token"/);
});

test("a standalone code page has no heartbeat or exit controls", async () => {
  const { otpForm } = createLoginForms();
  const html = await otpForm({ id: "flow", email: "a@example.test" }, {});

  assert.doesNotMatch(
    html,
    /data-par-heartbeat|data-par-live|par-expired|auth\/abort/,
  );
});

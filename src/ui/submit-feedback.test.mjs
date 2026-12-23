import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  installSubmitFeedback,
  submitFeedbackScript,
} from "../../dist/src/ui/submit-feedback.js";

const attributeBag = () => ({
  setAttribute(name, value) {
    this.attributes.set(name, value);
  },
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  },
  removeAttribute(name) {
    this.attributes.delete(name);
  },
});

/** A page with two forms and a submit button each. */
function fakePage() {
  class HTMLInputElement {
    tagName = "INPUT";
    value = "";
    disabled = false;
    attributes = new Map();
  }
  Object.assign(HTMLInputElement.prototype, attributeBag());
  const button = (text, busyLabel) => ({
    tagName: "BUTTON",
    innerHTML: text,
    textContent: text,
    disabled: false,
    attributes: new Map(busyLabel ? [["data-busy-label", busyLabel]] : []),
    ...attributeBag(),
  });
  const authorize = button("Authorize", "Authorizing…");
  const deny = button("Deny");
  const other = button("Other", "Sending…");
  const consent = { tagName: "FORM", elements: [authorize, deny] };
  const elsewhere = { tagName: "FORM", elements: [other] };
  const listeners = {};
  const timers = [];
  runInNewContext(`(${installSubmitFeedback.toString()})(document, window)`, {
    document: {
      addEventListener: (type, handler) => (listeners[type] = handler),
      querySelectorAll: () => [authorize, deny, other],
    },
    window: {
      setTimeout: (callback, delay) => timers.push({ callback, delay }),
      addEventListener: (type, handler) => (listeners[type] = handler),
    },
    HTMLInputElement,
  });
  const flush = () => timers.splice(0).map((timer) => timer.callback());
  return {
    authorize,
    deny,
    other,
    elsewhere,
    timers,
    flush,
    submit(form = consent, submitter = form.elements[0], prevented = false) {
      const event = {
        target: form,
        submitter,
        defaultPrevented: prevented,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      listeners.submit(event);
      return event;
    },
    restored() {
      listeners.pageshow({ persisted: true });
    },
  };
}

test("a submit disables the buttons only after the event, so their name and value post", () => {
  const page = fakePage();
  const first = page.submit();
  assert.equal(first.defaultPrevented, false);
  // Right after the submit event every button is still enabled and keeps its
  // label: the browser builds the form data now.
  assert.equal(page.authorize.disabled, false);
  assert.equal(page.authorize.innerHTML, "Authorize");
  assert.equal(page.timers.length, 1);
  assert.equal(page.timers[0].delay, 0);
  page.flush();
  assert.equal(page.authorize.disabled, true);
  assert.equal(page.authorize.getAttribute("aria-busy"), "true");
  assert.equal(page.authorize.textContent, "Authorizing…");
});

test("only the pressed button shows its busy label; the rest are just disabled", () => {
  const page = fakePage();
  page.submit();
  page.flush();
  for (const control of [page.deny, page.other]) {
    assert.equal(control.disabled, true);
    assert.equal(control.getAttribute("aria-busy"), null);
    assert.equal(control.textContent, control === page.deny ? "Deny" : "Other");
  }
});

test("a second submit anywhere on the page is blocked while one is in flight", () => {
  const page = fakePage();
  page.submit();
  const again = page.submit();
  assert.equal(again.defaultPrevented, true);
  const elsewhere = page.submit(page.elsewhere, page.other);
  assert.equal(elsewhere.defaultPrevented, true);
  assert.equal(page.timers.length, 1);
  // After the buttons are disabled it stays blocked until the page returns.
  page.flush();
  assert.equal(page.submit().defaultPrevented, true);
});

test("a submit another script already cancelled is left alone", () => {
  const page = fakePage();
  const event = page.submit(undefined, undefined, true);
  assert.equal(page.timers.length, 0);
  assert.equal(event.defaultPrevented, true);
  // Nothing is in flight, so the next submit goes through.
  assert.equal(page.submit().defaultPrevented, false);
});

test("a page restored from the back-forward cache gets its buttons back", () => {
  const page = fakePage();
  page.submit();
  page.flush();
  assert.equal(page.authorize.disabled, true);
  page.restored();
  assert.equal(page.authorize.disabled, false);
  assert.equal(page.authorize.innerHTML, "Authorize");
  assert.equal(page.authorize.getAttribute("aria-busy"), null);
  assert.equal(page.submit().defaultPrevented, false);
});

test("the script tag runs the same code under the page's nonce", () => {
  const tag = submitFeedbackScript("abc123");
  assert.ok(tag.startsWith('<script nonce="abc123">('));
  assert.ok(tag.includes("installSubmitFeedback"));
});

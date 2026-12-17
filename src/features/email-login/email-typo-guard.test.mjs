import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  emailTypoGuardScript,
  suggestEmailAddress,
} from "../../../dist/src/features/email-login/email-typo-guard.js";

test("common single-edit domain typos get the provider's address", () => {
  for (const [typed, expected] of [
    ["ada@gmial.com", "ada@gmail.com"], // transposition
    ["ada@gmal.com", "ada@gmail.com"], // deletion
    ["ada@gmail.con", "ada@gmail.com"], // substitution
    ["ada@gmaill.com", "ada@gmail.com"], // insertion
    ["ada@hotmial.com", "ada@hotmail.com"],
    ["ada@outlok.com", "ada@outlook.com"],
    ["ada@yaho.com", "ada@yahoo.com"],
    ["ada@icoud.com", "ada@icloud.com"],
  ])
    assert.equal(suggestEmailAddress(typed), expected, typed);
});

test("the local part is kept exactly and the domain match ignores case and padding", () => {
  assert.equal(
    suggestEmailAddress("  Ada.Lovelace+tag@GMIAL.com "),
    "Ada.Lovelace+tag@gmail.com",
  );
});

test("exact providers, distant domains and other organisations get no suggestion", () => {
  for (const typed of [
    "ada@gmail.com",
    "ada@GMAIL.COM",
    "ada@yahoo.com",
    "ada@gmxyl.com", // two edits away
    "ada@example.org",
    "ada@hypercerts.org",
    "ada@mail.gmail.com",
    "ada@yahoo.co.uk",
  ])
    assert.equal(suggestEmailAddress(typed), null, typed);
});

test("input that is not one address gets no suggestion", () => {
  for (const typed of [
    "",
    "ada",
    "@gmial.com",
    "ada@",
    "ada@@gmial.com",
    "a@b@gmial.com",
  ])
    assert.equal(suggestEmailAddress(typed), null, typed);
});

// A minimal stand-in for the browser objects the enhancement touches.
function fakeEmailPage(initial = "") {
  const handlers = [];
  const element = (extra = {}) => ({
    focused: false,
    focus() {
      this.focused = true;
    },
    addEventListener(type, handler) {
      handlers.push({ target: this, type, handler });
    },
    ...extra,
  });
  const input = element({ value: initial });
  const text = element({ textContent: "" });
  const accept = element();
  const dismiss = element();
  const parts = { suggestion: text, accept, dismiss };
  const form = element({
    elements: { namedItem: (name) => (name === "email" ? input : null) },
  });
  const banner = element({
    hidden: true,
    closest: () => form,
    querySelector: (selector) =>
      parts[/data-email-typo="(\w+)"/.exec(selector)?.[1]] ?? null,
  });
  runInNewContext(emailTypoGuardScript(), {
    document: { querySelector: () => banner },
  });
  const fire = (target, type, event = {}) => {
    for (const entry of handlers)
      if (entry.target === target && entry.type === type) entry.handler(event);
  };
  const type = (value) => {
    input.value = value;
    fire(input, "input");
  };
  const trySubmit = () => {
    const event = {
      prevented: false,
      preventDefault() {
        this.prevented = true;
      },
    };
    fire(form, "submit", event);
    return !event.prevented;
  };
  return {
    banner,
    input,
    text,
    accept,
    dismiss,
    fire,
    type,
    trySubmit,
  };
}

test("the enhancement holds the form while a suggestion is open", () => {
  const page = fakeEmailPage();
  assert.equal(page.banner.hidden, true);
  page.type("ada@gmial.com");
  assert.equal(page.banner.hidden, false);
  assert.equal(page.text.textContent, "ada@gmail.com");
  assert.equal(page.trySubmit(), false, "submission is blocked");
  assert.equal(page.input.value, "ada@gmial.com", "nothing is auto-corrected");
  assert.equal(page.accept.focused, true);
});

test("accepting replaces the address and releases the form", () => {
  const page = fakeEmailPage();
  page.type("ada@gmial.com");
  page.fire(page.accept, "click");
  assert.equal(page.input.value, "ada@gmail.com");
  assert.equal(page.banner.hidden, true);
  assert.equal(page.trySubmit(), true);
});

test("dismissing keeps the typed address, releases the form and re-checks edits", () => {
  const page = fakeEmailPage();
  page.type("ada@gmial.com");
  page.fire(page.dismiss, "click");
  assert.equal(page.input.value, "ada@gmial.com");
  assert.equal(page.banner.hidden, true);
  assert.equal(page.trySubmit(), true);
  page.type("ada@gmal.com");
  assert.equal(page.banner.hidden, false, "a new typo is suggested again");
  page.type("ada@example.org");
  assert.equal(page.banner.hidden, true);
});

test("an address already filled in on load is checked", () => {
  const page = fakeEmailPage("ada@gnail.com");
  assert.equal(page.banner.hidden, false);
  assert.equal(page.text.textContent, "ada@gmail.com");
});

test("a value that arrives without an input event is checked when the form is submitted", () => {
  const page = fakeEmailPage();
  page.input.value = "ada@gmial.com"; // autofill or a restored form
  assert.equal(page.trySubmit(), false);
  assert.equal(page.banner.hidden, false);
  assert.equal(page.text.textContent, "ada@gmail.com");
  assert.equal(page.accept.focused, true);
});

test("keeping the typed address ignores case and surrounding spaces", () => {
  const page = fakeEmailPage();
  page.type("Ada@Gmial.com");
  page.fire(page.dismiss, "click");
  assert.equal(page.banner.hidden, true);
  page.type(" ada@GMIAL.com ");
  assert.equal(page.banner.hidden, true, "still dismissed");
  assert.equal(page.trySubmit(), true);
});

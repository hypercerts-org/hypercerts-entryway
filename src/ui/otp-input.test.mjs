import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  filterOtpInput,
  otpInputScript,
  pasteOtpInput,
} from "../../dist/src/ui/otp-input.js";

test("numeric codes keep digits only and stop at the policy length", () => {
  assert.equal(filterOtpInput("a1-!", "numeric", 8), "1");
  assert.equal(filterOtpInput("1-2 3a", "numeric", 8), "123");
  assert.equal(filterOtpInput("12345678901", "numeric", 8), "12345678");
  assert.equal(filterOtpInput("٣４", "numeric", 8), "", "non-ASCII digits");
});

test("alphanumeric codes keep ASCII letters and digits, upper-cased", () => {
  assert.equal(filterOtpInput("a1-!", "alphanumeric", 8), "A1");
  assert.equal(filterOtpInput("1-b 3!", "alphanumeric", 8), "1B3");
  assert.equal(filterOtpInput("ßé9", "alphanumeric", 8), "9");
  assert.equal(filterOtpInput("abcdefghijklmn", "alphanumeric", 6), "ABCDEF");
});

test("a pasted code spreads across the whole field", () => {
  assert.deepEqual(pasteOtpInput("", 0, 0, " 1234 5678\n", "numeric", 8), {
    value: "12345678",
    caret: 8,
  });
  assert.deepEqual(pasteOtpInput("", 0, 0, "ab-12 cd", "alphanumeric", 6), {
    value: "AB12CD",
    caret: 6,
  });
});

test("a complete pasted code replaces a half-typed one", () => {
  assert.equal(
    pasteOtpInput("123", 3, 3, "87654321", "numeric", 8).value,
    "87654321",
  );
});

test("a partial paste is inserted at the selection and filtered", () => {
  assert.deepEqual(pasteOtpInput("12", 2, 2, "3-4a", "numeric", 8), {
    value: "1234",
    caret: 4,
  });
  assert.deepEqual(pasteOtpInput("1234", 1, 3, "9", "numeric", 8), {
    value: "194",
    caret: 2,
  });
  assert.equal(
    pasteOtpInput("1234567", 7, 7, "89", "numeric", 8).value,
    "12345678",
  );
});

// Minimal stand-in for the input and document the script touches.
function fakeOtpInput({ length = 8, charset = "numeric", value = "" } = {}) {
  const handlers = {};
  const announced = [];
  const attributes = {
    "data-otp-length": String(length),
    "data-otp-charset": charset,
  };
  const input = {
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    getAttribute: (name) => attributes[name] ?? null,
    addEventListener: (type, handler) => {
      handlers[type] = handler;
    },
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    },
    dispatchEvent(event) {
      announced.push([event.type, this.value]);
      handlers[event.type]?.(event);
    },
  };
  runInNewContext(otpInputScript(), {
    document: { querySelectorAll: () => [input] },
    Array,
    Number,
    Event,
  });
  return {
    input,
    handlers,
    announced,
    type(text) {
      input.value = text;
      handlers.input();
    },
    paste(text) {
      const event = {
        prevented: false,
        clipboardData: { getData: () => text },
        preventDefault() {
          this.prevented = true;
        },
      };
      handlers.paste(event);
      return event;
    },
  };
}

test("typing a character the policy forbids removes it", () => {
  const numeric = fakeOtpInput();
  numeric.type("a");
  assert.equal(numeric.input.value, "");
  numeric.type("7");
  assert.equal(numeric.input.value, "7");

  const letters = fakeOtpInput({ charset: "alphanumeric" });
  letters.type("-");
  assert.equal(letters.input.value, "");
  letters.type("b");
  assert.equal(letters.input.value, "B");
});

test("pasting is handled by the page, keeping only allowed characters", () => {
  const page = fakeOtpInput({ length: 6 });
  const event = page.paste("1-2 3a");
  assert.equal(event.prevented, true);
  assert.equal(page.input.value, "123");
  assert.equal(page.input.selectionStart, 3);
  page.paste("987654321");
  assert.equal(page.input.value, "987654");
  // The page's other scripts learn of a paste as of typing, so a pasted code
  // fills the boxes and submits.
  assert.deepEqual(page.announced, [
    ["input", "123"],
    ["input", "987654"],
  ]);
});

test("an input without a usable length is left alone", () => {
  const page = fakeOtpInput({ length: 0 });
  assert.deepEqual(Object.keys(page.handlers), []);
});

import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { installCodeBoxes } from "../../../dist/src/features/email-login/code-boxes.js";

const attributeBag = () => {
  const attributes = new Map();
  return {
    attributes,
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
  };
};

/** A code page: one input over `length` boxes, inside the verify form. */
function codePage(
  { value = "", focused = true, length = 6, requestSubmit = true } = {},
  { boxes = true } = {},
) {
  const cells = Array.from({ length }, attributeBag);
  const submits = [];
  const verify = { name: "verify" };
  const input = {
    value,
    selectionStart: value.length,
    listeners: {},
    addEventListener(type, handler) {
      this.listeners[type] = handler;
    },
    form: {
      ...(requestSubmit
        ? {
            requestSubmit(submitter) {
              submits.push({ value: input.value, submitter });
            },
          }
        : {}),
      querySelector: () => verify,
    },
  };
  const container = { ...attributeBag(), querySelector: () => input };
  const document = {
    activeElement: focused ? input : null,
    querySelector: () => (boxes ? container : null),
    querySelectorAll: () => cells,
  };
  runInNewContext(`(${installCodeBoxes.toString()})(document)`, { document });
  return {
    document,
    container,
    cells,
    submits,
    input,
    verify,
    type(next, caret = next.length) {
      input.value = next;
      input.selectionStart = caret;
      input.listeners.input({ type: "input" });
    },
  };
}

test("a page rendered with an empty field, as after a refused code, submits nothing", () => {
  const page = codePage();
  assert.deepEqual(page.submits, []);
  assert.ok(!page.cells.some((cell) => cell.attributes.has("data-filled")));
});

test("a field a browser restored full submits on no event but a new input", () => {
  // A page rendered with a complete value (Back, a restored form) must not
  // send that old code by itself.
  const page = codePage({ value: "123456" });
  for (const type of ["focus", "blur", "click", "keyup", "select"])
    page.input.listeners[type]();
  assert.deepEqual(page.submits, []);
  // Only the person typing the code again submits it.
  page.type("123455");
  page.type("123456");
  assert.deepEqual(
    page.submits.map(({ value }) => value),
    ["123455", "123456"],
  );
});

test("a complete code submits once, through requestSubmit on the verify form, as if Verify was pressed", () => {
  const page = codePage();
  for (const digit of [1, 2, 3, 4, 5]) page.type("1".repeat(digit));
  assert.deepEqual(page.submits, []);
  page.type("1".repeat(6));
  assert.deepEqual(page.submits, [{ value: "111111", submitter: page.verify }]);
  // Further events on the same complete code submit nothing more.
  page.input.listeners.keyup();
  page.input.listeners.click();
  page.type("111111");
  assert.equal(page.submits.length, 1);
  // Editing the code allows one more attempt once it is complete again.
  page.type("11111");
  page.type("111112");
  assert.equal(page.submits.length, 2);
  assert.equal(page.submits[1].value, "111112");
});

test("only the box at the caret is marked, and each filled box loses its placeholder", () => {
  const page = codePage({ focused: false });
  assert.ok(page.container.attributes.has("data-enhanced"));
  page.type("123");
  // An unfocused input marks no box as active.
  assert.ok(!page.cells.some((cell) => cell.attributes.has("data-active")));
  page.document.activeElement = page.input;
  page.input.listeners.focus();
  assert.deepEqual(
    page.cells.map((cell) => [...cell.attributes].map(([name]) => name)),
    [
      ["data-filled"],
      ["data-filled"],
      ["data-filled"],
      ["data-active"],
      [],
      [],
    ],
  );
  // A caret inside the code marks that box instead.
  page.input.selectionStart = 1;
  page.input.listeners.keyup();
  assert.ok(page.cells[1].attributes.has("data-active"));
  assert.ok(!page.cells[3].attributes.has("data-active"));
  page.document.activeElement = null;
  page.input.listeners.blur();
  assert.ok(!page.cells.some((cell) => cell.attributes.has("data-active")));
});

test("without the boxes or requestSubmit the enhancement installs nothing", () => {
  for (const page of [
    codePage({}, { boxes: false }),
    codePage({ requestSubmit: false }),
  ]) {
    assert.deepEqual(page.submits, []);
    assert.deepEqual(page.input.listeners, {});
    assert.ok(!page.container.attributes.has("data-enhanced"));
  }
});

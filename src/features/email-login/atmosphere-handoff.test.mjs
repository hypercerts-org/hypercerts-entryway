import assert from "node:assert/strict";
import test from "node:test";
import {
  ATMOSPHERE_IDS,
  atmosphereToggleScript,
} from "../../../dist/src/features/email-login/atmosphere-handoff.js";

// A just-enough DOM for the page script: the elements it looks up by id, with
// the properties it reads and writes. Rendered as the server leaves them: the
// handle form visible and the toggle hidden.
function pageWithHandoff() {
  const focused = [];
  const element = (extra = {}) => ({
    hidden: false,
    focus() {
      focused.push(this);
    },
    ...extra,
  });
  let click;
  // The toggle is ePDS's one social button: a label span and a mode class.
  const label = { textContent: "Sign in with Atmosphere" };
  const classes = new Set();
  const byId = {
    [ATMOSPHERE_IDS.emailForm]: element(),
    [ATMOSPHERE_IDS.emailInput]: element(),
    [ATMOSPHERE_IDS.handleForm]: element(),
    [ATMOSPHERE_IDS.handleInput]: element(),
    [ATMOSPHERE_IDS.divider]: element(),
    [ATMOSPHERE_IDS.toggle]: element({
      hidden: true,
      querySelector: (selector) =>
        selector === ".btn-atproto-label" ? label : null,
      classList: {
        toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      },
      addEventListener: (_type, listener) => (click = listener),
    }),
  };
  const document = { getElementById: (id) => byId[id] ?? null };
  const markup = atmosphereToggleScript("abc123");
  const source = /^<script nonce="abc123">(.*)<\/script>$/s.exec(markup)?.[1];
  assert.ok(source, "the script carries the page's nonce");
  new Function("document", source)(document);
  return {
    form: byId[ATMOSPHERE_IDS.emailForm],
    email: byId[ATMOSPHERE_IDS.emailInput],
    handleForm: byId[ATMOSPHERE_IDS.handleForm],
    handle: byId[ATMOSPHERE_IDS.handleInput],
    divider: byId[ATMOSPHERE_IDS.divider],
    toggle: byId[ATMOSPHERE_IDS.toggle],
    label,
    classes,
    focused,
    click: () => click(),
  };
}

test("the page script hides the handle form behind the toggle and switches modes", () => {
  const page = pageWithHandoff();
  // Enhanced email mode: the toggle is revealed and the handle form hidden.
  assert.equal(page.toggle.hidden, false);
  assert.equal(page.handleForm.hidden, true);
  assert.equal(page.form.hidden, false);
  assert.equal(page.divider.hidden, false);

  page.click();
  assert.equal(page.form.hidden, true);
  assert.equal(page.handleForm.hidden, false);
  assert.equal(page.divider.hidden, true);
  assert.equal(page.label.textContent, "Sign in with email");
  // The class lets the stylesheet swap the icon for the envelope.
  assert.deepEqual([...page.classes], ["handle-mode"]);
  assert.equal(page.focused.at(-1), page.handle);

  page.click();
  assert.equal(page.form.hidden, false);
  assert.equal(page.handleForm.hidden, true);
  assert.equal(page.divider.hidden, false);
  assert.equal(page.label.textContent, "Sign in with Atmosphere");
  assert.deepEqual([...page.classes], []);
  assert.equal(page.focused.at(-1), page.email);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  createLoginForms,
  maskEmail,
} from "../../../dist/src/features/email-login/page.mjs";

const pages = [];
const { loginForm, loginPage, otpForm } = createLoginForms({
  pageForFlow: (...args) => pages.push(args),
});
const handoffUrl = "https://login.partner.example.org:8443/atmosphere?x=1";
const oauthFlow = { id: "flow", requestUri: "request" };
const handoffFlow = { ...oauthFlow, handleLoginUrl: handoffUrl };

test("the sign-in form offers Atmosphere to an OAuth flow with a hand-off URL, visible without scripting", () => {
  const html = loginForm(handoffFlow, { csrf: "token" });

  // Without the page script the handle form is shown and usable; the toggle,
  // which needs the script, is the only hidden control.
  const handleForm = /<form[^>]*action="\/auth\/atmosphere-handoff"[^>]*>/.exec(
    html,
  )?.[0];
  assert.ok(handleForm);
  assert.doesNotMatch(handleForm, /\bhidden\b/);
  assert.match(
    html,
    /<input[^>]*name="handle"[^>]*placeholder="you\.bsky\.social"/,
  );
  assert.match(html, /<input[^>]*name="csrf"[^>]*value="token"/);
  assert.match(html, /<p class="auth-divider"[^>]*>or<\/p>/);
  const toggle = /<button[^>]*id="atmosphere-toggle"[^>]*>/.exec(html)?.[0];
  assert.ok(toggle);
  assert.match(toggle, /\bhidden\b/);
  assert.match(html, /Sign in with Atmosphere/);
  // A mode switch, not a disclosure: it controls both forms and has no
  // expanded state.
  assert.match(toggle, /aria-controls="email-login atmosphere-login"/);
  assert.doesNotMatch(html, /aria-expanded/);
  assert.match(html, /<form[^>]*action="\/auth\/email"[^>]*id="email-login"/);
  // The hand-off target never reaches the browser; the server holds it.
  assert.ok(!html.includes("partner.example.org"));
});

test("the sign-in form has no Atmosphere controls without a usable hand-off", () => {
  for (const flow of [
    oauthFlow,
    { ...oauthFlow, handleLoginUrl: "" },
    // Standalone sign-in has no client to hand off to.
    { id: "flow", handleLoginUrl: handoffUrl },
  ]) {
    const html = loginForm(flow, { csrf: "token" });

    assert.doesNotMatch(html, /atmosphere/i);
    assert.match(html, /action="\/auth\/email"/);
  }
});

test("the sign-in page carries its hand-off script and origin only for a flow with a hand-off URL", () => {
  pages.length = 0;
  loginPage({}, "Sign in", handoffFlow, { csrf: "t" }, { before: "<p>x</p>" });
  loginPage({}, "Sign in", oauthFlow, { csrf: "t" }, { status: 429 });

  const [[, , body, , , options], [, , plainBody, , plainStatus, plain]] =
    pages;
  assert.ok(body.startsWith("<p>x</p>"));
  const nonce = /<script nonce="([^"]+)">/.exec(body)?.[1];
  assert.ok(nonce);
  assert.deepEqual(options, {
    scriptNonce: nonce,
    formOrigins: ["https://login.partner.example.org:8443"],
  });
  assert.match(body, /"atmosphere-toggle"/);
  assert.doesNotMatch(plainBody, /"atmosphere-toggle"/);
  assert.equal(plainStatus, 429);
  const plainNonce = /<script nonce="([^"]+)">/.exec(plainBody)?.[1];
  assert.ok(plainNonce);
  assert.deepEqual(plain, { scriptNonce: plainNonce });
});

test("a masked code page never contains the address or its local part", async () => {
  const flow = { id: "flow", email: "karma.secret@zoepa.com", maskEmail: true };

  for (const html of [
    await otpForm(flow, {}),
    await otpForm(flow, {}, "Wait five seconds.", flow.email),
  ]) {
    assert.ok(html.includes("***a.***t@***a.***m"));
    assert.ok(!html.includes("karma.secret"));
    assert.match(
      html,
      /<input(?=[^>]*id="change-email")(?=[^>]*value="")[^>]*>/,
    );
  }
});

test("a typed address is shown in full and prefilled for changes", async () => {
  const html = await otpForm({ id: "flow", email: "karma@zoepa.com" }, {});

  assert.ok(html.includes("<strong>karma@zoepa.com</strong>"));
  assert.match(
    html,
    /<input(?=[^>]*id="change-email")(?=[^>]*value="karma@zoepa.com")[^>]*>/,
  );
});

test("a single-character part of a masked address becomes three stars", () => {
  assert.equal(maskEmail("k@a.co"), "***@***.***o");
});

test("an address without a usable local part is not partially echoed", () => {
  assert.equal(maskEmail("@zoepa.com"), "your account email");
  assert.equal(maskEmail(undefined), "your account email");
});

test("the email form carries the typo guard only when its page supplies a nonce", () => {
  const flow = { id: "flow" };
  const plain = loginForm(flow, { csrf: "token" });
  assert.ok(!plain.includes("<script"));

  const scripted = loginForm(flow, { csrf: "token" }, "page-nonce");
  assert.equal(scripted.match(/<script nonce="page-nonce">/g)?.length, 1);
  assert.ok(scripted.indexOf("<script") > scripted.indexOf("<form"));
});

const codeInput = (html) =>
  /<input(?=[^>]*id="otp")[^>]*>/.exec(html)?.[0] ?? "";

test("the code input follows the live sign-in code policy on every render", async () => {
  const policy = { length: 8, charset: "numeric" };
  const forms = createLoginForms({ otpPolicy: async () => policy });
  const flow = { id: "flow", email: "karma@zoepa.com" };

  const digits = codeInput(await forms.otpForm(flow, {}));
  assert.match(digits, /maxlength="8"/);
  assert.match(digits, /minlength="8"/);
  assert.match(digits, /inputmode="numeric"/);
  assert.match(digits, /data-otp-charset="numeric"/);

  Object.assign(policy, { length: 6, charset: "alphanumeric" });
  const letters = codeInput(await forms.otpForm(flow, {}));
  assert.match(letters, /maxlength="6"/);
  assert.match(letters, /minlength="6"/);
  assert.match(letters, /inputmode="text"/);
  assert.match(letters, /autocapitalize="characters"/);
  assert.match(letters, /data-otp-length="6"/);
  assert.match(letters, /data-otp-charset="alphanumeric"/);
});

test("the OAuth code grid draws one cell for each character of the policy", async () => {
  const forms = createLoginForms({
    otpPolicy: async () => ({ length: 11, charset: "alphanumeric" }),
  });
  const html = await forms.otpForm(
    { id: "flow", email: "karma@zoepa.com", requestUri: "urn:par:1" },
    {},
  );
  assert.equal(html.match(/class="otp-cell"/g)?.length, 11);
  assert.match(html, /style="--otp-length:11"/);
  assert.match(codeInput(html), /maxlength="11"/);
});

test("without a policy source the code page keeps the eight-digit default", async () => {
  const html = await otpForm({ id: "flow", email: "karma@zoepa.com" }, {});
  assert.match(codeInput(html), /maxlength="8"/);
  assert.match(codeInput(html), /data-otp-charset="numeric"/);
});

test("the code form carries its input script only when its page supplies a nonce", async () => {
  const flow = { id: "flow", email: "karma@zoepa.com" };
  assert.ok(!(await otpForm(flow, {})).includes("<script"));

  const scripted = await otpForm(flow, {}, "", flow.email, "page-nonce");
  assert.equal(scripted.match(/<script nonce="page-nonce">/g)?.length, 1);
  assert.match(scripted, /filterOtpInput/);
  assert.ok(scripted.indexOf("<script") > scripted.indexOf("<form"));
});

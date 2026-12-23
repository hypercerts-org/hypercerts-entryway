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
  // ePDS's divider and its one social button, whose icon follows the mode.
  assert.match(
    html,
    /<p class="divider auth-divider"[^>]*><span>or<\/span><\/p>/,
  );
  const toggle = /<button[^>]*id="atmosphere-toggle"[^>]*>/.exec(html)?.[0];
  assert.ok(toggle);
  assert.match(toggle, /\bhidden\b/);
  assert.match(html, /class="btn-social btn-atproto atmosphere-toggle"/);
  assert.match(
    html,
    /<span class="btn-atproto-label">Sign in with Atmosphere<\/span>/,
  );
  // In handle mode the form's own button reads "Sign in".
  assert.match(
    html,
    /<button type="submit" class="btn-primary" data-busy-label="Signing in…">Sign in<\/button>/,
  );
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

test("the sign-in page carries its hand-off script and origin only for a flow with a hand-off URL", async () => {
  pages.length = 0;
  await loginPage(
    {},
    "Sign in",
    handoffFlow,
    { csrf: "t" },
    { before: "<p>x</p>" },
  );
  await loginPage({}, "Sign in", oauthFlow, { csrf: "t" }, { status: 429 });

  const [[, , body, , , options], [, , plainBody, , plainStatus, plain]] =
    pages;
  assert.ok(body.startsWith("<p>x</p>"));
  const nonce = /<script nonce="([^"]+)">/.exec(body)?.[1];
  assert.ok(nonce);
  // The email form is the one sign-in screen that asks for the terms line.
  assert.deepEqual(options, {
    scriptNonce: nonce,
    terms: true,
    formOrigins: ["https://login.partner.example.org:8443"],
  });
  assert.match(body, /"atmosphere-toggle"/);
  assert.doesNotMatch(plainBody, /"atmosphere-toggle"/);
  assert.equal(plainStatus, 429);
  const plainNonce = /<script nonce="([^"]+)">/.exec(plainBody)?.[1];
  assert.ok(plainNonce);
  assert.deepEqual(plain, { scriptNonce: plainNonce, terms: true });
});

test("the sign-in form follows ePDS: an Email field, a Continue button and the application's name", () => {
  const named = createLoginForms(
    { pageForFlow() {} },
    { clientName: (flow) => flow.client },
  );
  const html = named.loginForm(
    { id: "flow", requestUri: "request", client: "certified.app" },
    { csrf: "token" },
  );
  assert.match(
    html,
    /<p class="subtitle sign-in-subtitle">Continue to <strong>certified\.app<\/strong><\/p>/,
  );
  assert.match(html, /<div class="field"><label for="email">Email<\/label>/);
  assert.match(html, /placeholder="you@example.com"/);
  assert.match(
    html,
    /<button type="submit" class="btn-primary" data-busy-label="Sending…">Continue<\/button>/,
  );
  // Enter in the field submits the form that holds the button.
  assert.ok(
    html.indexOf('name="email"') < html.indexOf('data-busy-label="Sending…"'),
  );
  // A standalone sign-in has no application to continue to.
  const standalone = named.loginForm(
    { id: "flow", client: "certified.app" },
    { csrf: "token" },
  );
  assert.doesNotMatch(standalone, /sign-in-subtitle/);
  // A refused send returns the typed address to the field.
  const prefilled = named.loginForm(
    { id: "flow" },
    { csrf: "token" },
    undefined,
    {
      email: "typed@example.test",
    },
  );
  assert.match(prefilled, /value="typed@example\.test"/);
  // Every sign-in card ends with "Learn more".
  assert.match(html, /class="learn-more"/);
  assert.ok(
    html.indexOf('class="learn-more"') >
      html.indexOf('data-busy-label="Sending…"'),
  );
});

test("a code page always masks the address and offers no field that would echo it", async () => {
  // Whatever the flow says, the page shows the address masked: a flow that
  // stores the old release's marker and one that does not.
  for (const flow of [
    { id: "flow", email: "karma.secret@zoepa.com" },
    { id: "flow", email: "karma.secret@zoepa.com", maskEmail: false },
  ]) {
    const html = await otpForm(flow, {});
    assert.match(
      html,
      /We sent an 8-digit code to <strong>ka\*\*\*@zoepa\.com<\/strong>/,
    );
    assert.ok(!html.includes("karma.secret"));
    assert.doesNotMatch(html, /<input[^>]*type="email"/);
    assert.match(html, /action="\/auth\/another-account"/);
  }
});

test("the code page follows ePDS: boxes with placeholders, Verify, two side actions and recovery", async () => {
  const html = await otpForm(
    { id: "flow", email: "karma@zoepa.com", requestUri: "urn:par:1" },
    {},
    { error: "Invalid or expired code. Please try again." },
  );
  // One native input keeps autofill, the accessible name and one password
  // manager hint; the boxes are drawn around it.
  const input = /<input(?=[^>]*id="otp")[^>]*>/.exec(html)?.[0];
  assert.match(input, /autocomplete="one-time-code"/);
  assert.match(input, /data-1p-ignore/);
  assert.match(input, /placeholder="0"/);
  assert.match(
    html,
    /<label class="code-boxes-label" for="otp">Sign-in code<\/label>/,
  );
  assert.match(html, /class="otp-boxes otp-cells code-boxes"/);
  // The error sits between the boxes and the button, and the input names it.
  const boxes = html.indexOf('class="otp-boxes');
  const error = html.indexOf(
    'class="flash-msg error" id="otp-error" role="alert">Invalid or expired code. Please try again.',
  );
  assert.match(
    input,
    /aria-describedby="otp-help otp-error" aria-invalid="true"/,
  );
  const verify = html.indexOf('data-busy-label="Verifying…"');
  assert.ok(boxes < error && error < verify);
  assert.match(
    html,
    /<button type="submit" class="btn-primary" data-busy-label="Verifying…">\s*Verify\s*<\/button>/,
  );
  assert.match(
    html,
    /<button type="submit" class="btn-secondary" data-busy-label="Sending…">\s*Send a new code\s*<\/button>/,
  );
  assert.match(html, /action="\/auth\/another-account"/);
  assert.match(
    html,
    /<button type="submit" class="btn-secondary">Use a different email<\/button>/,
  );
  assert.match(
    html,
    /<a href="\/recover" class="recovery-link">Recover with backup email<\/a>/,
  );
  assert.doesNotMatch(html, /Wait five seconds|ten-minute/);
  assert.match(html, /class="learn-more"/);
});

test("a resend shows ePDS's confirmation, and an alphanumeric code its own placeholder", async () => {
  const html = await otpForm(
    { id: "flow", email: "karma@zoepa.com" },
    {},
    {
      sent: true,
    },
  );
  assert.match(
    html,
    /class="flash-msg success" role="status">\s*Sent! Make sure to use the new code; earlier ones no longer work\. It may\s+be in your spam folder\./,
  );
  const letters = await createLoginForms({
    otpPolicy: async () => ({ length: 6, charset: "alphanumeric" }),
  }).otpForm({ id: "flow", email: "karma@zoepa.com" }, {});
  assert.match(letters, /We sent a 6-character code to/);
  // Eight and eleven take "an"; the default length is eight.
  const flow = { id: "flow", email: "karma@zoepa.com" };
  for (const [length, article] of [
    [8, "an"],
    [11, "an"],
    [6, "a"],
  ]) {
    const page = await createLoginForms({
      otpPolicy: async () => ({ length, charset: "numeric" }),
    }).otpForm(flow, {});
    assert.match(
      page,
      new RegExp(`We sent ${article} ${length}-digit code to`),
    );
  }
  assert.match(letters, /<span class="otp-placeholder">A<\/span>/);
  assert.doesNotMatch(letters, /<span class="otp-placeholder">0<\/span>/);
});

test("masking follows ePDS: 0, 1 or 2 leading characters for local parts of 1-2, 3-4 and 5+", () => {
  assert.equal(maskEmail("k@a.co"), "***@a.co");
  assert.equal(maskEmail("ka@a.co"), "***@a.co");
  assert.equal(maskEmail("kar@a.co"), "k***@a.co");
  assert.equal(maskEmail("karm@a.co"), "k***@a.co");
  assert.equal(maskEmail("karma@a.co"), "ka***@a.co");
  assert.equal(maskEmail("karma.secret@zoepa.com"), "ka***@zoepa.com");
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
  assert.equal(html.match(/class="otp-box otp-cell"/g)?.length, 11);
  assert.match(html, /style="--otp-length:11"/);
  assert.match(codeInput(html), /maxlength="11"/);
});

test("without a policy source the code page keeps the eight-digit default", async () => {
  const html = await otpForm({ id: "flow", email: "karma@zoepa.com" }, {});
  assert.match(codeInput(html), /maxlength="8"/);
  assert.match(codeInput(html), /data-otp-charset="numeric"/);
});

test("the code form carries its input scripts only when its page supplies a nonce", async () => {
  const flow = { id: "flow", email: "karma@zoepa.com" };
  assert.ok(!(await otpForm(flow, {})).includes("<script"));

  const scripted = await otpForm(flow, {}, {}, "page-nonce");
  // One nonce covers the filter, the boxes' enhancement and nothing else.
  assert.equal(scripted.match(/<script nonce="page-nonce">/g)?.length, 2);
  assert.equal(
    (scripted.match(/<script(?! nonce="page-nonce")/g) ?? []).length,
    0,
  );
  assert.match(scripted, /filterOtpInput/);
  assert.match(scripted, /requestSubmit/);
  assert.ok(scripted.indexOf("<script") > scripted.indexOf("<form"));
});

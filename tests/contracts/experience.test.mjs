import { query } from "../support/database-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openTestDatabase } from "../support/database-fixture.mjs";
import {
  DEFAULT_BRAND,
  renderExperiencePage,
  resolveBrand,
} from "../../dist/src/ui/experience.js";
import { page as sendPage } from "../../dist/src/ui/html.mjs";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { renderRecovery } from "#entryway-ssr/account-recovery";
import { renderCodeForm } from "#entryway-ssr/email-login";
import { renderIncoming } from "#entryway-ssr/external-migration";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createBrowserFlow } from "../../dist/src/http/browser-flow.mjs";
import { createLoginForms } from "../../dist/src/features/email-login/page.mjs";
import { mountEmailLogin } from "../../dist/src/features/email-login/routes.mjs";
import { fakeApp, fakeResponse } from "../support/fake-http.mjs";

async function fixture() {
  const sqlite = await openTestDatabase(":memory:");
  return { sqlite, outbox: createMailOutbox(sqlite) };
}

function clock(start = 1_800_000_000_000) {
  let current = start;
  return {
    now: () => current,
    wait: async (milliseconds) => {
      current += milliseconds;
    },
    advance: (milliseconds) => {
      current += milliseconds;
    },
  };
}

const ids = {
  primary: "https://client.example/client-metadata.json",
  secondary: "https://client.example/client-metadata-secondary.json",
};

test("the default brand is Certified; only its id stays Entryway", () => {
  assert.equal(DEFAULT_BRAND.name, "Certified");
  assert.equal(DEFAULT_BRAND.id, "entryway");
});

test("brand selection uses only exact trusted client ids and falls back to the default brand", () => {
  assert.equal(resolveBrand(ids.primary, ids).id, "hypercerts");
  assert.equal(resolveBrand(ids.secondary, ids).id, "hypercerts-secondary");
  assert.equal(resolveBrand(`${ids.primary}?x=1`, ids).id, "entryway");
  assert.equal(
    resolveBrand("https://attacker.example/client-metadata.json", ids).id,
    "entryway",
  );
  assert.equal(
    resolveBrand({ toString: () => ids.primary }, ids).id,
    "entryway",
  );
  assert.equal(resolveBrand(undefined, ids), DEFAULT_BRAND);
});

test("page renderer escapes titles and preserves security policy without external assets", () => {
  const rendered = renderExperiencePage({
    title: "<script>alert(1)</script>",
    body: "<p>Known-safe route markup</p>",
    brand: resolveBrand(ids.primary, ids),
    policy: {
      formOrigin: "https://client.example",
      scriptNonce: "nonce-value",
    },
  });
  assert.match(rendered.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(rendered.html, /--accent:#3757c8/);
  assert.doesNotMatch(rendered.html, /<script>/);
  assert.doesNotMatch(rendered.html, /<link|<img|@import|url\(/);
  assert.match(rendered.html, /color-scheme:light dark/);
  assert.match(rendered.html, /@media\(prefers-color-scheme:dark\)/);
  assert.match(rendered.contentSecurityPolicy, /default-src 'none'/);
  assert.match(
    rendered.contentSecurityPolicy,
    /form-action 'self' https:\/\/client\.example/,
  );
  assert.match(
    rendered.contentSecurityPolicy,
    /script-src 'nonce-nonce-value'/,
  );
});

test("page renderer injects trusted custom CSS, light/dark favicons and theme-color, with inline styles allowed", () => {
  const customCss = ":root { --page-bg: #101010; }";
  const rendered = renderExperiencePage({
    title: "Sign in",
    body: "<p>Hello</p>",
    policy: {
      layout: "oauth",
      customCss,
      brandColor: "#ff6600",
      favicons: {
        light: "https://partner.example/favicon.svg",
        dark: "https://partner.example/favicon-dark.svg",
        origin: "https://partner.example",
      },
      themeColors: {
        light: "#fafafa",
        dark: "#101010",
      },
    },
  });
  assert.match(
    rendered.html,
    /<style>:root \{ --page-bg: #101010; \}<\/style>/,
  );
  assert.match(rendered.html, /--accent:#ff6600/);
  // The sign-in page is light (one theme-color) but offers both tab icons,
  // because the tab strip follows the OS theme.
  assert.match(
    rendered.html,
    /<link rel="icon" href="https:\/\/partner\.example\/favicon\.svg" media="\(prefers-color-scheme: light\)">/,
  );
  assert.match(
    rendered.html,
    /<link rel="icon" href="https:\/\/partner\.example\/favicon-dark\.svg" media="\(prefers-color-scheme: dark\)">/,
  );
  assert.equal(rendered.html.match(/name="theme-color"/g)?.length, 1);
  assert.match(rendered.html, /<meta name="theme-color" content="#fafafa">/);
  // A signed-in page still follows the OS scheme.
  const themed = renderExperiencePage({
    title: "S",
    body: "",
    policy: {
      layout: "settings",
      themeColors: { light: "#fafafa", dark: "#101010" },
    },
  });
  assert.match(
    themed.html,
    /<meta name="theme-color" content="#fafafa" media="\(prefers-color-scheme: light\)">/,
  );
  assert.match(
    themed.html,
    /<meta name="theme-color" content="#101010" media="\(prefers-color-scheme: dark\)">/,
  );
  // The page's own styles are inline attributes and one style element, so
  // style-src must be 'unsafe-inline' alone: under CSP 2 and later a hash
  // or nonce in the list makes browsers ignore 'unsafe-inline', which drops
  // the sign-in shell whenever a trusted client has custom CSS.
  const styleSrc = /style-src ([^;]*);/.exec(rendered.contentSecurityPolicy)[1];
  assert.equal(styleSrc, "'unsafe-inline'");
  assert.doesNotMatch(rendered.contentSecurityPolicy, /sha256-|nonce-/);
  // The client's stylesheet still reaches the page.
  assert.ok(rendered.html.includes(customCss));
  assert.match(
    rendered.contentSecurityPolicy,
    /img-src 'self' https:\/\/partner\.example/,
  );

  const darkForced = renderExperiencePage({
    title: "Sign in",
    body: "<p>Hello</p>",
    policy: { layout: "oauth", colorScheme: "dark" },
  });
  assert.match(darkForced.html, /data-color-scheme="dark"/);
  assert.match(darkForced.html, /color-scheme:dark/);
  assert.match(darkForced.html, /href="\/favicon-dark\.svg"/);
  assert.match(darkForced.html, /href="\/favicon\.svg"/);
});

const AUTH_STYLE = "Sign-in shell: the `oauth` and `standalone` layouts";

test("sign-in pages are light by default, and a trusted stylesheet still comes last", () => {
  for (const layout of ["oauth", "standalone"]) {
    const rendered = renderExperiencePage({
      title: "Sign in",
      body: "<p>Hi</p>",
      policy: { layout, customCss: ":root { --accent: #123456; }" },
    });
    const { html } = rendered;
    assert.match(html, /data-color-scheme="light"/);
    assert.match(html, /:root\{color-scheme:light;/);
    assert.doesNotMatch(html, /prefers-color-scheme:dark/);
    // One light theme-color; both tab icons, as the tab strip follows the OS.
    assert.equal(html.match(/name="theme-color"/g)?.length, 1);
    assert.match(
      html,
      /<link rel="icon" type="image\/svg\+xml" href="\/favicon\.svg" media="\(prefers-color-scheme: light\)">/,
    );
    assert.match(
      html,
      /<link rel="icon" type="image\/svg\+xml" href="\/favicon-dark\.svg" media="\(prefers-color-scheme: dark\)">/,
    );
    // Component styles, then the sign-in shell, then the client's stylesheet.
    const components = html.search(/\.hc-lockup\s*\{/);
    const shell = html.indexOf(AUTH_STYLE);
    const trusted = html.indexOf("<style>:root { --accent: #123456; }</style>");
    assert.ok(components > 0 && shell > components, layout);
    assert.ok(trusted > shell, layout);
    assert.match(
      html,
      /<body><div class="page-wrap"><main class="container" data-screen="sign-in" data-layout="/,
    );
    assert.match(html, /<title>Sign in · Certified<\/title>/);
    assert.match(html, /class="client-logo" aria-hidden="true"><svg/);
    assert.match(
      html,
      /<footer class="powered-by"><a href="https:\/\/certified\.app\/" target="_blank" rel="noopener noreferrer">Powered by <span role="img" aria-label="Certified">/,
    );
    assert.match(
      html,
      /<main[^>]*><div class="client-logo"[^>]*>.*<\/div><h1>Sign in<\/h1><p>Hi<\/p><\/main>/s,
    );
  }
  // A page that names its scheme keeps it.
  const dark = renderExperiencePage({
    title: "Sign in",
    body: "",
    policy: { layout: "oauth", colorScheme: "dark" },
  });
  assert.match(dark.html, /data-color-scheme="dark"/);
  assert.match(dark.html, /:root\{--page:#121212/);
});

test("signed-in and admin shells are unchanged: no sign-in styles, wrapper or light scheme", () => {
  for (const policy of [
    { layout: "account" },
    { layout: "settings" },
    { layout: "standalone", theme: "hypercerts" },
  ]) {
    const { html } = renderExperiencePage({
      title: "Screen",
      body: "",
      policy,
    });
    assert.doesNotMatch(html, new RegExp(AUTH_STYLE));
    const body = html.slice(html.indexOf("</style>"));
    assert.doesNotMatch(body, /page-wrap|data-screen|class="container"/);
    assert.match(html, /<body><main data-layout="/);
    assert.match(html, /color-scheme:light dark/);
  }
});

test("each sign-in screen takes its own card", () => {
  const render = (screen) =>
    renderExperiencePage({
      title: "Authorize",
      body: "<p>Hi</p>",
      policy: { layout: "oauth", screen },
    }).html;
  assert.match(
    render("authorize"),
    /<main class="container" data-screen="authorize" data-slot="card" data-layout="oauth">/,
  );
  assert.doesNotMatch(render("authorize"), /<footer class="powered-by">/);
  assert.match(
    render("handle"),
    /<main class="container" data-screen="handle" data-layout="oauth"><h1>Authorize<\/h1>/,
  );
  assert.match(render("handle"), /powered-by/);
});

test("a trusted client's logo shows only from an https URL whose origin is a strict CSP source", () => {
  const logo = { url: "https://client.example/logo.png", alt: "Client" };
  const render = (policy) =>
    renderExperiencePage({
      title: "Sign in",
      body: "",
      policy: { layout: "oauth", ...policy },
    });
  const shown = render({ logo });
  assert.match(
    shown.html,
    /<img src="https:\/\/client\.example\/logo\.png" alt="Client" class="client-logo">/,
  );
  assert.match(
    shown.contentSecurityPolicy,
    /img-src 'self' https:\/\/client\.example;/,
  );
  for (const bad of [
    { ...logo, url: "http://client.example/logo.png" },
    { ...logo, url: "https://user:pw@client.example/logo.png" },
    { ...logo, url: "https://u@client.example/logo.png" },
    { ...logo, url: "javascript:alert(1)" },
    { ...logo, url: "https://*.example.org/logo.png" },
  ]) {
    const dropped = render({ logo: bad });
    assert.doesNotMatch(dropped.html, /<img/);
    assert.match(dropped.html, /class="client-logo" aria-hidden="true"><svg/);
    assert.doesNotMatch(
      dropped.contentSecurityPolicy,
      /client\.example;|example\.org/,
    );
  }
  assert.match(
    render({ logo: { ...logo, alt: "<script>x</script>" } }).html,
    /alt="&lt;script&gt;x&lt;\/script&gt;"/,
  );
  // A page outside the sign-in shell never shows a client logo.
  assert.doesNotMatch(
    renderExperiencePage({
      title: "S",
      body: "",
      policy: { layout: "settings", logo },
    }).html,
    /<img/,
  );
});

test("a client with one favicon keeps it for every scheme; only the service's icons come as a light and dark pair", () => {
  const single = renderExperiencePage({
    title: "Sign in",
    body: "",
    policy: {
      layout: "oauth",
      favicons: {
        light: "https://partner.example/favicon.svg",
        origin: "https://partner.example",
      },
    },
  });
  assert.match(
    single.html,
    /<link rel="icon" href="https:\/\/partner\.example\/favicon\.svg">/,
  );
  const icons = single.html.match(/<link rel="icon"[^>]*>/g);
  assert.equal(icons.length, 1);
  assert.doesNotMatch(icons[0], /media=|dark/);
});

test("the sign-in shell is one cascade layer after the component styles, so a client stylesheet wins", () => {
  const { html } = renderExperiencePage({
    title: "Sign in",
    body: "",
    policy: {
      layout: "oauth",
      customCss: ".container { background: rgb(1,2,3); }",
    },
  });
  // One layer, opened after the component and layout rules and closed at the
  // end of the style element, before the client's own unlayered tag.
  const opens = [...html.matchAll(/@layer entryway-auth\s*\{/g)];
  assert.equal(opens.length, 1);
  const open = opens[0].index;
  assert.ok(open > html.indexOf(".hc-lockup"), "after the layout rules");
  const style = html.indexOf("</style>", open);
  assert.equal(html.lastIndexOf("}", style - 1) > open, true);
  assert.equal(html.indexOf("@layer entryway-auth", open + 1), -1);
  assert.ok(
    html.indexOf("<style>.container { background: rgb(1,2,3); }</style>") >
      style,
  );
});

test("the terms line needs both links and follows the screen", () => {
  const terms = {
    termsOfServiceUrl: "https://example.org/terms",
    privacyPolicyUrl: "https://example.org/privacy",
  };
  const render = (policy) =>
    renderExperiencePage({
      title: "Sign in",
      body: "<p>b</p>",
      policy: { layout: "oauth", ...policy },
    }).html;
  const sentence = render({ terms });
  assert.match(
    sentence,
    /<p>b<\/p><\/main><div class="terms">By signing in, you agree to Certified's <a href="https:\/\/example\.org\/terms" class="terms-link" target="_blank" rel="noopener noreferrer">Terms of Use<\/a> and <a href="https:\/\/example\.org\/privacy" class="terms-link" target="_blank" rel="noopener noreferrer">Privacy Policy<\/a>\.<\/div>/,
  );
  assert.match(
    render({ terms, screen: "authorize" }),
    /<p>b<\/p><div class="terms card-links"><a href="https:\/\/example\.org\/terms"[^>]*>Terms<\/a><a href="https:\/\/example\.org\/privacy"[^>]*>Privacy<\/a><\/div><\/main>/,
  );
  // Both URLs must be safe https URLs without credentials; partial or unsafe
  // values are refused at the renderer too.
  for (const invalid of [
    { termsOfServiceUrl: terms.termsOfServiceUrl },
    { privacyPolicyUrl: terms.privacyPolicyUrl },
    {
      termsOfServiceUrl: "javascript:alert(1)",
      privacyPolicyUrl: terms.privacyPolicyUrl,
    },
    {
      termsOfServiceUrl: "http://example.org/terms",
      privacyPolicyUrl: terms.privacyPolicyUrl,
    },
    {
      termsOfServiceUrl: "https://user:pass@example.org/terms",
      privacyPolicyUrl: terms.privacyPolicyUrl,
    },
  ])
    assert.doesNotMatch(render({ terms: invalid }), /class="terms/);
});

test("a Hypercerts-themed standalone page keeps its plain footer, as the account console shows it", () => {
  for (const policy of [
    { layout: "standalone", theme: "hypercerts" },
    { layout: "oauth", theme: "hypercerts" },
  ]) {
    const { html } = renderExperiencePage({ title: "S", body: "", policy });
    assert.match(
      html,
      /<footer class="auth-attribution">Powered by <span role="img" aria-label="Certified"><svg/,
    );
    assert.doesNotMatch(
      html.slice(html.indexOf("</style>")),
      /powered-by|page-wrap/,
    );
    assert.match(html, /\.auth-attribution \{/);
  }
});

test("every sign-in page carries the submit feedback under its own nonce; the renderer alone does not", () => {
  const rendered = renderExperiencePage({
    title: "Sign in",
    body: "<p>Hi</p>",
    policy: { layout: "oauth", scriptNonce: "nonce-1" },
  });
  assert.equal(rendered.html.match(/<script/g)?.length ?? 0, 0);
  const res = fakeResponse();
  sendPage(res, "Sign in", "<form></form>", 200, {
    layout: "oauth",
    scriptNonce: "nonce-1",
  });
  assert.equal(res.body.match(/<script nonce="nonce-1">/g)?.length, 1);
  assert.match(
    res.body,
    /<script nonce="nonce-1">\(function installSubmitFeedback/,
  );
  // A page without a nonce of its own (consent, chooser) gets one drawn here,
  // and the response's policy names it.
  for (const layout of ["oauth", "standalone"]) {
    const plain = fakeResponse();
    sendPage(plain, "Sign in", "<form></form>", 200, { layout });
    const nonce = /script-src 'nonce-([^']+)'/.exec(
      plain.headers["Content-Security-Policy"],
    )?.[1];
    assert.match(nonce, /^[A-Za-z0-9+/]{22}==$/);
    assert.equal(plain.body.match(/<script/g)?.length, 1);
    assert.ok(
      plain.body.includes(
        `<script nonce="${nonce}">(function installSubmitFeedback`,
      ),
    );
  }
  // Nor does a Hypercerts-themed page.
  const themed = fakeResponse();
  sendPage(themed, "Sign in", "<form></form>", 200, {
    layout: "standalone",
    theme: "hypercerts",
    scriptNonce: "n",
  });
  assert.doesNotMatch(themed.body, /installSubmitFeedback/);
});

test("the account chooser posts did from one form, with the other two actions beside the rows", () => {
  const body = renderAccountChooser({
    accounts: [
      {
        did: "did:plc:a",
        handle: "alice.example",
        email: "al***@example.org",
        note: "Sign in again",
      },
      { did: "did:plc:b", status: "taken-down" },
    ],
    action: "/auth/select",
    fields: [
      { name: "flow", value: "f" },
      { name: "csrf", value: "c" },
    ],
    prompt: "Choose an account.",
    anotherEmailAction: "/auth/another-account",
    cancelAction: "/auth/abort",
  }).body;
  assert.equal(body.match(/<form /g)?.length, 1);
  assert.match(
    body,
    /<form method="post" action="\/auth\/select" class="account-chooser">/,
  );
  assert.match(
    body,
    /name="did" value="did:plc:a"[^>]*aria-label="Sign in as @alice.example, Sign in again"/,
  );
  assert.match(
    body,
    /name="did" value="did:plc:b"[^>]*aria-label="Sign in as did:plc:b, taken-down"/,
  );
  assert.match(
    body,
    /<strong class="account-row-handle">\s*alice.example\s*<\/strong>\s*<!--[^>]*-->\s*<span class="account-row-email">al\*\*\*@example.org<\/span>/,
  );
  // The DID is in the row only when it stands in for a missing handle.
  assert.match(
    body,
    /<small class="account-row-redundant">\s*did:plc:a\s*<\/small>/,
  );
  assert.match(
    body,
    /<small(?: class="")?>\s*did:plc:b · taken-down\s*<\/small>/,
  );
  assert.match(body, /<span class="account-row-note">Sign in again<\/span>/);
  assert.match(body, /formaction="\/auth\/another-account"/);
  assert.match(body, /formaction="\/auth\/abort"/);
  // The account console's use: rows only, hidden fields as before.
  const consoleBody = renderAccountChooser({
    accounts: [{ did: "did:plc:a", handle: "alice.example" }],
    action: "/account/select",
    fields: [{ name: "csrf", value: "c" }],
    prompt: "Choose the account to manage.",
  }).body;
  assert.doesNotMatch(consoleBody, /formaction/);
  assert.match(
    consoleBody,
    /<input type="hidden" name="csrf" value="c"\/>\s*(<!--[^>]*-->\s*)*<button[^>]*name="did" value="did:plc:a"/,
  );
});

test("signed-in screens take the Hypercerts theme and may load its fonts; sign-in stays Certified", () => {
  const render = (policy) =>
    renderExperiencePage({ title: "Screen", body: "", policy });
  for (const policy of [
    { layout: "account" },
    { layout: "settings" },
    { layout: "standalone", theme: "hypercerts" },
  ]) {
    const page = render(policy);
    assert.match(page.html, /<html [^>]*data-hc-theme="hypercerts"/);
    assert.match(page.contentSecurityPolicy, /font-src 'self'/);
    assert.match(page.html, /href="\/hypercerts\/favicon-dark\.svg"/);
  }
  for (const layout of ["oauth", "standalone"]) {
    const page = render({ layout });
    assert.match(page.html, /<html [^>]*data-hc-theme="certified"/);
    assert.doesNotMatch(page.contentSecurityPolicy, /font-src/);
  }
});

const otpInputs = (html) =>
  [...html.matchAll(/<input(?=[^>]*data-otp-length)[^>]*>/g)].map(
    (match) => match[0],
  );

test("recovery code inputs keep the fixed eight-digit proof shape", () => {
  for (const step of ["verify", "complete"]) {
    const body = renderRecovery({ step, csrf: "csrf", challengeId: "id" }).body;
    const [input, ...rest] = otpInputs(body);
    assert.equal(rest.length, 0);
    assert.match(input, /maxlength="8"/);
    assert.match(input, /minlength="8"/);
    assert.match(input, /inputmode="numeric"/);
    assert.match(input, /data-otp-length="8"/);
    assert.match(input, /data-otp-charset="numeric"/);
    assert.doesNotMatch(input, /maxlength="256"/);
  }
});

test("code entry pages follow a configured policy and need no script to be usable", () => {
  const props = { otpLength: 10, otpCharset: "alphanumeric" };
  const bodies = {
    standalone: renderCodeForm({
      flow: "flow",
      csrf: "csrf",
      shownEmail: "a@example.test",
      changeEmail: "",
      oauth: false,
      ...props,
    }).body,
    oauth: renderCodeForm({
      flow: "flow",
      csrf: "csrf",
      shownEmail: "a@example.test",
      changeEmail: "",
      oauth: true,
      ...props,
    }).body,
    incoming: renderIncoming({ csrf: "csrf", summary: null, ...props }).body,
  };
  for (const [name, body] of Object.entries(bodies)) {
    const inputs = otpInputs(body);
    assert.ok(inputs.length > 0, name);
    for (const input of inputs) {
      assert.match(input, /maxlength="10"/, name);
      assert.match(input, /minlength="10"/, name);
      assert.match(input, /pattern="\[A-Za-z0-9\]\+"/, name);
      assert.match(input, /inputmode="text"/, name);
      assert.match(input, /data-otp-charset="alphanumeric"/, name);
    }
  }
  // The native attributes alone enforce the policy when the script is blocked.
  assert.match(bodies.standalone, /pattern="\[A-Za-z0-9\]\+"/);
  assert.match(bodies.standalone, /minlength="10"/);
  assert.equal(bodies.oauth.match(/class="otp-box otp-cell"/g)?.length, 10);
});

test("SMTP acceptance marks delivery and clears the stored code", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: { deliver: async () => {} },
  });
  await mail.sendOtp({
    email: "Person@example.com",
    otp: "12345678",
    type: "sign-in",
  });
  assert.equal(
    (await query(sqlite, "SELECT state,code FROM mail_outbox", [], "get"))
      .state,
    "delivered",
  );
  assert.equal(
    (await query(sqlite, "SELECT code FROM mail_outbox", [], "get")).code,
    null,
  );
});

test("mail retries a transient SMTP failure within a bounded attempt budget", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  let attempts = 0;
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: {
      async deliver() {
        attempts++;
        if (attempts === 1) throw Error("private SMTP detail");
      },
    },
  });
  await mail.sendOtp({
    email: "person@example.com",
    otp: "12345678",
    type: "sign-in",
  });
  assert.equal(attempts, 2);
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state,attempt_count FROM mail_outbox",
        [],
        "get",
      )
    ).state,
    "delivered",
  );
  assert.equal(
    (await query(sqlite, "SELECT attempt_count FROM mail_outbox", [], "get"))
      .attempt_count,
    2,
  );
});

test("pending delivery survives service restart", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const row = {
    id: "retry-row",
    recipient: "person@example.com",
    purpose: "sign-in",
    payload: { kind: "otp", code: "12345678" },
    createdAt: fakeClock.now(),
    expiresAt: fakeClock.now() + 600_000,
    attemptCount: 1,
    nextAttemptAt: fakeClock.now(),
    state: "queued",
  };
  await outbox.enqueue(row);
  let attempts = 0;
  const restarted = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: {
      async deliver() {
        attempts++;
      },
    },
  });
  const result = await restarted.retryPending();
  assert.deepEqual(result, { delivered: 1, failed: 0, expired: 0 });
  assert.equal(attempts, 1);
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state,attempt_count FROM mail_outbox",
        [],
        "get",
      )
    ).state,
    "delivered",
  );
  assert.equal(
    (await query(sqlite, "SELECT attempt_count FROM mail_outbox", [], "get"))
      .attempt_count,
    2,
  );
});

test("expired and superseded queued codes are never sent by recovery retry", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const expired = {
    id: "expired-row",
    recipient: "person@example.com",
    purpose: "sign-in",
    payload: { kind: "otp", code: "11111111" },
    createdAt: fakeClock.now() - 600_001,
    expiresAt: fakeClock.now() - 1,
    attemptCount: 0,
    nextAttemptAt: fakeClock.now() - 600_001,
    state: "queued",
  };
  const stale = {
    ...expired,
    id: "stale-row",
    payload: { kind: "otp", code: "22222222" },
    createdAt: fakeClock.now(),
    expiresAt: fakeClock.now() + 600_000,
    nextAttemptAt: fakeClock.now(),
  };
  await outbox.enqueue(expired);
  await outbox.enqueue(stale);
  let sent = 0;
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: {
      deliver: async () => {
        sent++;
      },
    },
  });
  await mail.sendOtp({
    email: stale.recipient,
    otp: "33333333",
    type: stale.purpose,
  });
  const result = await mail.retryPending();
  assert.equal(sent, 1);
  assert.equal(result.expired, 0);
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state FROM mail_outbox WHERE id='expired-row'",
        [],
        "get",
      )
    ).state,
    "expired",
  );
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state FROM mail_outbox WHERE id='stale-row'",
        [],
        "get",
      )
    ).state,
    "expired",
  );
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM mail_outbox WHERE state='delivered'",
        [],
        "get",
      )
    ).count,
    1,
  );
});

test("retry worker skips a message while its SMTP attempt is active", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  let release;
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const transport = {
    async deliver() {
      started();
      await new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport,
  });
  const delivery = mail.sendOtp({
    email: "person@example.com",
    otp: "12345678",
    type: "sign-in",
  });
  await startedPromise;
  const retry = await mail.retryPending();
  assert.deepEqual(retry, { delivered: 0, failed: 0, expired: 0 });
  assert.equal(
    (await query(sqlite, "SELECT attempt_count FROM mail_outbox", [], "get"))
      .attempt_count,
    1,
  );
  release();
  await delivery;
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state,attempt_count FROM mail_outbox",
        [],
        "get",
      )
    ).state,
    "delivered",
  );
  assert.equal(
    (await query(sqlite, "SELECT attempt_count FROM mail_outbox", [], "get"))
      .attempt_count,
    1,
  );
});

test("late SMTP acknowledgement after code expiry cannot restore a usable code", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: {
      async deliver() {
        fakeClock.advance(600_001);
      },
    },
  });
  await assert.rejects(
    mail.sendOtp({
      email: "person@example.com",
      otp: "12345678",
      type: "sign-in",
    }),
  );
  const row = await query(
    sqlite,
    "SELECT state,code FROM mail_outbox",
    [],
    "get",
  );
  assert.equal(row.state, "expired");
  assert.equal(row.code, null);
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace='outbox'",
        [],
        "get",
      )
    ).count,
    0,
  );
});

test("terminal outbox entries expire on bounded retention windows", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: { deliver: async () => {} },
  });
  await mail.sendProof({
    email: "person@example.com",
    token: `${"a".repeat(24)}.12345678`,
    purpose: "email-old",
  });
  fakeClock.advance(10 * 60_000 + 1);
  assert.equal(await mail.pruneExpired(), 0);
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace='outbox'",
        [],
        "get",
      )
    ).count,
    0,
  );
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM mail_outbox",
        [],
        "get",
      )
    ).count,
    1,
  );
  fakeClock.advance(24 * 60 * 60_000);
  await mail.pruneExpired();
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM mail_outbox",
        [],
        "get",
      )
    ).count,
    0,
  );
});

test("exhausted delivery stores no fixture message or code and returns a safe error", async (t) => {
  const { sqlite, outbox } = await fixture();
  t.after(async () => await sqlite.close());
  const fakeClock = clock();
  const mail = createMailFeature({
    outbox,
    currentTime: fakeClock.now,
    wait: fakeClock.wait,
    transport: {
      deliver: async () => {
        throw Error("do not leak this SMTP response");
      },
    },
  });
  await assert.rejects(
    mail.sendProof({
      email: "person@example.com",
      token: `${"a".repeat(24)}.12345678`,
      purpose: "email-old",
    }),
    (error) => {
      assert.equal(error.code, "MailDeliveryFailed");
      assert.doesNotMatch(error.message, /SMTP response/);
      return true;
    },
  );
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT state,code,proof_token FROM mail_outbox",
        [],
        "get",
      )
    ).state,
    "failed",
  );
  assert.equal(
    (await query(sqlite, "SELECT code,proof_token FROM mail_outbox", [], "get"))
      .code,
    null,
  );
  assert.equal(
    (
      await query(
        sqlite,
        "SELECT COUNT(*) AS count FROM key_value_state WHERE namespace='outbox'",
        [],
        "get",
      )
    ).count,
    0,
  );
});

// The Atmosphere hand-off end to end across the real flow, login page and
// route: client metadata -> stored flow -> rendered page and policy -> POST.
async function handoffFixture(t, metadata) {
  const db = await openTestDatabase(":memory:");
  t.after(() => db.close());
  const issuer = "https://entryway.example.test";
  const browser = { deviceId: "handoff-browser" };
  const flows = createBrowserFlow({
    db,
    config: { issuer, clientUrl: "https://client.example.test" },
    provider: {
      deviceManager: { load: async () => browser },
      requestManager: { get: async () => ({}) },
    },
    clientMetadataResolver: { resolve: async () => metadata },
    redirectAuthorizationError() {},
  });
  const forms = createLoginForms(flows);
  const handlers = new Map();
  mountEmailLogin({ app: fakeApp(handlers), db, issuer, flows, forms });
  const { csrf } = await flows.loadBrowser({}, {});
  const handleLoginUrl = await flows.resolveHandleLoginUrl("client");
  const flow = await flows.newFlow(browser, {
    requestUri: "request-uri",
    clientId: "client",
    parameters: {
      redirect_uri: "https://client.example.test/callback",
      state: "client-state",
    },
    ...(handleLoginUrl ? { handleLoginUrl } : {}),
  });
  return {
    async page() {
      const res = fakeResponse();
      await forms.loginPage(res, "Sign in", flow, { csrf });
      return res;
    },
    post(body) {
      const res = fakeResponse();
      return handlers
        .get("/auth/atmosphere-handoff")(
          {
            headers: { origin: issuer },
            body: { flow: flow.id, csrf, ...body },
          },
          res,
        )
        .then(() => res);
    },
  };
}

test("a client declaring epds_handle_login_url gets the option, its form-action origin and a 303 hand-off", async (t) => {
  const f = await handoffFixture(t, {
    epds_handle_login_url: "https://login.partner.example.org/atmosphere?x=1",
  });

  const page = await f.page();
  const policy = page.headers["Content-Security-Policy"];
  assert.match(page.body, /action="\/auth\/atmosphere-handoff"/);
  assert.match(page.body, /id="atmosphere-toggle"/);
  assert.match(
    policy,
    /form-action 'self' https:\/\/client\.example\.test https:\/\/login\.partner\.example\.org;/,
  );
  const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
  assert.ok(nonce);
  assert.ok(page.body.includes(`<script nonce="${nonce}">`));

  const res = await f.post({ handle: "alice.bsky.social" });
  assert.equal(res.statusCode, 303);
  const target = new URL(res.redirectUrl);
  assert.equal(
    target.origin + target.pathname,
    "https://login.partner.example.org/atmosphere",
  );
  assert.equal(target.searchParams.get("x"), "1");
  assert.equal(target.searchParams.get("handle"), "alice.bsky.social");
  assert.equal(target.searchParams.get("iss"), "https://entryway.example.test");
  assert.equal(target.searchParams.get("state"), "client-state");
  assert.equal(res.headers["Referrer-Policy"], "no-referrer");
});

test("a client without a usable epds_handle_login_url gets no option and a refused hand-off", async (t) => {
  for (const metadata of [
    {},
    { epds_handle_login_url: "javascript:alert(1)" },
  ]) {
    const f = await handoffFixture(t, metadata);

    const page = await f.page();
    assert.doesNotMatch(
      page.body,
      /Sign in with Atmosphere|atmosphere-handoff|atmosphere-login/,
    );
    // The page still runs the email typo guard script; only the hand-off
    // origin and its mode toggle are absent.
    assert.doesNotMatch(
      page.headers["Content-Security-Policy"],
      /login\.partner/,
    );

    const res = await f.post({ handle: "alice.bsky.social" });
    assert.equal(res.redirectUrl, undefined);
    assert.equal(res.statusCode, 400);
  }
});

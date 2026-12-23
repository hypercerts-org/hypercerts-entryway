import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { mountPreviewRoutes } from "../../../dist/src/features/preview/routes.js";
import { createClientMetadataResolver } from "../../../dist/src/oauth/client-metadata.js";
import { createClientEmailRenderer } from "../../../dist/src/mail/client-template.js";
import { renderCodeForm, renderEmailForm } from "#entryway-ssr/email-login";
import { renderSignup } from "#entryway-ssr/account-registration";
import { renderRecovery } from "#entryway-ssr/account-recovery";
import { renderAccountChooser } from "#entryway-ssr/ui";
import { renderConsentPage } from "../../../dist/src/features/oauth-authorization/consent.mjs";
import { consentClientText } from "../../../tests/support/consent-markup.mjs";

const TRUSTED_CLIENT = "https://partner.example.org/client-metadata.json";
const UNTRUSTED_CLIENT = "https://untrusted.example.org/client-metadata.json";

async function startPreviewServer(t) {
  let enabled = false;
  let fetchCount = 0;
  const trusted = new Set([TRUSTED_CLIENT]);

  const fetchImpl = async (url) => {
    fetchCount += 1;
    if (url === TRUSTED_CLIENT) {
      return new Response(
        JSON.stringify({
          client_name: "Partner App",
          brand_color: "#2244cc",
          logo_uri: "https://cdn.partner.example.org/logo.png",
          email_template_uri: "https://partner.example.org/email.html",
          email_subject_template: "{{code}} — {{app_name}}",
          branding: {
            css: `/* fetch-${fetchCount} */ :root { --page-bg: #101010; }`,
            favicon_url: "https://partner.example.org/fav.svg",
            favicon_url_dark: "https://partner.example.org/fav-dark.svg",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://partner.example.org/email.html") {
      return new Response(
        `<style>@media (prefers-color-scheme: dark){body{background:#000}}</style><h1>{{app_name}}</h1><p>{{code}}</p>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    return new Response(
      JSON.stringify({
        client_name: "Untrusted App",
        branding: { css: "body { background: red; }" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const clientMetadataResolver = createClientMetadataResolver(fetchImpl);
  const clientEmailRenderer = createClientEmailRenderer({
    fetchTemplateImpl: fetchImpl,
    isTrustedClient: async (id) => trusted.has(id),
    resolveClientMetadata: (id, opts) =>
      clientMetadataResolver.resolve(id, opts),
  });

  const app = express();
  mountPreviewRoutes({
    app,
    isPreviewEnabled: async () => enabled,
    isTrustedClient: async (id) => trusted.has(id),
    clientMetadataResolver,
    clientEmailRenderer,
    renderers: {
      emailForm: renderEmailForm,
      codeForm: renderCodeForm,
      signup: renderSignup,
      recovery: renderRecovery,
      chooser: renderAccountChooser,
      consent: renderConsentPage,
    },
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    setEnabled(value) {
      enabled = value;
    },
    getFetchCount: () => fetchCount,
  };
}

test("preview routes return 404 when disabled and render branded light/dark previews when enabled", async (t) => {
  const { origin, setEnabled, getFetchCount } = await startPreviewServer(t);

  // Disabled by default -> 404.
  assert.equal((await fetch(`${origin}/preview`)).status, 404);
  assert.equal((await fetch(`${origin}/preview/login`)).status, 404);
  assert.equal((await fetch(`${origin}/preview/cache-status`)).status, 404);

  // Enable via runtime toggle -> 200 immediately.
  setEnabled(true);

  const indexRes = await fetch(`${origin}/preview`);
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.match(indexHtml, /Branding &amp; Email Previews/);
  assert.match(indexHtml, /preview-scheme/);

  // Trusted client gets custom CSS, light/dark favicons, and cache bypass.
  const login1 = await fetch(
    `${origin}/preview/login?client_id=${encodeURIComponent(TRUSTED_CLIENT)}&scheme=dark`,
  );
  assert.equal(login1.status, 200);
  const loginHtml1 = await login1.text();
  assert.match(loginHtml1, /data-color-scheme="dark"/);
  assert.match(loginHtml1, /--page-bg: #101010/);
  assert.ok(loginHtml1.includes('href="https://partner.example.org/fav.svg"'));
  assert.ok(
    loginHtml1.includes('href="https://partner.example.org/fav-dark.svg"'),
  );
  const countAfterFirst = getFetchCount();

  // Second request bypasses cache (noCache: true).
  const login2 = await fetch(
    `${origin}/preview/login?client_id=${encodeURIComponent(TRUSTED_CLIENT)}&scheme=light`,
  );
  assert.equal(login2.status, 200);
  const loginHtml2 = await login2.text();
  assert.match(loginHtml2, /data-color-scheme="light"/);
  assert.ok(getFetchCount() > countAfterFirst);

  // Untrusted client never gets CSS injection.
  const untrustedRes = await fetch(
    `${origin}/preview/login?client_id=${encodeURIComponent(UNTRUSTED_CLIENT)}`,
  );
  assert.equal(untrustedRes.status, 200);
  assert.doesNotMatch(await untrustedRes.text(), /background: red/);

  // Other preview routes render cleanly.
  for (const path of [
    "/preview/login-otp?error=Bad+code",
    "/preview/signup",
    "/preview/choose-handle",
    "/preview/recovery",
    "/preview/recovery-otp",
  ]) {
    const res = await fetch(`${origin}${path}`);
    assert.equal(res.status, 200, path);
  }

  const consentText = async (clientId) =>
    consentClientText(
      await (
        await fetch(
          `${origin}/preview/consent?client_id=${encodeURIComponent(clientId)}`,
        )
      ).text(),
    );
  const trustedConsent = await consentText(TRUSTED_CLIENT);
  assert.match(trustedConsent, /^Partner App wants to /);
  assert.ok(trustedConsent.includes(`Application address: ${TRUSTED_CLIENT}`));
  const untrustedConsent = await consentText(UNTRUSTED_CLIENT);
  assert.match(untrustedConsent, /^An application wants to /);
  assert.ok(
    untrustedConsent.includes(`Application address: ${UNTRUSTED_CLIENT}`),
  );
  assert.doesNotMatch(untrustedConsent, /Untrusted App/);

  // Email preview renders trusted template and sets preview headers.
  const emailRes = await fetch(
    `${origin}/preview/emails/otp?client_id=${encodeURIComponent(TRUSTED_CLIENT)}&scheme=dark`,
  );
  assert.equal(emailRes.status, 200);
  assert.equal(
    decodeURIComponent(emailRes.headers.get("x-preview-subject") ?? ""),
    "12345678 — Partner App",
  );
  assert.equal(
    decodeURIComponent(emailRes.headers.get("x-preview-from-name") ?? ""),
    "Partner App",
  );
  const emailHtml = await emailRes.text();
  assert.match(emailHtml, /Partner App/);
  assert.match(emailHtml, /12345678/);

  // Cache status returns active entries.
  const cacheRes = await fetch(`${origin}/preview/cache-status`);
  assert.equal(cacheRes.status, 200);
  const cacheJson = await cacheRes.json();
  assert.equal(cacheJson.entries.length, 1);
  assert.equal(cacheJson.entries[0].clientId, TRUSTED_CLIENT);

  // Disabling returns to 404 immediately.
  setEnabled(false);
  assert.equal((await fetch(`${origin}/preview`)).status, 404);
});

test("sign-in previews use the sign-in shell with button feedback, and show a logo only for a trusted client", async (t) => {
  const { origin, setEnabled } = await startPreviewServer(t);
  setEnabled(true);
  const get = async (path) => {
    const res = await fetch(`${origin}${path}`);
    assert.equal(res.status, 200, path);
    return res.text();
  };
  const hasFeedback = (html) => /installSubmitFeedback/.test(html);

  // ePDS shows the terms line on the email step only.
  for (const [path, title, terms] of [
    ["/preview/login", "Sign in", true],
    ["/preview/login-otp", "Enter your code", false],
  ]) {
    const html = await get(path);
    assert.ok(html.includes(`<title>${title} · Certified</title>`), path);
    assert.equal(hasFeedback(html), true, `${path}: button feedback`);
    assert.equal(
      html.includes("By signing in, you agree to Certified's"),
      terms,
      path,
    );
    assert.equal(html.includes("partner.example.org/logo.png"), false, path);
  }

  const handle = await get("/preview/choose-handle");
  assert.ok(handle.includes("<title>Choose your handle · Certified</title>"));
  assert.match(handle, /data-screen="handle"/);

  const trusted = await get(
    `/preview/login?client_id=${encodeURIComponent(TRUSTED_CLIENT)}`,
  );
  assert.ok(
    trusted.includes(
      'src="https://cdn.partner.example.org/logo.png" alt="Partner App" class="client-logo"',
    ),
  );
  const csp = await fetch(
    `${origin}/preview/login?client_id=${encodeURIComponent(TRUSTED_CLIENT)}`,
  );
  assert.match(
    csp.headers.get("content-security-policy") ?? "",
    /img-src 'self' https:\/\/partner\.example\.org https:\/\/cdn\.partner\.example\.org;/,
  );

  // Consent and the picker preview the screens an authorization shows, with
  // the application named by its declared name only when it is trusted.
  const chooser = await get("/preview/chooser");
  assert.match(chooser, /data-screen="authorize"/);
  assert.match(chooser, /formaction="\/auth\/another-account"/);
  for (const [id, shown, hidden] of [
    [TRUSTED_CLIENT, "Partner App", null],
    [UNTRUSTED_CLIENT, "untrusted.example.org", "Untrusted App"],
  ]) {
    const consent = await get(
      `/preview/consent?client_id=${encodeURIComponent(id)}`,
    );
    assert.ok(consent.includes("<title>Authorize · Certified</title>"));
    assert.ok(consent.includes("@alice.preview.example"));
    assert.ok(consent.includes("Change your"));
    assert.ok(consent.includes(shown));
    if (hidden) assert.ok(!consent.includes(hidden));
  }

  // The index keeps only its own script.
  const index = await get("/preview");
  assert.equal(hasFeedback(index), false);
  assert.match(index, /Sign in — code/);
});

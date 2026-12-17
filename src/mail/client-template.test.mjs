import assert from "node:assert/strict";
import test from "node:test";
import { createOtpMessage } from "../../dist/src/mail/templates.js";
import {
  createClientEmailRenderer,
  renderClientEmailSubject,
  renderClientEmailTemplate,
  sanitizeHeaderValue,
} from "../../dist/src/mail/client-template.js";

const CLIENT_ID = "https://partner.example.org/client-metadata.json";
const TEMPLATE_URI = "https://partner.example.org/otp-email.html";

test("default OTP HTML template includes light/dark color-scheme and welcome copy", () => {
  const welcome = createOtpMessage(
    "alice@example.org",
    "12345678",
    "sign-in",
    undefined,
    {
      isNewUser: true,
    },
  );
  assert.match(welcome.subject, /Welcome/);
  assert.match(welcome.html, /<meta name="color-scheme" content="light dark">/);
  assert.match(welcome.html, /@media \(prefers-color-scheme: dark\)/);
  assert.match(welcome.html, /12345678/);

  const returning = createOtpMessage(
    "alice@example.org",
    "12345678",
    "sign-in",
    undefined,
    {
      isNewUser: false,
    },
  );
  assert.equal(returning.subject, "Your Entryway verification code");
});

test("template rendering substitutes placeholders, conditional blocks, and preserves dark CSS", () => {
  const raw = `<meta name="color-scheme" content="light dark"><style>@media (prefers-color-scheme: dark){body{background:#000}}</style><h1>{{app_name}}</h1><p>Code: {{code}}</p>{{#is_new_user}}<p>Welcome!</p>{{/is_new_user}}{{^is_new_user}}<p>Welcome back!</p>{{/is_new_user}}`;
  const newUserHtml = renderClientEmailTemplate(raw, {
    code: "87654321",
    appName: "Partner <App>",
    email: "alice@example.org",
    isNewUser: true,
  });
  assert.match(newUserHtml, /Partner &lt;App&gt;/);
  assert.match(newUserHtml, /87654321/);
  assert.match(newUserHtml, /Welcome!/);
  assert.doesNotMatch(newUserHtml, /Welcome back!/);
  assert.match(newUserHtml, /@media \(prefers-color-scheme: dark\)/);

  const returningHtml = renderClientEmailTemplate(raw, {
    code: "87654321",
    appName: "Partner",
    email: "alice@example.org",
    isNewUser: false,
  });
  assert.doesNotMatch(returningHtml, /Welcome!/);
  assert.match(returningHtml, /Welcome back!/);
});

test("header sanitization strips CR/LF from subject and From display name", () => {
  assert.equal(
    sanitizeHeaderValue("Partner\r\nBcc: evil@example"),
    "Partner Bcc: evil@example",
  );
  assert.equal(
    renderClientEmailSubject("{{code}} — {{app_name}}\r\nX-Injected: 1", {
      code: "12345678",
      appName: "Partner",
    }),
    "12345678 — Partner X-Injected: 1",
  );
});

test("trusted client renders branded template; untrusted and blocked domains fall back", async () => {
  let allowedDomains = [];
  const trusted = new Set([CLIENT_ID]);
  const templates = new Map([
    [
      TEMPLATE_URI,
      `<style>@media (prefers-color-scheme: dark){body{color:#fff}}</style><p>{{app_name}}: {{code}}</p>`,
    ],
    ["https://partner.example.org/no-code.html", `<p>No code here</p>`],
  ]);

  let currentMetadata = {
    client_name: "Partner App",
    email_template_uri: TEMPLATE_URI,
    email_subject_template: "{{code}} for {{app_name}}",
  };

  const renderer = createClientEmailRenderer({
    fetchTemplateImpl: async (url) => {
      const body = templates.get(url);
      return body
        ? new Response(body, { status: 200 })
        : new Response("not found", { status: 404 });
    },
    isTrustedClient: async (id) => trusted.has(id),
    resolveClientMetadata: async () => currentMetadata,
    getAllowedDomains: async () => allowedDomains,
  });

  // Trusted client gets branded HTML, custom subject, and From display name.
  const branded = await renderer.renderPreviewEmail({
    clientId: CLIENT_ID,
    email: "alice@example.org",
    code: "12345678",
    isNewUser: true,
  });
  assert.equal(branded.subject, "12345678 for Partner App");
  assert.equal(branded.fromName, "Partner App");
  assert.match(branded.html, /Partner App: 12345678/);
  assert.match(branded.html, /@media \(prefers-color-scheme: dark\)/);

  // Untrusted client gets default Entryway template and no fromName.
  const untrusted = await renderer.renderPreviewEmail({
    clientId: "https://untrusted.example.org/client-metadata.json",
    email: "alice@example.org",
    code: "12345678",
    isNewUser: false,
  });
  assert.equal(untrusted.subject, "Your Entryway verification code");
  assert.equal(untrusted.fromName, undefined);

  // Domain allowlist blocks unlisted template hostnames.
  allowedDomains = ["other.example.org"];
  const blocked = await renderer.renderPreviewEmail({
    clientId: CLIENT_ID,
    email: "alice@example.org",
    code: "12345678",
    isNewUser: false,
  });
  assert.doesNotMatch(blocked.html, /Partner App: 12345678/);

  // Template missing {{code}} falls back to default HTML.
  allowedDomains = [];
  currentMetadata = {
    client_name: "Partner App",
    email_template_uri: "https://partner.example.org/no-code.html",
  };
  const missingCode = await renderer.renderPreviewEmail({
    clientId: CLIENT_ID,
    email: "alice@example.org",
    code: "12345678",
    isNewUser: false,
  });
  assert.doesNotMatch(missingCode.html, /No code here/);
  assert.match(missingCode.html, /12345678/);
});

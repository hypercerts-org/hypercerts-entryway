import assert from "node:assert/strict";
import test from "node:test";
import {
  createOtpMessage,
  sanitizeHeaderValue,
} from "../../dist/src/mail/templates.js";
import {
  createClientEmailRenderer,
  renderClientEmailSubject,
  renderClientEmailTemplate,
} from "../../dist/src/mail/client-template.js";

const CLIENT_ID = "https://partner.example.org/client-metadata.json";
const TEMPLATE_URI = "https://partner.example.org/otp-email.html";

test("default OTP HTML template is ePDS's light layout with inline styles and welcome copy", () => {
  const welcome = createOtpMessage(
    "alice@example.org",
    "12345678",
    "sign-in",
    undefined,
    {
      isNewUser: true,
    },
  );
  assert.equal(welcome.subject, "Your Certified sign-in code");
  assert.match(welcome.html, /<meta name="color-scheme" content="light">/);
  assert.doesNotMatch(welcome.html, /<style|prefers-color-scheme/);
  assert.match(welcome.html, /max-width:600px/);
  assert.match(welcome.html, /Welcome to Certified!/);
  assert.equal(welcome.text.split("\n")[2], "12345678");

  const returning = createOtpMessage(
    "alice@example.org",
    "12345678",
    "sign-in",
    undefined,
    {
      isNewUser: false,
    },
  );
  assert.equal(returning.subject, "Your Certified sign-in code");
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

  // Untrusted client gets the default template, is not named and sets no fromName.
  const untrusted = await renderer.renderPreviewEmail({
    clientId: "https://untrusted.example.org/client-metadata.json",
    email: "alice@example.org",
    code: "12345678",
    isNewUser: false,
  });
  assert.equal(untrusted.subject, "Your Certified sign-in code");
  assert.equal(untrusted.fromName, undefined);
  assert.doesNotMatch(untrusted.text, /Partner/);
  assert.equal(untrusted.text.split("\n")[2], "12345678");

  // Domain allowlist blocks unlisted template hostnames: the client's name and
  // subject template still apply, but only to the body and subject, not the sender.
  allowedDomains = ["other.example.org"];
  const blocked = await renderer.renderPreviewEmail({
    clientId: CLIENT_ID,
    email: "alice@example.org",
    code: "12345678",
    isNewUser: false,
  });
  assert.doesNotMatch(blocked.html, /Partner App: 12345678/);
  assert.equal(blocked.subject, "12345678 for Partner App");
  assert.equal(blocked.fromName, undefined);
  assert.match(
    blocked.text,
    /Use this code to sign in with Certified and continue to Partner App\./,
  );
  assert.equal(blocked.text.split("\n")[2], "12345678");

  // A trusted client with a template but no declared name: the mail names
  // the service, and nothing becomes the sender.
  currentMetadata = { email_template_uri: TEMPLATE_URI };
  allowedDomains = ["partner.example.org"];
  const unnamed = await renderer.renderPreviewEmail({
    clientId: CLIENT_ID,
    email: "alice@example.org",
    code: "12345678",
    isNewUser: true,
  });
  assert.equal(unnamed.subject, "Welcome to Certified — your sign-in code");
  assert.equal(unnamed.fromName, undefined);
  assert.match(unnamed.html, /Certified: 12345678/);
  assert.match(unnamed.text, /^Your Certified verification code is 12345678\./);

  allowedDomains = [];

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

test("a trusted client without its own HTML template is named in the body only", async () => {
  let currentMetadata = { client_name: "Partner App" };
  let resolved = 0;
  const renderer = createClientEmailRenderer({
    fetchTemplateImpl: async () => new Response("", { status: 404 }),
    isTrustedClient: async (id) => id === CLIENT_ID,
    resolveClientMetadata: async () => {
      resolved++;
      return currentMetadata;
    },
  });
  const render = async (clientId, isNewUser = false) =>
    renderer.renderPreviewEmail({
      clientId,
      email: "alice@example.org",
      code: "12345678",
      isNewUser,
    });

  const named = await render(CLIENT_ID, true);
  assert.equal(named.subject, "Your Certified sign-in code");
  assert.equal(named.fromName, undefined);
  assert.match(
    named.text,
    /create your Certified account and continue to Partner App\./,
  );
  assert.equal(named.text.split("\n")[2], "12345678");

  // An app name is escaped in the body and cannot break into a header.
  currentMetadata = { client_name: "Partner <b>App</b>\r\nBcc: evil@example" };
  const hostile = await render(CLIENT_ID);
  assert.match(
    hostile.text,
    /continue to Partner <b>App<\/b> Bcc: evil@example\./,
  );
  assert.match(
    hostile.html,
    /continue to Partner &lt;b&gt;App&lt;\/b&gt; Bcc: evil@example\./,
  );
  assert.doesNotMatch(hostile.html, /<b>App/);
  assert.equal(hostile.subject, "Your Certified sign-in code");

  currentMetadata = {
    client_name: "Partner App",
    email_subject_template: "Your {{app_name}} code: {{code}}\r\nX-Injected: 1",
  };
  const ownSubject = await render(CLIENT_ID);
  assert.equal(
    ownSubject.subject,
    "Your Partner App code: 12345678 X-Injected: 1",
  );
  assert.equal(ownSubject.fromName, undefined);
  assert.equal(ownSubject.text.split("\n")[2], "12345678");

  // An untrusted client's declared name is never resolved or used.
  currentMetadata = { client_name: "Evil App" };
  const untrusted = await render("https://evil.example.org/meta.json");
  assert.equal(untrusted.subject, "Your Certified sign-in code");
  assert.doesNotMatch(untrusted.text, /Evil/);
  const before = resolved;
  const anonymous = await render();
  assert.equal(anonymous.subject, "Your Certified sign-in code");
  assert.equal(resolved, before);
});

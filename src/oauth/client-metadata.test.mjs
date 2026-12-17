import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_CSS_BYTES,
  createClientMetadataResolver,
  cssSha256Hash,
  escapeCss,
  extractTrustedBranding,
  getClientCss,
  getClientFavicons,
  getClientThemeColors,
  isSafeHandleLoginUrl,
  isValidHexColor,
  sanitizeClientMetadata,
} from "../../dist/src/oauth/client-metadata.js";

const CLIENT_ID = "https://partner.example.org/client-metadata.json";

test("sanitizeClientMetadata keeps typed ePDS fields and drops wrong types", () => {
  const sanitized = sanitizeClientMetadata({
    client_name: "Partner App",
    brand_color: "#336699",
    email_template_uri: "https://partner.example.org/email.html",
    email_subject_template: "{{code}} for {{app_name}}",
    epds_skip_consent_on_signup: true,
    epds_handle_mode: "picker",
    epds_social_providers: ["google", 123],
    redirect_uris: ["https://partner.example.org/cb", null],
    branding: {
      css: "body { background: #111; }",
      favicon_url: "https://partner.example.org/favicon.svg",
      favicon_url_dark: "https://partner.example.org/favicon-dark.svg",
      theme_color: "#ffffff",
      theme_color_dark: "#111111",
      ignored: 42,
    },
    extra: "ignored",
  });
  assert.equal(sanitized.client_name, "Partner App");
  assert.equal(sanitized.brand_color, "#336699");
  assert.equal(sanitized.epds_skip_consent_on_signup, true);
  assert.deepEqual(sanitized.epds_social_providers, ["google"]);
  assert.deepEqual(sanitized.redirect_uris, ["https://partner.example.org/cb"]);
  assert.equal(sanitized.branding?.css, "body { background: #111; }");
  assert.equal(
    sanitized.branding?.favicon_url,
    "https://partner.example.org/favicon.svg",
  );
  assert.equal(
    sanitized.branding?.favicon_url_dark,
    "https://partner.example.org/favicon-dark.svg",
  );
  assert.equal(sanitized.branding?.theme_color, "#ffffff");
  assert.equal(sanitized.branding?.theme_color_dark, "#111111");
});

test("isSafeHandleLoginUrl accepts https and loopback http only, without credentials", () => {
  assert.equal(
    isSafeHandleLoginUrl("https://partner.example.org/handoff?mode=a"),
    "https://partner.example.org/handoff?mode=a",
  );
  assert.equal(
    isSafeHandleLoginUrl("http://localhost:3000/handoff"),
    "http://localhost:3000/handoff",
  );
  assert.equal(
    isSafeHandleLoginUrl("http://127.0.0.1:3000/handoff"),
    "http://127.0.0.1:3000/handoff",
  );
  for (const value of [
    "http://partner.example.org/handoff",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "https://user:secret@partner.example.org/handoff",
    "https://:secret@partner.example.org/handoff",
    "https://[::1]/handoff",
    "https://my_host.example.org/handoff",
    "/relative/path",
    "not a url",
    `https://partner.example.org/${"a".repeat(2100)}`,
    "",
    undefined,
    null,
    42,
    { href: "https://partner.example.org/" },
  ])
    assert.equal(isSafeHandleLoginUrl(value), null, String(value));
});

test("CSS escaping, size cap, and trusted-client gate", () => {
  assert.equal(
    escapeCss("body{}</STYLE><script>alert(1)</script>"),
    "body{}\\u003c/style><script>alert(1)</script>",
  );
  const metadata = { branding: { css: "body { color: red; }" } };
  assert.equal(getClientCss(metadata, false), null);
  assert.equal(getClientCss(metadata, true), "body { color: red; }");
  assert.match(
    cssSha256Hash("body { color: red; }"),
    /^sha256-[A-Za-z0-9+/]+=*$/,
  );

  const oversized = { branding: { css: "a".repeat(MAX_CSS_BYTES + 1) } };
  assert.equal(getClientCss(oversized, true), null);
});

test("favicon validation enforces https, same-origin, length, and light/dark pairing", () => {
  const valid = {
    branding: {
      favicon_url: "https://partner.example.org/icon.svg",
      favicon_url_dark: "https://partner.example.org/icon-dark.svg",
    },
  };
  assert.equal(getClientFavicons(CLIENT_ID, valid, false), null);
  assert.deepEqual(getClientFavicons(CLIENT_ID, valid, true), {
    light: "https://partner.example.org/icon.svg",
    dark: "https://partner.example.org/icon-dark.svg",
    origin: "https://partner.example.org",
  });

  // Cross-origin, http, data URI, userinfo, and dark-only are rejected.
  for (const bad of [
    "http://partner.example.org/icon.svg",
    "https://cdn.other.example/icon.svg",
    "data:image/svg+xml,<svg/>",
    "https://user:pass@partner.example.org/icon.svg",
    `https://partner.example.org/${"a".repeat(2050)}`,
  ]) {
    assert.equal(
      getClientFavicons(CLIENT_ID, { branding: { favicon_url: bad } }, true),
      null,
      bad,
    );
  }
  assert.equal(
    getClientFavicons(
      CLIENT_ID,
      {
        branding: {
          favicon_url_dark: "https://partner.example.org/icon-dark.svg",
        },
      },
      true,
    ),
    null,
  );
});

test("hex color validation and extractTrustedBranding", () => {
  assert.equal(isValidHexColor("#abc"), "#abc");
  assert.equal(isValidHexColor("#123456"), "#123456");
  assert.equal(isValidHexColor("red"), null);
  assert.equal(isValidHexColor("#123456; background:url(x)"), null);

  const metadata = {
    brand_color: "#2255aa",
    branding: {
      css: ":root { --page-bg: #111; }",
      favicon_url: "https://partner.example.org/fav.svg",
      theme_color: "#ffffff",
      theme_color_dark: "#0a0a0a",
    },
  };
  assert.deepEqual(extractTrustedBranding(CLIENT_ID, metadata, false), {});
  assert.deepEqual(extractTrustedBranding(CLIENT_ID, metadata, true), {
    customCss: ":root { --page-bg: #111; }",
    favicons: {
      light: "https://partner.example.org/fav.svg",
      origin: "https://partner.example.org",
    },
    brandColor: "#2255aa",
    themeColors: { light: "#ffffff", dark: "#0a0a0a" },
  });
  assert.deepEqual(getClientThemeColors(metadata, true), {
    light: "#ffffff",
    dark: "#0a0a0a",
  });
});

test("metadata resolver caches successes and skips negative cache overwrite on noCache", async () => {
  let calls = 0;
  let shouldFail = false;
  let currentTime = 1_000_000;
  const resolver = createClientMetadataResolver(
    async () => {
      calls += 1;
      if (shouldFail) return new Response("err", { status: 502 });
      return new Response(
        JSON.stringify({
          client_name: `App v${calls}`,
          branding: { css: `/* v${calls} */` },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    { now: () => currentTime },
  );

  const first = await resolver.resolve(CLIENT_ID);
  assert.equal(first.client_name, "App v1");
  assert.equal(calls, 1);

  // Cached hit does not refetch.
  const second = await resolver.resolve(CLIENT_ID);
  assert.equal(second.client_name, "App v1");
  assert.equal(calls, 1);
  assert.equal(resolver.getCacheStatus().length, 1);

  // noCache failure does NOT overwrite the valid cached entry.
  shouldFail = true;
  const failedPreview = await resolver.resolve(CLIENT_ID, { noCache: true });
  assert.equal(failedPreview.client_name, "partner.example.org");
  const stillCached = await resolver.resolve(CLIENT_ID);
  assert.equal(stillCached.client_name, "App v1");

  // After TTL expires, refetches cleanly.
  shouldFail = false;
  currentTime += 11 * 60_000;
  const refreshed = await resolver.resolve(CLIENT_ID);
  assert.equal(refreshed.client_name, "App v3");
});

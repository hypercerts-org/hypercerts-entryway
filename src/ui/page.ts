import { readFileSync } from "node:fs";
import { DEFAULT_BRAND } from "./branding.js";
import type { BrandTokens, PageLogo, PagePolicy } from "./branding-types.js";
import { strictHttpSource } from "./csp-source.js";

export interface PageInput {
  title: string;
  body: string;
  brand?: BrandTokens;
  policy?: PagePolicy;
}

const DARK_DEFAULTS = {
  page: "#121212",
  surface: "#1c1c1e",
  text: "#f2f2f4",
  muted: "#a8a8b2",
  border: "#323238",
  accent: "#7aa2ff",
  accentText: "#0d1324",
  focus: "#93b4ff",
  inputBg: "#151518",
  panelBg: "#232328",
  alertBg: "#331a1a",
  alertBorder: "#e06c6c",
  alertText: "#ffd6d6",
} as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] ?? character;
  });
}

let packagedAssets:
  { style: string; brandmark: string; wordmark: string } | undefined;
let authStyle: string | undefined;
function getPackagedAssets() {
  return (packagedAssets ??= {
    style:
      readFileSync(new URL(import.meta.resolve("#entryway-css")), "utf8") +
      readFileSync(
        new URL(import.meta.resolve("#entryway-layout-css")),
        "utf8",
      ),
    brandmark: readFileSync(
      new URL(import.meta.resolve("#entryway-brandmark")),
      "utf8",
    ),
    wordmark: readFileSync(
      new URL(import.meta.resolve("#entryway-wordmark")),
      "utf8",
    ),
  });
}

/** The sign-in shell's stylesheet; read once, only when a sign-in page asks. */
function getAuthStyle() {
  if (authStyle === undefined) {
    authStyle = readFileSync(
      new URL(import.meta.resolve("#entryway-auth-css")),
      "utf8",
    );
  }
  return authStyle;
}

const HYPERCERTS_THEME_COLORS = { light: "#f9f6ef", dark: "#141210" };

function renderFaviconLinks(policy: PagePolicy, hypercerts: boolean): string {
  const light = policy.favicons?.light;
  const dark = policy.favicons?.dark;
  // A client that declares one icon keeps it in every scheme. Pairing it with
  // the dark Certified icon would replace the client's brand in a dark tab.
  if (light) {
    const darkLink = dark
      ? `<link rel="icon" href="${escapeHtml(dark)}" media="(prefers-color-scheme: dark)">`
      : "";
    return `<link rel="icon" href="${escapeHtml(light)}"${dark ? ' media="(prefers-color-scheme: light)"' : ""}>${darkLink}`;
  }
  if (!policy.layout) return "";
  // The tab strip follows the OS theme whatever scheme the page pins, so
  // both of the service's icons are always offered.
  const local = hypercerts ? "/hypercerts/favicon" : "/favicon";
  return `<link rel="icon" type="image/svg+xml" href="${local}.svg" media="(prefers-color-scheme: light)"><link rel="icon" type="image/svg+xml" href="${local}-dark.svg" media="(prefers-color-scheme: dark)">`;
}

function renderThemeColorMeta(
  brand: BrandTokens,
  policy: PagePolicy,
  hypercerts: boolean,
  colorScheme: "light" | "dark" | undefined,
): string {
  const defaults = hypercerts
    ? HYPERCERTS_THEME_COLORS
    : { light: brand.page, dark: DARK_DEFAULTS.page };
  const light = escapeHtml(policy.themeColors?.light ?? defaults.light);
  const dark = escapeHtml(policy.themeColors?.dark ?? defaults.dark);
  if (colorScheme === "light")
    return `<meta name="theme-color" content="${light}">`;
  if (colorScheme === "dark")
    return `<meta name="theme-color" content="${dark}">`;
  return `<meta name="theme-color" content="${light}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${dark}" media="(prefers-color-scheme: dark)">`;
}

/**
 * A trusted client's logo, once the renderer has checked it itself: https,
 * no credentials, and an origin that is a strict CSP source. Anything else
 * leaves the Certified brandmark in place.
 */
function trustedLogo(
  logo: PageLogo | undefined,
): { url: string; origin: string; alt: string } | undefined {
  if (!logo || typeof logo.url !== "string" || logo.url.length > 2048) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(logo.url);
  } catch {
    return undefined;
  }
  const origin = strictHttpSource(parsed);
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    !origin
  ) {
    return undefined;
  }
  return { url: parsed.href, origin, alt: String(logo.alt ?? "") };
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    /[\p{Cc} ]/u.test(value)
  )
    return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password)
    return undefined;
  return parsed.href;
}

function renderTerms(
  terms: PagePolicy["terms"],
  screen: "sign-in" | "handle" | "authorize",
): string {
  // Both URLs must be safe https URLs without credentials; a partial or
  // invalid pair shows nothing.
  const termsUrl = safeHttpsUrl(terms?.termsOfServiceUrl);
  const privacyUrl = safeHttpsUrl(terms?.privacyPolicyUrl);
  if (!termsUrl || !privacyUrl) return "";
  const attributes =
    ' class="terms-link" target="_blank" rel="noopener noreferrer"';
  const service = `<a href="${escapeHtml(termsUrl)}"${attributes}>Terms of Use</a>`;
  const privacy = `<a href="${escapeHtml(privacyUrl)}"${attributes}>Privacy Policy</a>`;
  // The sign-in sentence sits under the card; a consent card lists the two
  // as short links of its own.
  return screen === "authorize"
    ? `<div class="terms card-links"><a href="${escapeHtml(termsUrl)}"${attributes}>Terms</a><a href="${escapeHtml(privacyUrl)}"${attributes}>Privacy</a></div>`
    : `<div class="terms">By signing in, you agree to Certified's ${service} and ${privacy}.</div>`;
}

function colorSchemeDeclaration(
  colorScheme: "light" | "dark" | undefined,
): string {
  if (colorScheme === "light") return "color-scheme:light";
  if (colorScheme === "dark") return "color-scheme:dark";
  return "color-scheme:light dark";
}

function darkSchemeCss(
  colorScheme: "light" | "dark" | undefined,
  darkVars: string,
): string {
  if (colorScheme === "light") return "";
  if (colorScheme === "dark") return `:root{${darkVars}}`;
  return `@media(prefers-color-scheme:dark){:root{${darkVars}}}:root[data-color-scheme="dark"]{${darkVars}}`;
}

function renderLogoMarkup(
  authShell: boolean,
  screen: "sign-in" | "handle" | "authorize",
  logo: { url: string; origin: string; alt: string } | undefined,
  brandmark: string | undefined,
): string {
  if (!authShell || screen === "handle") return "";
  if (logo)
    return `<img src="${escapeHtml(logo.url)}" alt="${escapeHtml(logo.alt)}" class="client-logo">`;
  return `<div class="client-logo" aria-hidden="true">${brandmark}</div>`;
}

function renderIdentityMarkup(
  hypercerts: boolean,
  authShell: boolean,
  service: string,
): string {
  if (hypercerts)
    return '<span class="hc-lockup" role="img" aria-label="Hypercerts"></span>';
  if (authShell) return "";
  return `<small>${service}</small>`;
}

function renderFooterMarkup(
  authShell: boolean,
  screen: "sign-in" | "handle" | "authorize",
  layout: PagePolicy["layout"],
  wordmark: string,
): string {
  if (authShell) {
    if (screen === "authorize") return "";
    return `<footer class="powered-by"><a href="https://certified.app/" target="_blank" rel="noopener noreferrer">Powered by ${wordmark}</a></footer>`;
  }
  if (layout === "oauth" || layout === "standalone")
    return `<footer class="auth-attribution">Powered by ${wordmark}</footer>`;
  return "";
}

function renderScreenAttributes(
  authShell: boolean,
  screen: "sign-in" | "handle" | "authorize",
): string {
  if (!authShell) return "";
  const slot = screen === "authorize" ? ' data-slot="card"' : "";
  return ` class="container" data-screen="${screen}"${slot}`;
}

export function renderExperiencePage({
  title,
  body,
  brand = DEFAULT_BRAND,
  policy = {},
}: PageInput): { html: string; contentSecurityPolicy: string } {
  const hypercerts =
    policy.theme === "hypercerts" ||
    policy.layout === "settings" ||
    policy.layout === "account";
  // The sign-in shell: an `oauth` or `standalone` page that did not ask for the
  // Hypercerts theme. It follows the OS scheme only when the page says so;
  // otherwise it is light.
  const authShell =
    (policy.layout === "oauth" || policy.layout === "standalone") &&
    policy.theme !== "hypercerts";
  const colorScheme =
    policy.colorScheme ?? (authShell ? ("light" as const) : undefined);
  const accent = policy.brandColor ?? brand.accent;
  const focus = policy.brandColor ?? brand.focus;
  // The sign-in shell uses ePDS's muted text, which reads better on its
  // page grey than the palette's. A trusted client's stylesheet still
  // overrides the variable.
  const authMuted = authShell ? "#666" : brand.muted;
  const colorSchemeRule = colorSchemeDeclaration(colorScheme);
  const darkVars = `--page:${DARK_DEFAULTS.page};--page-bg:${DARK_DEFAULTS.page};--surface:${DARK_DEFAULTS.surface};--card-bg:${DARK_DEFAULTS.surface};--text:${DARK_DEFAULTS.text};--muted:${DARK_DEFAULTS.muted};--muted-foreground:${DARK_DEFAULTS.muted};--border:${DARK_DEFAULTS.border};--card-border:${DARK_DEFAULTS.border};--input-border:${DARK_DEFAULTS.border};--accent:${policy.brandColor ?? DARK_DEFAULTS.accent};--accent-text:${DARK_DEFAULTS.accentText};--focus:${policy.brandColor ?? DARK_DEFAULTS.focus};--focus-border:${policy.brandColor ?? DARK_DEFAULTS.focus};--input-bg:${DARK_DEFAULTS.inputBg};--panel-bg:${DARK_DEFAULTS.panelBg};--alert-bg:${DARK_DEFAULTS.alertBg};--alert-border:${DARK_DEFAULTS.alertBorder};--alert-text:${DARK_DEFAULTS.alertText}`;
  const darkSchemeBlock = darkSchemeCss(colorScheme, darkVars);
  const style = `@layer entryway-legacy{:root{${colorSchemeRule};--page:${brand.page};--page-bg:${brand.page};--surface:${brand.surface};--card-bg:${brand.surface};--text:${brand.text};--muted:${brand.muted};--muted-foreground:${authMuted};--border:${brand.border};--card-border:${brand.border};--input-border:${brand.border};--accent:${accent};--accent-text:${brand.accentText};--focus:${focus};--focus-border:${focus};--input-bg:#ffffff;--panel-bg:color-mix(in srgb,var(--page) 68%,white);--alert-bg:#fff1f0;--alert-border:#a52828;--alert-text:#681b1b}${darkSchemeBlock}*{box-sizing:border-box}body{font:17px/1.5 system-ui,sans-serif;background:var(--page-bg,var(--page));color:var(--text);margin:0}main{width:min(960px,calc(100% - 32px));margin:clamp(20px,6vh,64px) auto;padding:clamp(20px,4vw,40px);background:var(--card-bg,var(--surface));border:1px solid var(--card-border,var(--border));border-radius:16px;box-shadow:0 12px 36px #10251a12}h1{font-size:clamp(1.65rem,4vw,2.1rem);line-height:1.2;margin:.65rem 0 1.3rem}h2{font-size:1.35rem}label{display:block;margin:18px 0 7px;font-weight:600}input,select,button{font:inherit;box-sizing:border-box;padding:12px 14px;border-radius:8px;border:1px solid var(--input-border,var(--border))}input,select{width:100%;min-height:48px;background:var(--input-bg);color:var(--text)}button{margin-top:14px;background:var(--accent);color:var(--accent-text);cursor:pointer;min-height:48px;font-weight:650}button.secondary{background:var(--card-bg,var(--surface));color:var(--accent)}a.button{display:inline-flex;align-items:center;min-height:48px;padding:12px 14px;border-radius:8px;background:var(--accent);color:var(--accent-text);font-weight:650;text-decoration:none}a.button:hover{filter:brightness(.94)}button:hover{filter:brightness(.94)}:focus-visible{outline:3px solid var(--focus-border,var(--focus));outline-offset:3px}small,.muted{color:var(--muted-foreground,var(--muted))}code{overflow-wrap:anywhere}form{margin-bottom:14px}a{color:var(--accent);text-decoration-thickness:.08em;text-underline-offset:.15em}a:hover{text-decoration-thickness:.13em}section{padding:20px 0;border-top:1px solid var(--border)}section:first-child{border-top:0}.account,.settings-list,.account-context{padding:16px;background:var(--panel-bg);border-radius:10px}.account-context{display:grid;grid-template-columns:1fr 1fr;gap:6px 20px;margin:20px 0}.account-context strong{font-size:1.08rem}.account-context span{overflow-wrap:anywhere}.identity{display:grid;grid-template-columns:minmax(120px,180px) 1fr;gap:10px}.identity dt{color:var(--muted-foreground,var(--muted))}.identity dd{margin:0;overflow-wrap:anywhere}.section-nav{display:flex;flex-wrap:wrap;gap:12px 20px;margin:22px 0}.settings-list{list-style:none;padding:0}.settings-list li{padding:14px;border-bottom:1px solid var(--border);overflow-wrap:anywhere}.settings-list li:last-child{border-bottom:0}.settings-list span{display:block;font-size:14px;margin-top:6px}.check input{width:auto;margin-right:10px}[role=alert]{padding:12px;border-left:4px solid var(--alert-border);background:var(--alert-bg);color:var(--alert-text);border-radius:4px}button:disabled{opacity:.65;cursor:wait}@media(max-width:600px){body{font-size:16px}main{width:100%;margin:0;padding:20px 16px;border-radius:0;min-height:100dvh;border-left:0;border-right:0}.account-context{grid-template-columns:1fr}.identity{grid-template-columns:1fr}.identity dd{margin-bottom:10px}.settings-list li{padding:12px 8px}}}`;
  const assets = policy.layout ? getPackagedAssets() : undefined;
  const componentStyle = assets?.style ?? "";
  // A trusted client's logo replaces the brandmark only after it passed the
  // renderer's own check; its origin joins the image policy.
  const logo = authShell ? trustedLogo(policy.logo) : undefined;
  const screen: "sign-in" | "handle" | "authorize" =
    authShell && (policy.screen === "handle" || policy.screen === "authorize")
      ? policy.screen
      : "sign-in";
  // The sign-in stylesheet follows the component styles. A trusted client's
  // stylesheet is still last, so it overrides both.
  const authStyle = authShell ? getAuthStyle() : "";
  const customStyleTag = policy.customCss
    ? `<style>${policy.customCss}</style>`
    : "";
  const logoMarkup = renderLogoMarkup(
    authShell,
    screen,
    logo,
    assets?.brandmark,
  );
  const service =
    brand.id === "entryway"
      ? `${brand.name} account service`
      : `${escapeHtml(brand.name)} · Entryway`;
  const identity = renderIdentityMarkup(hypercerts, authShell, service);
  // The account layout's shell carries its own lockup and heading.
  const heading =
    policy.layout === "account"
      ? ""
      : `${identity}<h1>${escapeHtml(title)}</h1>`;
  const terms = renderTerms(policy.terms, screen);
  // Under the sign-in and handle cards; inside a consent card, as short links.
  const cardTerms = authShell && screen === "authorize" ? terms : "";
  const pageTerms = authShell && screen !== "authorize" ? terms : "";
  const wordmark = `<span role="img" aria-label="Certified">${assets?.wordmark}</span>`;
  // Sign-in pages name the service with a link; a Hypercerts-themed
  // standalone page keeps its plain footer under the card.
  const footer = renderFooterMarkup(authShell, screen, policy.layout, wordmark);
  const formOrigin = policy.formOrigin
    ? ` ${escapeHtml(policy.formOrigin)}`
    : "";
  const script = policy.scriptNonce
    ? `script-src 'nonce-${escapeHtml(policy.scriptNonce)}'; `
    : "";
  const connect = policy.connectSelf ? "connect-src 'self'; " : "";
  const imageOrigins = [
    ...(policy.favicons?.origin ? [escapeHtml(policy.favicons.origin)] : []),
    ...(logo ? [logo.origin] : []),
  ];
  const imgSrcSuffix = imageOrigins.map((origin) => ` ${origin}`).join("");
  const imgSrc =
    imageOrigins.length || policy.layout
      ? `img-src 'self'${imgSrcSuffix}; `
      : "";
  const fontSrc = hypercerts ? "font-src 'self'; " : "";
  // The page's own styles are inline, and so is a trusted client's, so
  // `style-src` needs 'unsafe-inline' and nothing else: a hash or nonce next
  // to it makes browsers ignore 'unsafe-inline'.
  const contentSecurityPolicy = `default-src 'none'; style-src 'unsafe-inline'; ${imgSrc}${fontSrc}form-action 'self'${formOrigin}; ${script}${connect}frame-ancestors 'none'; base-uri 'none'`;
  const schemeAttr = colorScheme ? ` data-color-scheme="${colorScheme}"` : "";
  const favicons = renderFaviconLinks(policy, hypercerts);
  const themeColorMeta = renderThemeColorMeta(
    brand,
    policy,
    hypercerts,
    colorScheme,
  );
  const screenAttrs = renderScreenAttributes(authShell, screen);
  const frame = authShell ? [`<div class="page-wrap">`, `</div>`] : ["", ""];
  return {
    html: `<!doctype html><html lang="en" data-hc-theme="${hypercerts ? "hypercerts" : "certified"}" data-brand="${escapeHtml(brand.id)}"${schemeAttr}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${themeColorMeta}${favicons}<title>${escapeHtml(title)} · ${escapeHtml(brand.name)}</title><style>${style}${componentStyle}${authStyle}</style>${customStyleTag}</head><body>${frame[0]}<main${screenAttrs} data-layout="${policy.layout ?? "legacy"}">${logoMarkup}${heading}${body}${cardTerms}</main>${pageTerms}${footer}${frame[1]}</body></html>`,
    contentSecurityPolicy,
  };
}

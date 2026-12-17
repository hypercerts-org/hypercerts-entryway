import { createHash } from "node:crypto";

export interface ClientBranding {
  css?: string;
  favicon_url?: string;
  favicon_url_dark?: string;
  theme_color?: string;
  theme_color_dark?: string;
}

export interface ClientMetadata {
  client_name?: string;
  client_uri?: string;
  logo_uri?: string;
  tos_uri?: string;
  policy_uri?: string;
  email_template_uri?: string;
  email_subject_template?: string;
  brand_color?: string;
  branding?: ClientBranding;
  redirect_uris?: string[];
  epds_handle_mode?: string;
  epds_skip_consent_on_signup?: boolean;
  epds_handle_login_url?: string;
  epds_social_providers?: string[];
}

export interface ClientFavicons {
  light: string;
  dark?: string;
  origin: string;
}

export interface ClientThemeColors {
  light?: string;
  dark?: string;
}

export interface ResolvedClientBranding {
  customCss?: string;
  favicons?: ClientFavicons;
  brandColor?: string;
  themeColors?: ClientThemeColors;
}

export interface ResolveClientMetadataOptions {
  noCache?: boolean;
}

export interface ClientMetadataCacheEntryStatus {
  clientId: string;
  expiresAt: number;
}

export interface ClientMetadataResolver {
  resolve(
    clientId: string,
    options?: ResolveClientMetadataOptions,
  ): Promise<ClientMetadata>;
  getCacheStatus(): ClientMetadataCacheEntryStatus[];
  clearCache(): void;
}

export const MAX_CSS_BYTES = 32_768;
const MAX_FAVICON_URL_LENGTH = 2048;
const CACHE_TTL_MS = 10 * 60_000;
const NEGATIVE_CACHE_TTL_MS = 60_000;
const HEX_COLOR_PATTERN = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const STRING_FIELDS = [
  "client_name",
  "client_uri",
  "logo_uri",
  "tos_uri",
  "policy_uri",
  "email_template_uri",
  "email_subject_template",
  "brand_color",
  "epds_handle_mode",
  "epds_handle_login_url",
] as const;

const BRANDING_STRING_FIELDS = [
  "css",
  "favicon_url",
  "favicon_url_dark",
  "theme_color",
  "theme_color_dark",
] as const;

const MAX_HANDLE_LOGIN_URL_LENGTH = 2048;
// The sign-in page allows this host as a CSP form-action source, which takes
// plain host names only: no IPv6 literals and no unusual characters.
const FORM_ACTION_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i;
// Plain http is for a client running on the developer's own machine.
const LOOPBACK_HOSTS: Record<string, true> = {
  localhost: true,
  "127.0.0.1": true,
};

/**
 * The normalized `epds_handle_login_url` a sign-in page may send the browser
 * to, or null. Only an absolute https URL qualifies, plus http for a loopback
 * host; credentials, other schemes and unparseable values never do. The
 * browser follows this URL after a form POST, so a value that survives here is
 * a navigation target, never markup.
 */
export function isSafeHandleLoginUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_HANDLE_LOGIN_URL_LENGTH)
    return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const allowed =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOOPBACK_HOSTS[url.hostname] === true);
  if (!allowed || url.username || url.password) return null;
  if (!FORM_ACTION_HOST.test(url.hostname)) return null;
  return url.href;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeClientMetadata(raw: unknown): ClientMetadata {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const key of STRING_FIELDS) {
    if (typeof raw[key] === "string") out[key] = raw[key];
  }
  if (typeof raw.epds_skip_consent_on_signup === "boolean") {
    out.epds_skip_consent_on_signup = raw.epds_skip_consent_on_signup;
  }
  for (const key of ["redirect_uris", "epds_social_providers"] as const) {
    const value = raw[key];
    if (Array.isArray(value)) {
      out[key] = value.filter(
        (item): item is string => typeof item === "string",
      );
    }
  }
  if (isPlainObject(raw.branding)) {
    const branding: Record<string, unknown> = {};
    for (const key of BRANDING_STRING_FIELDS) {
      if (typeof raw.branding[key] === "string") {
        branding[key] = raw.branding[key];
      }
    }
    out.branding = branding;
  }
  return out as ClientMetadata;
}

/** Escape `</style>` sequences so injected CSS cannot break out of `<style>`. */
export function escapeCss(css: string): string {
  return css.replace(/<\/style[^>]*>/gi, "\\u003c/style>");
}

export function cssSha256Hash(css: string): string {
  return `sha256-${createHash("sha256").update(css, "utf8").digest("base64")}`;
}

export function isValidHexColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return HEX_COLOR_PATTERN.test(trimmed) ? trimmed : null;
}

export function getClientCss(
  metadata: ClientMetadata,
  isTrusted: boolean,
): string | null {
  if (!isTrusted) return null;
  const raw = metadata.branding?.css;
  if (!raw) return null;
  const escaped = escapeCss(raw);
  if (Buffer.byteLength(escaped, "utf8") > MAX_CSS_BYTES) return null;
  return escaped;
}

function validateFaviconUrl(
  raw: string | undefined,
  clientOrigin: string,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  if (raw.length > MAX_FAVICON_URL_LENGTH * 4) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.href.length > MAX_FAVICON_URL_LENGTH) return null;
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.origin !== clientOrigin) return null;
  return parsed.href;
}

export function getClientFavicons(
  clientId: string,
  metadata: ClientMetadata,
  isTrusted: boolean,
): ClientFavicons | null {
  if (!isTrusted) return null;
  let clientOrigin: string;
  try {
    const parsed = new URL(clientId);
    if (parsed.protocol !== "https:") return null;
    clientOrigin = parsed.origin;
  } catch {
    return null;
  }
  const light = validateFaviconUrl(
    metadata.branding?.favicon_url,
    clientOrigin,
  );
  if (!light) return null;
  const dark = validateFaviconUrl(
    metadata.branding?.favicon_url_dark,
    clientOrigin,
  );
  return dark
    ? { light, dark, origin: clientOrigin }
    : { light, origin: clientOrigin };
}

export function getClientThemeColors(
  metadata: ClientMetadata,
  isTrusted: boolean,
): ClientThemeColors | null {
  if (!isTrusted) return null;
  const light = isValidHexColor(metadata.branding?.theme_color);
  const dark = isValidHexColor(metadata.branding?.theme_color_dark);
  if (!light && !dark) return null;
  return {
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
  };
}

export function extractTrustedBranding(
  clientId: string,
  metadata: ClientMetadata,
  isTrusted: boolean,
): ResolvedClientBranding {
  if (!isTrusted) return {};
  const customCss = getClientCss(metadata, true);
  const favicons = getClientFavicons(clientId, metadata, true);
  const brandColor = isValidHexColor(metadata.brand_color);
  const themeColors = getClientThemeColors(metadata, true);
  return {
    ...(customCss ? { customCss } : {}),
    ...(favicons ? { favicons } : {}),
    ...(brandColor ? { brandColor } : {}),
    ...(themeColors ? { themeColors } : {}),
  };
}

function extractDomain(urlStr: string): string | undefined {
  try {
    const url = new URL(urlStr);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname
      : undefined;
  } catch {
    return undefined;
  }
}

export function createClientMetadataResolver(
  fetchMetadata: (input: string, init?: RequestInit) => Promise<Response>,
  { now = () => Date.now() }: { now?: () => number } = {},
): ClientMetadataResolver {
  const cache = new Map<
    string,
    { metadata: ClientMetadata; expiresAt: number }
  >();

  const fallback = (clientId: string, skipCache: boolean): ClientMetadata => {
    const domain = extractDomain(clientId);
    const metadata: ClientMetadata = domain ? { client_name: domain } : {};
    if (!skipCache) {
      cache.set(clientId, {
        metadata,
        expiresAt: now() + NEGATIVE_CACHE_TTL_MS,
      });
    }
    return metadata;
  };

  return {
    async resolve(
      clientId: string,
      options: ResolveClientMetadataOptions = {},
    ): Promise<ClientMetadata> {
      let parsed: URL;
      try {
        parsed = new URL(clientId);
      } catch {
        return {};
      }
      if (parsed.protocol !== "https:") return {};

      if (!options.noCache) {
        const cached = cache.get(clientId);
        if (cached && cached.expiresAt > now()) return cached.metadata;
      }

      try {
        const response = await fetchMetadata(parsed.href, {
          headers: { accept: "application/json" },
          redirect: "error",
        });
        if (!response.ok) return fallback(clientId, options.noCache === true);
        const raw: unknown = await response.json();
        if (!isPlainObject(raw))
          return fallback(clientId, options.noCache === true);
        const metadata = sanitizeClientMetadata(raw);
        cache.set(clientId, {
          metadata,
          expiresAt: now() + CACHE_TTL_MS,
        });
        return metadata;
      } catch {
        return fallback(clientId, options.noCache === true);
      }
    },

    getCacheStatus(): ClientMetadataCacheEntryStatus[] {
      const current = now();
      const entries: ClientMetadataCacheEntryStatus[] = [];
      for (const [clientId, entry] of cache) {
        if (entry.expiresAt > current) {
          entries.push({ clientId, expiresAt: entry.expiresAt });
        }
      }
      return entries;
    },

    clearCache(): void {
      cache.clear();
    },
  };
}

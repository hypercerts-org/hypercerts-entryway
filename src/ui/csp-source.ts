const SAFE_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?$/i;

/**
 * The CSP source `<scheme>//<host>` for an http(s) URL, or undefined. A URL
 * that passes ordinary validation can still break CSP syntax (a wildcard or
 * port-bearing IPv6 host, a host that starts another directive), so only a
 * host made of letters, digits, hyphens, dots and an optional port is a
 * source. The same check guards `form-action` sources and the `img-src`
 * origin of a trusted client's logo.
 */
export function strictHttpSource(url: URL): string | undefined {
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  return SAFE_HOST.test(url.host) ? `${url.protocol}//${url.host}` : undefined;
}

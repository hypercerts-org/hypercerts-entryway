/**
 * Admin-managed links to the deployment's terms of service and privacy policy
 * (runtime settings `termsOfServiceUrl` and `privacyPolicyUrl`), never
 * environment variables. They are shown together or not at all: one link
 * without the other would leave a sentence that promises two documents.
 */
export const TERMS_OF_SERVICE_URL = "termsOfServiceUrl";
export const PRIVACY_POLICY_URL = "privacyPolicyUrl";

const MAX_URL_LENGTH = 2048;

/** An absolute https URL without credentials, spaces or control characters
 * (a URL parser would drop those silently), short enough to store and render. */
export function isLegalUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    !parsed.username &&
    !parsed.password &&
    !/[\p{Cc} ]/u.test(value)
  );
}

export interface LegalLinks {
  termsOfServiceUrl: string;
  privacyPolicyUrl: string;
}

/**
 * Reads both settings and returns them when both are valid URLs, otherwise
 * `undefined`. Callers read per request so an Admin change applies without a
 * restart.
 */
export async function readLegalLinks(store?: {
  getSetting(key: string): Promise<unknown>;
}): Promise<LegalLinks | undefined> {
  if (!store) return undefined;
  const [termsOfServiceUrl, privacyPolicyUrl] = await Promise.all([
    store.getSetting(TERMS_OF_SERVICE_URL),
    store.getSetting(PRIVACY_POLICY_URL),
  ]);
  return isLegalUrl(termsOfServiceUrl) && isLegalUrl(privacyPolicyUrl)
    ? { termsOfServiceUrl, privacyPolicyUrl }
    : undefined;
}

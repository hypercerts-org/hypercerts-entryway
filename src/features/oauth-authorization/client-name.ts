/**
 * How the sign-in and consent screens name an application, ported from the
 * reference PDS OAuth UI (bluesky-social/atproto, revision
 * fec4a5d4f60410f4b753ae7cd4692db1239c1056):
 * `components/identity/client-name.tsx`, `components/utils/url-viewer.tsx`
 * and `lib/oauth-client.ts`. Dual MIT/Apache-2.0 license, Copyright (c)
 * 2022-2026 Bluesky Social PBC, and Contributors.
 *
 * An application's self-declared name is shown only when the provider trusts
 * it. Any other application is named by what the person can check themselves:
 * the address of its client ID.
 */
import type { Inline } from "./permissions.js";

const CONVENTIONAL_METADATA_PATH = "/oauth-client-metadata.json";

/**
 * Whether the client ID is the conventional
 * `<origin>/oauth-client-metadata.json`. One host can serve any number of
 * clients, so naming an unconventional one by its host alone would make them
 * indistinguishable.
 */
export function isConventionalOAuthClientId(clientId: string): boolean {
  try {
    const url = new URL(clientId);
    return (
      url.protocol === "https:" &&
      url.pathname === CONVENTIONAL_METADATA_PATH &&
      !url.port &&
      !url.search
    );
  } catch {
    return false;
  }
}

export interface ClientIdentity {
  clientId: string;
  /** The name the client declared in its metadata. */
  name?: string;
  trusted: boolean;
}

/** The consent screen's name for the application. */
export function describeClient({
  clientId,
  name,
  trusted,
}: ClientIdentity): Inline {
  let url: URL | null;
  try {
    url = new URL(clientId);
  } catch {
    url = null;
  }
  const declared = name?.trim();
  if (trusted && declared) return [{ text: declared }];
  if (url?.protocol === "http:")
    return [{ text: "An application on your device" }];
  if (url?.protocol === "https:") {
    const simplified = isConventionalOAuthClientId(clientId);
    return [
      ...(simplified ? [] : [{ text: `${url.protocol}//`, faded: true }]),
      { text: url.host, bold: true },
      ...(simplified
        ? []
        : [
            { text: url.pathname, faded: true },
            { text: url.search, faded: true },
          ]),
    ];
  }
  return [{ text: clientId }];
}

/**
 * The sign-in screen's name for the application ("Continue to X"): its
 * declared name when it is trusted, otherwise the host of its client ID.
 */
export function signInClient({
  clientId,
  name,
  trusted,
}: ClientIdentity): string {
  const declared = name?.trim();
  if (trusted && declared) return declared;
  try {
    const url = new URL(clientId);
    return url.protocol === "http:"
      ? "an application on your device"
      : url.host || clientId;
  } catch {
    return clientId;
  }
}

/** The URL only when it is absolute https without credentials, as a link may be. */
export function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

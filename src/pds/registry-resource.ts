/** A staged host nominated by its origin is identified by the origin without a
 * trailing slash, the form a stock host publishes. A host nominated with a path
 * keeps that exact URL. */
export function nominatedHostIdentifier(publicUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return publicUrl;
  }
  return url.pathname === "/" && !url.search && !url.hash
    ? url.origin
    : publicUrl;
}

/** Exact protected-resource identifier required for the nominated host profile. */
export function registryProtectedResource(
  publicUrl: string,
  staged: boolean,
): string {
  return staged
    ? nominatedHostIdentifier(publicUrl)
    : new URL(publicUrl).origin;
}

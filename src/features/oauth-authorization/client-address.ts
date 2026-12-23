export interface ClientAddress {
  scheme: string;
  host: string;
  rest: string;
  loopback: boolean;
}

/**
 * A client_id as the consent page prints it, split so the host can stand out.
 * The provider accepts non-ASCII characters in the host and query, which can
 * imitate another address or reverse the text around them, so the parts come
 * from the parsed URL, which is always ASCII.
 */
export function clientAddress(clientId: string): ClientAddress {
  try {
    const url = new URL(clientId);
    if (url.protocol === "https:" || url.protocol === "http:")
      return {
        scheme: `${url.protocol}//`,
        host: url.host,
        rest: `${url.pathname}${url.search}${url.hash}`,
        loopback: url.hostname === "localhost",
      };
  } catch {
    // Only the operator preview passes text that is not a URL.
  }
  return { scheme: "", host: "", rest: clientId, loopback: false };
}

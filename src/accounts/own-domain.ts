import { setTimeout as delay } from "node:timers/promises";
import { HandleResolver } from "@atproto/identity";

const resolver = new HandleResolver();

/** Whether the domain `handle` names `did`, by DNS TXT record or HTTPS file, as
 * the reference PDS looks it up. The resolver refuses private addresses, plain
 * HTTP and large answers, but sets no limit on DNS, so the whole lookup has one. */
export async function domainNamesDid(
  handle: string,
  did: string,
  lookup: Pick<HandleResolver, "resolve"> = resolver,
  timeoutMs = 10_000,
): Promise<boolean> {
  const settled = new AbortController();
  try {
    // HandleResolver.resolve does not accept an AbortSignal (its internal HTTP
    // fetch already applies a timeout); attach a rejection handler so a late
    // failure after timeout cannot surface as an unhandled rejection.
    const resolution = Promise.resolve()
      .then(() => lookup.resolve(handle))
      .catch(() => undefined);
    const found = await Promise.race([
      resolution,
      delay(timeoutMs, undefined, { signal: settled.signal }),
    ]);
    return found === did;
  } finally {
    settled.abort();
  }
}

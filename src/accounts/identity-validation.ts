import { isValidDid } from "@atproto/syntax";
import { z } from "zod";

const PLC_SUFFIX_RE = /^[a-z2-7]{24}$/;
const isoDatetimeSchema = z.iso.datetime({ offset: true });

/** ISO-8601 datetime with an explicit offset that also parses to a finite time. */
export function isValidIsoDatetime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isoDatetimeSchema.safeParse(value).success &&
    Number.isFinite(Date.parse(value))
  );
}

function isValidWebDid(did: string): boolean {
  try {
    const [authority, ...path] = did.slice(8).split(":");
    if (!authority || path.some((part) => !part)) return false;
    const url = new URL(`https://${decodeURIComponent(authority)}/`);
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return false;
    return !path
      .map((part) => decodeURIComponent(part))
      .some((part) => part.includes("/") || part === "." || part === "..");
  } catch {
    return false;
  }
}

/** DID methods Entryway stores and compares: strict did:plc and did:web. */
export function isValidManagedDid(did: unknown): did is string {
  if (typeof did !== "string" || !isValidDid(did)) return false;
  if (did.startsWith("did:plc:")) return PLC_SUFFIX_RE.test(did.slice(8));
  return did.startsWith("did:web:") && isValidWebDid(did);
}

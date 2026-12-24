import type { Request } from "express";
import {
  parseAdminKey,
  type AdminKeyCredential,
} from "../database/admin-key-digest.js";
import { schemeCredential } from "./authorization-scheme.js";
import { isContainer } from "./ucan/container.js";

/** A delegated admin key with a secret, or the signed tokens of a grant to a
 * `did:key`. */
export type SuppliedAdminKey = AdminKeyCredential | { container: string };

/** The delegated key in the request, or null when it holds anything else. */
export function suppliedAdminKey(req: Request): SuppliedAdminKey | null {
  const { authorization } = req.headers;
  const container = schemeCredential(authorization, "Bearer");
  if (container !== undefined)
    return isContainer(container) ? { container } : null;
  const credential = schemeCredential(authorization, "Basic");
  if (credential === undefined) return null;
  const decoded = Buffer.from(credential, "base64").toString("utf8");
  return decoded.startsWith("admin:")
    ? parseAdminKey(decoded.slice("admin:".length))
    : null;
}

/** Whether the request asks as an administrator, and not as a user or a PDS. */
export const isAdminRequest = (req: Request): boolean =>
  schemeCredential(req.headers.authorization, "Basic") !== undefined ||
  suppliedAdminKey(req) !== null;

const LIST_PARAMETERS = new Set(["dids", "cids"]);

/** The input that a UCAN Invocation must repeat, or undefined, which none can:
 * then something in the request would take effect without being signed, or could
 * be read as something else than the policies were asked about. The method must
 * read its input from here, or with this parser: another one can read the same
 * query otherwise. */
export function signedInput(req: Request): unknown {
  const { searchParams } = new URL(req.originalUrl, "http://localhost");
  if (req.method === "POST")
    return searchParams.size ? undefined : (req.body ?? {});
  const query = new Map<string, string | string[]>();
  for (const [name, value] of searchParams) {
    const earlier = query.get(name);
    // The methods take an empty value for none, and one value for each
    // parameter.
    if (!value || (earlier !== undefined && !LIST_PARAMETERS.has(name)))
      return undefined;
    if (Array.isArray(earlier)) earlier.push(value);
    else query.set(name, earlier === undefined ? value : [earlier, value]);
  }
  return Object.fromEntries(query);
}

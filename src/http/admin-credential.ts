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
 * be read as something else than the policies were asked about. A query is
 * replaced by the map that is compared, so its method reads the same. */
export function signedInput(req: Request): unknown {
  const { searchParams } = new URL(req.originalUrl, "http://localhost");
  const names = [...new Set(searchParams.keys())];
  if (req.method === "POST") return names.length ? undefined : (req.body ?? {});
  const entries = names.map(
    (name) => [name, searchParams.getAll(name)] as const,
  );
  // The methods take an empty value for none, and one value for each parameter.
  if (
    !entries.every(
      ([name, values]) =>
        !values.includes("") &&
        (values.length === 1 || LIST_PARAMETERS.has(name)),
    )
  )
    return undefined;
  const query = Object.fromEntries(
    entries.map(([name, values]) => [
      name,
      values.length === 1 ? values[0]! : values,
    ]),
  );
  req.query = query;
  return query;
}

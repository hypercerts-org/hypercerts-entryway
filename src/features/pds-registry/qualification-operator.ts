import { createHash } from "node:crypto";
import { schemeCredential } from "../../http/authorization-scheme.js";
import { readProtectedJson } from "../../protected-json.js";
import { equalSecret } from "../../secret-equality.js";

const hostIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hash = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

export async function loadQualificationOperatorAuthorization(
  path: string,
  adminPassword: string,
) {
  try {
    const value = await readProtectedJson(path, 65_536);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    const entries: [string, unknown][] = Object.entries(value);
    const adminDigest = hash(adminPassword);
    const digests = new Map<string, string>();
    const seen = new Set<string>();
    if (entries.length < 1 || entries.length > 256) throw new Error();
    for (const [hostId, digest] of entries) {
      if (
        !hostIdPattern.test(hostId) ||
        typeof digest !== "string" ||
        !digestPattern.test(digest) ||
        digest === adminDigest ||
        seen.has(digest)
      )
        throw new Error();
      digests.set(hostId, digest);
      seen.add(digest);
    }
    return (authorization: unknown, hostId: string): boolean => {
      const expected = digests.get(hostId);
      const basic = schemeCredential(authorization, "Basic");
      if (!expected || !basic || basic.length > 128) return false;
      const decoded = Buffer.from(basic, "base64");
      if (decoded.toString("base64") !== basic) return false;
      const match = /^qualification:(ewqo_[a-f0-9]{64})$/.exec(
        decoded.toString("utf8"),
      );
      return match?.[1] !== undefined && equalSecret(hash(match[1]), expected);
    };
  } catch {
    throw new Error("InvalidPdsQualificationOperatorsConfiguration");
  }
}

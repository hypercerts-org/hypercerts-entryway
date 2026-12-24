import { createHash, randomBytes } from "node:crypto";

const KEY_PATTERN = /^ewk1\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export interface AdminKeyCredential {
  /** Public: the stored row, lists and records are found by it. */
  readonly id: string;
  readonly secret: string;
}

/** What is stored of a key. The secret is 256 random bits, so a slow hash would
 * add nothing. */
export function adminKeyDigest({ id, secret }: AdminKeyCredential): Buffer {
  return createHash("sha256")
    .update(JSON.stringify(["admin-key", 1, id, secret]))
    .digest();
}

/** The parts of a delegated admin key, or null for any other text. */
export function parseAdminKey(password: string): AdminKeyCredential | null {
  const [, id, secret] = KEY_PATTERN.exec(password) ?? [];
  return id && secret ? { id, secret } : null;
}

export function newAdminKey(): AdminKeyCredential & { readonly key: string } {
  const id = randomBytes(16).toString("base64url");
  const secret = randomBytes(32).toString("base64url");
  return { id, secret, key: `ewk1.${id}.${secret}` };
}

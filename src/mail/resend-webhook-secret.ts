const SECRET_PREFIX = "whsec_";
const MIN_KEY_BYTES = 16;
const MAX_KEY_BYTES = 128;

/**
 * Decodes a Svix signing secret (`whsec_` followed by standard base64) into
 * the HMAC key. Returns undefined for anything else, so callers can reject a
 * secret without ever repeating it.
 */
export function decodeResendWebhookSecret(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || !value.startsWith(SECRET_PREFIX))
    return undefined;
  const encoded = value.slice(SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const key = Buffer.from(encoded, "base64");
  if (
    key.length < MIN_KEY_BYTES ||
    key.length > MAX_KEY_BYTES ||
    key.toString("base64") !== encoded
  )
    return undefined;
  return key;
}

export function isResendWebhookSecret(value: unknown): value is string {
  return decodeResendWebhookSecret(value) !== undefined;
}

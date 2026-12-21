// Pinned provider hashing implementation remains behind browser authentication.
export { hashPassword, verifyPassword } from "better-auth/crypto";

import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(scrypt);
const SCRYPT_KEYLEN = 64;
const ATPROTO_SCRYPT_OPTIONS = Object.freeze({ N: 16384, r: 8, p: 1 });

export const ATPROTO_SCRYPT_FORMAT = "atproto-scrypt-v1";
export const ATPROTO_APP_SCRYPT_FORMAT = "atproto-app-scrypt-v1";
export const ATPROTO_SCRYPT_HASH_PATTERN = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

/**
 * Validates that a value matches the `${saltHex32}:${hashHex128}` scrypt wire format.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidAtprotoScryptHash(value) {
  return typeof value === "string" && ATPROTO_SCRYPT_HASH_PATTERN.test(value);
}

/**
 * Computes the deterministic 32-char lowercase hex salt for an account's app passwords.
 *
 * @param {string} did
 * @returns {string}
 */
export function expectedAtprotoAppSalt(did) {
  return createHash("sha256")
    .update(did, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");
}

/**
 * Derives a 64-byte scrypt key using raw UTF-8 password and salt strings (N=16384, r=8, p=1).
 *
 * @param {string} password
 * @param {string} salt
 * @returns {Promise<Buffer>}
 */
export async function deriveAtprotoScryptKey(password, salt) {
  return await scryptAsync(
    password,
    salt,
    SCRYPT_KEYLEN,
    ATPROTO_SCRYPT_OPTIONS,
  );
}

/**
 * Verifies a raw UTF-8 password against a `${saltHex32}:${hashHex128}` scrypt hash.
 *
 * @param {unknown} password
 * @param {unknown} storedHash
 * @returns {Promise<boolean>}
 */
export async function verifyAtprotoScryptPassword(password, storedHash) {
  if (typeof password !== "string" || !isValidAtprotoScryptHash(storedHash)) {
    return false;
  }
  const [salt, expectedHex] = storedHash.split(":");
  const derived = await deriveAtprotoScryptKey(password, salt);
  const expected = Buffer.from(expectedHex, "hex");
  return (
    expected.length === derived.length && timingSafeEqual(expected, derived)
  );
}

/**
 * Formats an app password matching 16 base32 characters (`[a-z2-7]`) into `xxxx-xxxx-xxxx-xxxx`.
 *
 * @param {unknown} password
 * @returns {string | null}
 */
export function formatAtprotoAppPassword(password) {
  if (typeof password !== "string") return null;
  const normalized = password.replaceAll("-", "").toLowerCase();
  if (!/^[a-z2-7]{16}$/.test(normalized)) return null;
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}-${normalized.slice(12, 16)}`;
}

/**
 * Checks whether a stored scrypt hash carries the expected deterministic app-password salt for a DID.
 *
 * @param {unknown} did
 * @param {unknown} storedHash
 * @returns {boolean}
 */
export function hasExpectedAtprotoAppSalt(did, storedHash) {
  if (
    typeof did !== "string" ||
    !did ||
    !isValidAtprotoScryptHash(storedHash)
  ) {
    return false;
  }
  const actual = Buffer.from(storedHash.slice(0, 32), "utf8");
  const expected = Buffer.from(expectedAtprotoAppSalt(did), "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Finds which DID-bound `${saltHex32}:${hashHex128}` scrypt hash an input app password matches.
 *
 * Every app password of one account shares the DID's salt, so one derivation
 * serves all of them. That derivation runs for any app-password-shaped input
 * whatever the DID (even none or an unknown one, which uses a throwaway salt)
 * and however many hashes are stored, so the work never reveals account state.
 * Input that is not app-password-shaped derives nothing.
 *
 * @param {unknown} did
 * @param {unknown} inputPassword
 * @param {readonly unknown[]} storedHashes
 * @returns {Promise<number>} Index of the first matching hash, or -1.
 */
export async function matchAtprotoAppPassword(
  did,
  inputPassword,
  storedHashes,
) {
  const formatted = formatAtprotoAppPassword(inputPassword);
  if (!formatted) return -1;
  const known = typeof did === "string" && did.length > 0;
  const derived = await deriveAtprotoScryptKey(
    formatted,
    known ? expectedAtprotoAppSalt(did) : randomBytes(16).toString("hex"),
  );
  if (!known) return -1;
  return storedHashes.findIndex((storedHash) => {
    if (!hasExpectedAtprotoAppSalt(did, storedHash)) return false;
    const expected = Buffer.from(storedHash.slice(33), "hex");
    return (
      expected.length === derived.length && timingSafeEqual(expected, derived)
    );
  });
}

/**
 * Verifies an input app password against a DID-bound `${saltHex32}:${hashHex128}` scrypt hash.
 *
 * @param {unknown} did
 * @param {unknown} inputPassword
 * @param {unknown} storedHash
 * @returns {Promise<boolean>}
 */
export async function verifyAtprotoAppPassword(did, inputPassword, storedHash) {
  return (
    (await matchAtprotoAppPassword(did, inputPassword, [storedHash])) === 0
  );
}

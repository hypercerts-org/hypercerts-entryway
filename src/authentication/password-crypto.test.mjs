import assert from "node:assert/strict";
import crypto, { createHash, randomBytes, scrypt } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_HASH_PATTERN,
  deriveAtprotoScryptKey,
  expectedAtprotoAppSalt,
  formatAtprotoAppPassword,
  hashPassword,
  hasExpectedAtprotoAppSalt,
  isValidAtprotoScryptHash,
  matchAtprotoAppPassword,
  verifyAtprotoAppPassword,
  verifyAtprotoScryptPassword,
  verifyPassword,
} from "./password-crypto.mjs";

const rawScrypt = promisify(scrypt);

async function makeRawScryptHash(password, saltHex) {
  const key = await rawScrypt(password, saltHex, 64, { N: 16384, r: 8, p: 1 });
  return `${saltHex}:${key.toString("hex")}`;
}

test("constants and hash format validation match atproto scrypt wire contract", () => {
  assert.equal(ATPROTO_SCRYPT_FORMAT, "atproto-scrypt-v1");
  assert.equal(ATPROTO_APP_SCRYPT_FORMAT, "atproto-app-scrypt-v1");
  assert.ok(ATPROTO_SCRYPT_HASH_PATTERN instanceof RegExp);

  const valid = `${"a".repeat(32)}:${"0123456789abcdef".repeat(8)}`;
  assert.equal(isValidAtprotoScryptHash(valid), true);

  for (const invalid of [
    "",
    null,
    undefined,
    12345,
    {},
    `${"A".repeat(32)}:${"0".repeat(128)}`,
    `${"a".repeat(31)}:${"0".repeat(128)}`,
    `${"a".repeat(32)}:${"0".repeat(127)}`,
    `${"a".repeat(32)}${"0".repeat(128)}`,
    `${"g".repeat(32)}:${"0".repeat(128)}`,
    `${"a".repeat(32)}:${"0".repeat(64)}:${"0".repeat(64)}`,
  ]) {
    assert.equal(isValidAtprotoScryptHash(invalid), false);
  }
});

test("verifyAtprotoScryptPassword matches raw Node scrypt vectors with raw UTF-8 and lengths 6 and 512", async () => {
  const salt1 = "00112233445566778899aabbccddeeff";
  const rawNfkcSensitive = "\ufb01anc\u00e9e-\u2460-\u212b-secret";
  const nfkcNormalized = rawNfkcSensitive.normalize("NFKC");
  assert.notEqual(rawNfkcSensitive, nfkcNormalized);

  const rawHash = await makeRawScryptHash(rawNfkcSensitive, salt1);
  assert.equal(
    await verifyAtprotoScryptPassword(rawNfkcSensitive, rawHash),
    true,
  );
  // NFKC normalization must NOT be applied.
  assert.equal(
    await verifyAtprotoScryptPassword(nfkcNormalized, rawHash),
    false,
  );

  // Short legacy password (length 6)
  const shortPw = "abc123";
  const shortSalt = randomBytes(16).toString("hex");
  const shortHash = await makeRawScryptHash(shortPw, shortSalt);
  assert.equal(await verifyAtprotoScryptPassword(shortPw, shortHash), true);
  assert.equal(await verifyAtprotoScryptPassword("abc124", shortHash), false);

  // Max length legacy password (length 512)
  const longPw = "x".repeat(512);
  const longSalt = randomBytes(16).toString("hex");
  const longHash = await makeRawScryptHash(longPw, longSalt);
  assert.equal(await verifyAtprotoScryptPassword(longPw, longHash), true);
  assert.equal(
    await verifyAtprotoScryptPassword(`${"x".repeat(511)}y`, longHash),
    false,
  );

  // Derived key matches raw scrypt directly
  const derived = await deriveAtprotoScryptKey(shortPw, shortSalt);
  assert.ok(Buffer.isBuffer(derived));
  assert.equal(derived.length, 64);
  assert.equal(`${shortSalt}:${derived.toString("hex")}`, shortHash);
});

test("verifyAtprotoScryptPassword rejects wrong salt, single-byte key mismatch, and malformed inputs", async () => {
  const password = "correct-horse-battery-staple";
  const saltA = "0123456789abcdef0123456789abcdef";
  const saltB = "fedcba9876543210fedcba9876543210";
  const hashA = await makeRawScryptHash(password, saltA);
  const [, keyA] = hashA.split(":");

  // Wrong salt with same derived key
  assert.equal(
    await verifyAtprotoScryptPassword(password, `${saltB}:${keyA}`),
    false,
  );

  // Single-character flip in derived key (timingSafeEqual rejection)
  const flippedLast = keyA.endsWith("0") ? "1" : "0";
  const flippedHash = `${saltA}:${keyA.slice(0, -1)}${flippedLast}`;
  assert.equal(await verifyAtprotoScryptPassword(password, flippedHash), false);

  // Malformed hashes and non-string passwords
  assert.equal(
    await verifyAtprotoScryptPassword(password, "not-a-hash"),
    false,
  );
  assert.equal(await verifyAtprotoScryptPassword(null, hashA), false);
  assert.equal(await verifyAtprotoScryptPassword(undefined, hashA), false);
  assert.equal(await verifyAtprotoScryptPassword(12345, hashA), false);
});

test("formatAtprotoAppPassword normalizes valid base32 [a-z2-7] passwords and rejects others", () => {
  assert.equal(
    formatAtprotoAppPassword("abcd-efgh-ij23-4567"),
    "abcd-efgh-ij23-4567",
  );
  assert.equal(
    formatAtprotoAppPassword("abcdefghij234567"),
    "abcd-efgh-ij23-4567",
  );
  assert.equal(
    formatAtprotoAppPassword("ABCD-EFGH-IJ23-4567"),
    "abcd-efgh-ij23-4567",
  );
  assert.equal(
    formatAtprotoAppPassword("AB-CD-EF-GH-IJ-23-45-67"),
    "abcd-efgh-ij23-4567",
  );

  for (const invalid of [
    null,
    undefined,
    12345,
    "abcd-efgh-ij01-89ab", // invalid base32 digits 0, 1, 8, 9
    "abcd-efgh-ij23-456", // too short
    "abcd-efgh-ij23-45678", // too long
    "abcd efgh ij23 4567", // spaces
  ]) {
    assert.equal(formatAtprotoAppPassword(invalid), null);
  }
});

test("expectedAtprotoAppSalt, hasExpectedAtprotoAppSalt, and verifyAtprotoAppPassword enforce DID-bound salt", async () => {
  const did = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  const otherDid = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const expectedSalt = createHash("sha256")
    .update(did, "utf8")
    .digest()
    .subarray(0, 16)
    .toString("hex");

  assert.equal(expectedAtprotoAppSalt(did), expectedSalt);
  assert.equal(expectedSalt.length, 32);

  const canonicalAppPw = "abcd-ef23-gh45-jk67";
  const storedHash = await makeRawScryptHash(canonicalAppPw, expectedSalt);

  assert.equal(hasExpectedAtprotoAppSalt(did, storedHash), true);
  assert.equal(hasExpectedAtprotoAppSalt(otherDid, storedHash), false);
  assert.equal(hasExpectedAtprotoAppSalt("", storedHash), false);
  assert.equal(hasExpectedAtprotoAppSalt(null, storedHash), false);
  assert.equal(hasExpectedAtprotoAppSalt(did, "bad-hash"), false);

  // Hyphenated, unhyphenated, and uppercase inputs all verify
  assert.equal(
    await verifyAtprotoAppPassword(did, "abcd-ef23-gh45-jk67", storedHash),
    true,
  );
  assert.equal(
    await verifyAtprotoAppPassword(did, "abcdef23gh45jk67", storedHash),
    true,
  );
  assert.equal(
    await verifyAtprotoAppPassword(did, "ABCD-EF23-GH45-JK67", storedHash),
    true,
  );

  // Wrong DID (salt mismatch) fails even with exact password
  assert.equal(
    await verifyAtprotoAppPassword(otherDid, canonicalAppPw, storedHash),
    false,
  );

  // Wrong app password or invalid characters rejected
  assert.equal(
    await verifyAtprotoAppPassword(did, "abcd-ef23-gh45-jk76", storedHash),
    false,
  );
  assert.equal(
    await verifyAtprotoAppPassword(did, "abcd-ef01-gh89-jk67", storedHash),
    false,
  );
  assert.equal(
    await verifyAtprotoAppPassword(did, canonicalAppPw, "malformed"),
    false,
  );
});

test("matchAtprotoAppPassword picks the matching hash among several, and rejects hashes bound to another DID", async () => {
  const did = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  const otherDid = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  const salt = expectedAtprotoAppSalt(did);
  const first = await makeRawScryptHash("abcd-ef23-gh45-jk67", salt);
  const second = await makeRawScryptHash("7654-32ab-cdef-ghij", salt);
  const foreign = await makeRawScryptHash(
    "7654-32ab-cdef-ghij",
    expectedAtprotoAppSalt(otherDid),
  );
  const stored = ["malformed", foreign, first, second];

  assert.equal(
    await matchAtprotoAppPassword(did, "ABCD-EF23-GH45-JK67", stored),
    2,
  );
  assert.equal(
    await matchAtprotoAppPassword(did, "765432abcdefghij", stored),
    3,
  );
  assert.equal(
    await matchAtprotoAppPassword(did, "7654-32ab-cdef-ghik", stored),
    -1,
  );
  assert.equal(
    await matchAtprotoAppPassword(did, "an ordinary password", stored),
    -1,
  );
  assert.equal(
    await matchAtprotoAppPassword(did, "abcd-ef23-gh45-jk67", []),
    -1,
  );
  // A hash bound to another DID never matches, even with the right password.
  assert.equal(
    await matchAtprotoAppPassword(did, "7654-32ab-cdef-ghij", [foreign]),
    -1,
  );
  // No DID (an unknown account) never matches.
  assert.equal(
    await matchAtprotoAppPassword(undefined, "abcd-ef23-gh45-jk67", stored),
    -1,
  );
});

test("matchAtprotoAppPassword derives exactly once for any app-password-shaped input, whatever the DID or stored hashes", async () => {
  const did = "did:plc:ewvi7nxzyoun6zhxrhs64oiz";
  const salt = expectedAtprotoAppSalt(did);
  const stored = [
    await makeRawScryptHash("abcd-ef23-gh45-jk67", salt),
    await makeRawScryptHash("7654-32ab-cdef-ghij", salt),
    "malformed",
  ];
  // Load a private copy of the module whose scrypt is counted.
  let derivations = 0;
  const original = crypto.scrypt;
  crypto.scrypt = (...args) => {
    derivations += 1;
    return original(...args);
  };
  syncBuiltinESMExports();
  let counted;
  try {
    counted = await import("./password-crypto.mjs?counted-derivations");
  } finally {
    crypto.scrypt = original;
    syncBuiltinESMExports();
  }
  const derivationsFor = async (...args) => {
    derivations = 0;
    await counted.matchAtprotoAppPassword(...args);
    return derivations;
  };

  const shaped = "abcd-ef23-gh45-jk67";
  assert.equal(await derivationsFor(did, shaped, stored), 1);
  assert.equal(await derivationsFor(did, "7654-32ab-cdef-ghik", stored), 1);
  assert.equal(await derivationsFor(did, shaped, []), 1);
  assert.equal(await derivationsFor(undefined, shaped, []), 1);
  assert.equal(
    await derivationsFor("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", shaped, stored),
    1,
  );
  assert.equal(await derivationsFor(did, "an ordinary password", stored), 0);
  assert.equal(await derivationsFor(did, undefined, stored), 0);
});

test("better-auth hashPassword and verifyPassword re-exports remain functional", async () => {
  const hash = await hashPassword("valid-entryway-password");
  assert.equal(
    await verifyPassword({ hash, password: "valid-entryway-password" }),
    true,
  );
  assert.equal(
    await verifyPassword({ hash, password: "wrong-entryway-password" }),
    false,
  );
});

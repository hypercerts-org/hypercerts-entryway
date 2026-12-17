import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_OTP_POLICY,
  generateOtp,
  isOtpCharset,
  isOtpLength,
  isWellFormedOtp,
  readOtpPolicy,
  resolveOtpPolicy,
} from "../../dist/src/accounts/otp-policy.js";

test("lengths outside 4-12 and non-integers are rejected", () => {
  for (const value of [4, 8, 12]) assert.equal(isOtpLength(value), true);
  for (const value of [3, 13, 6.5, "8", null, undefined, Number.NaN])
    assert.equal(isOtpLength(value), false);
  assert.equal(isOtpCharset("numeric"), true);
  assert.equal(isOtpCharset("alphanumeric"), true);
  assert.equal(isOtpCharset("hex"), false);
});

test("generated codes always satisfy their own policy", () => {
  for (const charset of ["numeric", "alphanumeric"])
    for (let length = 4; length <= 12; length += 1) {
      const policy = { length, charset };
      for (let round = 0; round < 25; round += 1) {
        const code = generateOtp(policy);
        assert.equal(code.length, length, code);
        assert.match(code, charset === "numeric" ? /^[0-9]+$/ : /^[A-Z0-9]+$/);
        assert.equal(isWellFormedOtp(code), true, code);
      }
    }
});

test("alphanumeric generation reaches letters and numeric generation never does", () => {
  const sample = (charset) =>
    Array.from({ length: 200 }, () =>
      generateOtp({ length: 12, charset }),
    ).join("");
  assert.match(sample("alphanumeric"), /[A-Z]/);
  assert.match(sample("alphanumeric"), /[0-9]/);
  assert.doesNotMatch(sample("numeric"), /[A-Z]/);
});

test("mail accepts any code a permitted policy could issue and nothing else", () => {
  for (const code of ["1234", "12345678", "AB12CD34EF56"])
    assert.equal(isWellFormedOtp(code), true, code);
  for (const code of ["123", "1234567890123", "12 34", "abcd1234", "", "12-34"])
    assert.equal(isWellFormedOtp(code), false, code);
});

test("stored settings override defaults only when valid", () => {
  assert.deepEqual(resolveOtpPolicy({}), DEFAULT_OTP_POLICY);
  assert.deepEqual(
    resolveOtpPolicy({ otpLength: 6, otpCharset: "alphanumeric" }),
    { length: 6, charset: "alphanumeric" },
  );
  assert.deepEqual(resolveOtpPolicy({ otpLength: 3, otpCharset: "hex" }), {
    ...DEFAULT_OTP_POLICY,
  });
});

test("the policy is read from the store on every call", async () => {
  const settings = { otpLength: 6 };
  const store = { getSetting: async (key) => settings[key] };
  assert.equal((await readOtpPolicy(store)).length, 6);
  settings.otpLength = 10;
  assert.equal((await readOtpPolicy(store)).length, 10);
  assert.deepEqual(await readOtpPolicy(undefined), DEFAULT_OTP_POLICY);
});

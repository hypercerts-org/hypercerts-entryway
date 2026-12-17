import assert from "node:assert/strict";
import test from "node:test";
import { createOtpMessage, proofCode } from "../../dist/src/mail/templates.js";

const TOKEN_ID = "abcdefghijklmnopqrstuvwxyz012345";

test("proof tokens keep their fixed id.eight-digit shape whatever the sign-in policy", () => {
  assert.equal(proofCode(`${TOKEN_ID}.12345678`), "12345678");
  for (const token of [
    `${TOKEN_ID}.123456`,
    `${TOKEN_ID}.123456789`,
    `${TOKEN_ID}.ABCD1234`,
    `${TOKEN_ID}.1234567A`,
    "short.12345678",
  ])
    assert.throws(() => proofCode(token), { code: "MailInputInvalid" }, token);
});

test("OTP messages carry codes of any permitted length and charset", () => {
  for (const code of ["1234", "12345678", "AB12CD34EF56"]) {
    const message = createOtpMessage("user@example.test", code, "sign-in");
    assert.ok(message.text.includes(code));
    assert.ok(message.html.includes(code));
  }
});

test("OTP messages refuse codes no policy could issue", () => {
  for (const code of ["123", "1234567890123", "abcd1234", "1234 5678", ""])
    assert.throws(
      () => createOtpMessage("user@example.test", code, "sign-in"),
      { code: "MailInputInvalid" },
      code,
    );
});

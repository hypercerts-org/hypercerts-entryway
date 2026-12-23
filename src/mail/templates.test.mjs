import assert from "node:assert/strict";
import test from "node:test";
import { createOtpMessage, proofCode } from "../../dist/src/mail/templates.js";

const TOKEN_ID = "abcdefghijklmnopqrstuvwxyz012345";

/** The paragraphs of a mail after the code, each followed by a blank line. */
function afterCode(message) {
  const lines = message.text.split("\n");
  assert.deepEqual(lines.slice(0, 4), [lines[0], "", "12345678", ""]);
  return lines.slice(4);
}

/** The code is in the text once, on its own line, and in one HTML block. */
function assertCodeOnce(message) {
  assert.equal(message.text.split("12345678").length, 2);
  assert.doesNotMatch(message.subject, /12345678/);
  assert.equal(message.html.split("12345678").length, 2);
  assert.match(message.html, /letter-spacing:6px;[^"]*">12345678<\/span>/);
}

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

test("sign-in mail puts the code alone near the top and keeps it out of the subject", () => {
  const returning = createOtpMessage(
    "user@example.test",
    "12345678",
    "sign-in",
  );
  assert.equal(returning.subject, "Your Certified sign-in code");
  assert.deepEqual(returning.text.split("\n"), [
    "Your Certified sign-in code:",
    "",
    "12345678",
    "",
    "Use this code to sign in with Certified.",
    "",
    "This code expires in 10 minutes.",
    "",
    "If you didn't request this, you can safely ignore this email.",
    "",
    "--",
    "Certified",
  ]);
  assertCodeOnce(returning);
  assert.match(
    returning.html,
    /Use this code to sign in with Certified\.<\/p>/,
  );
  assert.match(returning.html, /This code expires in 10 minutes\.<\/p>/);
  assert.match(
    returning.html,
    /If you didn&#39;t request this, you can safely ignore this email\.<\/p>/,
  );
  assert.doesNotMatch(returning.html, /Entryway|<style|prefers-color-scheme/);
  assert.equal(returning.fromName, undefined);
});

test("sign-up mail says it creates a Certified account", () => {
  const welcome = createOtpMessage(
    "user@example.test",
    "12345678",
    "sign-in",
    undefined,
    { isNewUser: true },
  );
  assert.equal(welcome.subject, "Your Certified sign-in code");
  assert.deepEqual(afterCode(welcome).slice(0, 2), [
    "Enter this code to confirm your email and create your Certified account.",
    "",
  ]);
  assertCodeOnce(welcome);
  assert.match(welcome.html, /<h2[^>]*>Welcome to Certified!<\/h2>/);
  assert.equal(welcome.fromName, undefined);
});

test("proof mail keeps the phrase other tools read as its own paragraph", () => {
  const message = createOtpMessage(
    "user@example.test",
    "12345678",
    "account-migrate",
    `${TOKEN_ID}.12345678`,
  );
  assert.equal(message.subject, "Your Certified verification code");
  assert.equal(
    message.text.split("\n")[0],
    "Your Certified verification code:",
  );
  assert.deepEqual(afterCode(message).slice(0, 4), [
    "Use this code to confirm your account migration.",
    "",
    `Your confirmation token is ${TOKEN_ID}.12345678.`,
    "",
  ]);
  assert.doesNotMatch(message.subject, /12345678/);
  assert.match(message.html, /letter-spacing:6px;[^"]*">12345678<\/span>/);
  assert.match(
    message.html,
    /Your confirmation token is abcdefghijklmnopqrstuvwxyz012345\.12345678\.<\/p>/,
  );
});

test("the app is named in the sentence only through a trusted client's branding, and escaped in HTML", () => {
  const message = createOtpMessage(
    "user@example.test",
    "12345678",
    "sign-in",
    undefined,
    { appName: "Partner <App>" },
  );
  assert.deepEqual(afterCode(message).slice(0, 2), [
    "Use this code to sign in with Certified and continue to Partner <App>.",
    "",
  ]);
  assertCodeOnce(message);
  assert.match(
    message.html,
    /Use this code to sign in with Certified and continue to Partner &lt;App&gt;\.<\/p>/,
  );
  assert.doesNotMatch(message.html, /Partner <App>/);
  assert.equal(message.subject, "Your Certified sign-in code");
  assert.equal(message.fromName, undefined);
  // Other purposes name the app nowhere; the code stays on its own line.
  const recovery = createOtpMessage(
    "user@example.test",
    "12345678",
    "recovery-backup",
    undefined,
    { appName: "Partner" },
  );
  assert.doesNotMatch(recovery.text, /Partner/);
  assert.equal(recovery.text.split("\n")[2], "12345678");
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

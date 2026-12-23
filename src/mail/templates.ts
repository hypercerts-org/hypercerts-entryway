import { isWellFormedOtp } from "../accounts/otp-policy.js";
import type { MailMessage, OtpEmailBranding } from "./types.js";

const MAX_ADDRESS_LENGTH = 320;

/** What end users call the service. "Entryway" is the operator's name. */
export const SERVICE_NAME = "Certified";

/** Strip CR/LF from values that reach SMTP headers (Subject, From display name). */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function validateMailAddress(value: string): string {
  const recipient = value.trim().toLowerCase();
  if (
    recipient.length > MAX_ADDRESS_LENGTH ||
    /[\r\n\0]/.test(recipient) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)
  )
    throw Object.assign(new Error("Enter a valid email address"), {
      code: "MailInputInvalid",
    });
  return recipient;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[ch] ?? ch;
  });
}

const purposeLabels: Record<string, string> = {
  "account-migrate": "confirm your account migration",
  "backup-add": "verify your recovery email",
  "email-old": "confirm your current email",
  "email-new": "confirm your new email",
  "recovery-backup": `recover your ${SERVICE_NAME} account`,
  "recovery-new-email": "confirm your recovered email",
  "recovery-set-email": "set your account email",
  "account-delete": "confirm account deletion",
  "account-delete-later": "schedule the deletion of your account",
  reconfirm: "confirm it's you",
};

function otpSentence(
  purpose: string,
  isWelcome: boolean,
  continueTo: string,
): string {
  if (isWelcome) {
    const separator = continueTo ? "," : " and";
    return `Enter this code to confirm your email${separator} create your ${SERVICE_NAME} account${continueTo}.`;
  }
  if (purpose === "sign-in")
    return `Use this code to sign in with ${SERVICE_NAME}${continueTo}.`;
  const action =
    purposeLabels[purpose] ?? `continue with your ${SERVICE_NAME} account`;
  return `Use this code to ${action}.`;
}

function otpHeading(purpose: string, isWelcome: boolean): string {
  if (isWelcome) return `Welcome to ${SERVICE_NAME}!`;
  const kind = purpose === "sign-in" ? "sign-in" : "verification";
  return `Your ${SERVICE_NAME} ${kind} code:`;
}

function defaultOtpSubject(purpose: string): string {
  const kind = purpose === "sign-in" ? "sign-in" : "verification";
  return `Your ${SERVICE_NAME} ${kind} code`;
}

function renderOtpHtml(
  subject: string,
  heading: string,
  code: string,
  paragraphs: string[],
): string {
  // ePDS's layout with inline styles: many mail clients drop <style>. The
  // code sits alone in its block, so selecting it copies the plain code.
  const note = "color:#666;font-size:14px;margin:0 0 14px";
  const bodyParagraphs = paragraphs
    .map((paragraph) => `<p style="${note}">${escapeHtml(paragraph)}</p>`)
    .join("");
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"><title>',
    escapeHtml(subject),
    '</title></head><body style="margin:0;padding:20px;background:#ffffff;color:#333;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif"><div style="max-width:600px;margin:0 auto;padding:20px"><h2 style="color:#0f1828;margin:0 0 8px;font-size:20px;font-weight:600">',
    escapeHtml(heading),
    "</h2><p style=\"margin:0 0 30px;text-align:center\"><span style=\"display:inline-block;font-size:32px;font-family:'SF Mono','Menlo','Consolas',monospace;letter-spacing:6px;background:#f5f5f5;padding:16px 24px;border-radius:8px;font-weight:600;color:#0f1828\">",
    escapeHtml(code),
    "</span></p>",
    bodyParagraphs,
    '<hr style="border:none;border-top:1px solid #eee;margin:30px 0"><p style="color:#999;font-size:12px;margin:0">',
    SERVICE_NAME,
    "</p></div></body></html>",
  ].join("");
}

/**
 * The code-entry mail. The code stands alone on its own line near the top of
 * the text and in one block of the HTML, so it copies without anything else.
 * Entryway's own subjects never carry the code; a client's own subject
 * template is its choice.
 */
export function createOtpMessage(
  recipientValue: string,
  code: string,
  purpose: string,
  token?: string,
  branding?: OtpEmailBranding,
): MailMessage {
  const recipient = validateMailAddress(recipientValue);
  if (!isWellFormedOtp(code))
    throw Object.assign(new Error("The verification code is invalid"), {
      code: "MailInputInvalid",
    });
  const fromName = branding?.fromName ? { fromName: branding.fromName } : {};
  if (branding?.subject && branding?.html) {
    return {
      recipient,
      purpose,
      subject: sanitizeHeaderValue(branding.subject),
      text:
        branding.text ??
        `Your verification code is ${code}. This code expires in 10 minutes. If you did not request it, ignore this message.`,
      html: branding.html,
      ...fromName,
    };
  }
  const isWelcome = purpose === "sign-in" && branding?.isNewUser === true;
  // A trusted client's name reaches here only through prepareOtpBranding.
  const appName = sanitizeHeaderValue(branding?.appName ?? "");
  const continueTo =
    purpose === "sign-in" && appName ? ` and continue to ${appName}` : "";
  const heading = otpHeading(purpose, isWelcome);
  const subject = branding?.subject
    ? sanitizeHeaderValue(branding.subject)
    : defaultOtpSubject(purpose);
  const paragraphs = [
    otpSentence(purpose, isWelcome, continueTo),
    ...(token ? [`Your confirmation token is ${token}.`] : []),
    "This code expires in 10 minutes.",
    "If you didn't request this, you can safely ignore this email.",
  ];
  const text = [
    heading,
    "",
    code,
    "",
    ...paragraphs.flatMap((paragraph) => [paragraph, ""]),
    "--",
    SERVICE_NAME,
  ].join("\n");
  return {
    recipient,
    purpose,
    subject,
    text,
    html: renderOtpHtml(subject, heading, code, paragraphs),
    ...fromName,
  };
}

export function proofCode(token: string): string {
  const match = /^([A-Za-z0-9_-]{20,})\.(\d{8})$/.exec(token);
  const code = match?.[2];
  if (!code)
    throw Object.assign(new Error("The verification request is invalid"), {
      code: "MailInputInvalid",
    });
  return code;
}

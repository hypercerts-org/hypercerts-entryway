import { isWellFormedOtp } from "../accounts/otp-policy.js";
import type { MailMessage, OtpEmailBranding } from "./types.js";

const MAX_ADDRESS_LENGTH = 320;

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

const purposeLabels: Record<string, string> = {
  "sign-in": "sign in to Entryway",
  "account-migrate": "confirm your account migration",
  "backup-add": "verify your recovery email",
  "email-old": "confirm your current email",
  "email-new": "confirm your new email",
  "recovery-backup": "recover your Entryway account",
  "recovery-new-email": "confirm your recovered email",
  "recovery-set-email": "set your account email",
  "account-delete": "confirm account deletion",
  "account-delete-later": "schedule the deletion of your account",
  reconfirm: "confirm it's you",
};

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
  if (branding?.subject && branding?.html) {
    return {
      recipient,
      purpose,
      subject: branding.subject,
      text:
        branding.text ??
        `Your verification code is ${code}. This code expires in 10 minutes. If you did not request it, ignore this message.`,
      html: branding.html,
      ...(branding.fromName ? { fromName: branding.fromName } : {}),
    };
  }
  const isWelcome = purpose === "sign-in" && branding?.isNewUser === true;
  const action = isWelcome
    ? "create your Entryway account"
    : (purposeLabels[purpose] ?? "continue with your Entryway account");
  const subject =
    branding?.subject ??
    (isWelcome
      ? "Welcome to Entryway — your verification code"
      : "Your Entryway verification code");
  const text = `Use ${code} to ${action}.${token ? ` Your confirmation token is ${token}.` : ""} This code expires in 10 minutes. If you did not request it, ignore this message.`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${subject}</title><style>:root{color-scheme:light dark}body{margin:0;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#f7f7f7;color:#1a130f}.card{max-width:480px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #dedede;border-radius:12px}.code{font:700 28px ui-monospace,monospace;letter-spacing:.12em;margin:16px 0}@media (prefers-color-scheme: dark){body{background:#121212;color:#f2f2f4}.card{background:#1c1c1e;border-color:#323238}}</style></head><body><div class="card"><p>Use this code to ${action}.</p><p class="code"><strong>${code}</strong></p>${token ? `<p>Your confirmation token is <strong>${token}</strong>.</p>` : ""}<p>This code expires in 10 minutes. If you did not request it, ignore this message.</p></div></body></html>`;
  return {
    recipient,
    purpose,
    subject,
    text,
    html,
    ...(branding?.fromName ? { fromName: branding.fromName } : {}),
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

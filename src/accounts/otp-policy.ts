import { randomInt } from "node:crypto";

/** Admin-managed shape of one-time sign-in codes (runtime settings `otpLength` and `otpCharset`). */
export type OtpCharset = "numeric" | "alphanumeric";

export interface OtpPolicy {
  length: number;
  charset: OtpCharset;
}

export const OTP_LENGTH_MIN = 4;
export const OTP_LENGTH_MAX = 12;
export const DEFAULT_OTP_POLICY: Readonly<OtpPolicy> = Object.freeze({
  length: 8,
  charset: "numeric",
});

/**
 * Account-proof codes (`<challengeId>.<8 digits>`, see `proofCode`) predate the
 * Admin setting and keep their fixed shape, so recovery and account-settings
 * forms use this policy rather than the live sign-in policy.
 */
export const PROOF_CODE_POLICY: Readonly<OtpPolicy> = Object.freeze({
  length: 8,
  charset: "numeric",
});

const ALPHABETS: Record<OtpCharset, string> = {
  numeric: "0123456789",
  alphanumeric: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
};

export function isOtpLength(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= OTP_LENGTH_MIN &&
    value <= OTP_LENGTH_MAX
  );
}

export function isOtpCharset(value: unknown): value is OtpCharset {
  return value === "numeric" || value === "alphanumeric";
}

/** Reads the policy from stored settings; a missing or invalid value falls back to its default. */
export function resolveOtpPolicy(settings: {
  otpLength?: unknown;
  otpCharset?: unknown;
}): OtpPolicy {
  return {
    length: isOtpLength(settings.otpLength)
      ? settings.otpLength
      : DEFAULT_OTP_POLICY.length,
    charset: isOtpCharset(settings.otpCharset)
      ? settings.otpCharset
      : DEFAULT_OTP_POLICY.charset,
  };
}

/** Reads the live policy; callers read per request so Admin changes apply without a restart. */
export async function readOtpPolicy(store?: {
  getSetting(key: string): Promise<unknown>;
}): Promise<OtpPolicy> {
  if (!store) return { ...DEFAULT_OTP_POLICY };
  const [otpLength, otpCharset] = await Promise.all([
    store.getSetting("otpLength"),
    store.getSetting("otpCharset"),
  ]);
  return resolveOtpPolicy({ otpLength, otpCharset });
}

export function generateOtp(policy: OtpPolicy): string {
  const alphabet = ALPHABETS[policy.charset];
  let code = "";
  for (let index = 0; index < policy.length; index += 1)
    code += alphabet[randomInt(alphabet.length)];
  return code;
}

/**
 * Whether a code could have been issued under any permitted policy. Mail
 * delivery checks this rather than the live policy so an Admin change cannot
 * strand codes that are already queued or that other issuers created.
 */
export function isWellFormedOtp(code: string): boolean {
  return (
    code.length >= OTP_LENGTH_MIN &&
    code.length <= OTP_LENGTH_MAX &&
    /^[A-Z0-9]+$/.test(code)
  );
}

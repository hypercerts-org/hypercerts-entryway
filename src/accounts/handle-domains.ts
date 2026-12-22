import { isValidHandle, isValidTld } from "@atproto/syntax";

/** Admin-managed list of hosted handle domains; unset means the configured default. */
export const HANDLE_DOMAINS_SETTING = "serviceHandleDomains";
export const MAX_HANDLE_DOMAINS = 20;
// The longest label a hosted handle may have, so every admitted label fits.
const LONGEST_LABEL = "a".repeat(18);

function isHandleDomain(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith(".")) return false;
  const handle = `${LONGEST_LABEL}${value}`;
  return (
    value === value.toLowerCase() &&
    value.split(".").length >= 3 &&
    isValidHandle(handle) &&
    isValidTld(handle)
  );
}

export function isHandleDomains(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_HANDLE_DOMAINS &&
    new Set(value).size === value.length &&
    value.every(isHandleDomain)
  );
}

/** Splits an administrator's text into the stored form: lowercase, leading dot. */
export function parseHandleDomains(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((item) => item.toLowerCase())
    .map((item) => (item.startsWith(".") ? item : `.${item}`));
}

export function resolveHandleDomains(
  stored: unknown,
  configured: readonly string[],
): readonly string[] {
  return isHandleDomains(stored) ? stored : configured;
}

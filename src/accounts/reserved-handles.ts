import { hostedLabel } from "./hosted-domain.js";

/** Admin-managed labels nobody may newly take; unset means the default.
 * Default entries cover common service hosts and explicit mail/DNS records that
 * would shadow the wildcard handle record and break handle resolution. */
export const RESERVED_HANDLES_SETTING = "reservedHandles";
export const DEFAULT_RESERVED_HANDLES: readonly string[] = [
  "admin",
  "api",
  "app",
  "auth",
  "autoconfig",
  "autodiscover",
  "bounce",
  "dns",
  "entryway",
  "ftp",
  "imap",
  "login",
  "mail",
  "mx1",
  "mx2",
  "ns1",
  "ns2",
  "oauth",
  "pds",
  "pop",
  "send",
  "smtp",
  "status",
  "support",
  "www",
  "xrpc",
];
export const MAX_RESERVED_HANDLES = 500;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isReservedHandles(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_RESERVED_HANDLES &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === "string" && LABEL.test(item))
  );
}

/** Splits an administrator's text into lowercase labels without repeats. */
export function parseReservedHandles(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean),
    ),
  ];
}

export function resolveReservedHandles(stored: unknown): readonly string[] {
  return isReservedHandles(stored) ? stored : DEFAULT_RESERVED_HANDLES;
}

/** Whether the handle is a reserved label directly under a hosted domain. */
export function isReservedHandle(
  handle: string,
  reserved: readonly string[],
  domains: readonly string[],
): boolean {
  const lower = handle.toLowerCase();
  return domains.some((domain) => {
    const label = hostedLabel(lower, domain);
    return label !== null && reserved.includes(label);
  });
}

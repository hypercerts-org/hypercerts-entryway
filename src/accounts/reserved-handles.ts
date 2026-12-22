/** Admin-managed labels nobody may newly take; unset means the default. */
export const RESERVED_HANDLES_SETTING = "reservedHandles";
export const DEFAULT_RESERVED_HANDLES: readonly string[] = ["admin", "auth"];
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
  return domains.some((candidate) => {
    const domain = candidate.startsWith(".") ? candidate : `.${candidate}`;
    return (
      lower.endsWith(domain) &&
      reserved.includes(lower.slice(0, -domain.length))
    );
  });
}

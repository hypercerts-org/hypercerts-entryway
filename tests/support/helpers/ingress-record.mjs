const UUID_PATTERN =
  /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i;
const UUID_WIDTHS = [8, 4, 4, 4, 12];
const DIGITS_PATTERN = /^\d{1,6}$/;

export function parseInstanceId(value) {
  if (typeof value !== "string") return null;
  const match = UUID_PATTERN.exec(value);
  if (!match) return null;
  return match
    .slice(1)
    .map((group, index) =>
      Number.parseInt(group, 16).toString(16).padStart(UUID_WIDTHS[index], "0"),
    )
    .join("-");
}

export function parseRetryAfter(value) {
  if (typeof value !== "string" || !DIGITS_PATTERN.test(value)) return null;
  return String(Number.parseInt(value, 10));
}

/** The label before a hosted domain, or null when the handle is not under it.
 * Configured domains may include or omit the leading dot; requiring the dot
 * keeps aliceexample.test from matching example.test. */
export function hostedLabel(handle: string, domain: string): string | null {
  const suffix = domain.startsWith(".") ? domain : `.${domain}`;
  return handle.endsWith(suffix) ? handle.slice(0, -suffix.length) : null;
}

/** Whether the handle lies under any hosted domain, whatever its label. */
export function isUnderHostedDomain(
  handle: string,
  domains: readonly string[],
): boolean {
  return domains.some((domain) => hostedLabel(handle, domain) !== null);
}

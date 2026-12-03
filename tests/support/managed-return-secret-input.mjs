// Test-only secret-safe input helper for maintainers exercising recovery.
export async function fillManagedReturnSecret(locator, secret) {
  await locator.evaluate((input, value) => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, secret);
}

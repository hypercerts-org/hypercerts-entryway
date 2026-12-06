// Test-only browser observation; the controller separately proves the PLC cut.
export async function observeManagedReturnDisconnect(page, issuer, submit) {
  const requestPromise = page.waitForRequest(
    (request) =>
      new URL(request.url()).origin === new URL(issuer).origin &&
      new URL(request.url()).pathname === "/account/migration-confirm" &&
      request.method() === "POST",
    { timeout: 180000 },
  );
  await submit();
  const request = await requestPromise;
  const response = await request.response();
  if (response === null) {
    if (!request.failure())
      throw new Error("ManagedReturnMissingFailureEvidence");
    return "transport-failure";
  }
  if (response.status() === 502) {
    const headers = response.headers();
    if (
      headers["x-entryway-test-gateway-error"] === "1" &&
      !("x-request-id" in headers)
    )
      return "gateway-502";
  }
  throw new Error(`ManagedReturnUnexpectedResponse:${response.status()}`);
}

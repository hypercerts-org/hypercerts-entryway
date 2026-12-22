// Test-only observation of the managed-return request the browser session
// sends to XRPC `createAccount`; the controller separately proves the PLC cut.
// `confirm` sends that request and resolves with its Playwright response or
// rejects when the connection is lost.
export async function observeManagedReturnDisconnect(confirm) {
  let response;
  try {
    response = await confirm();
  } catch {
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

import assert from "node:assert/strict";
import test from "node:test";
import { observeManagedReturnDisconnect } from "./managed-return-browser-cut.mjs";

test("cut observer accepts a lost connection", async () => {
  const outcome = await observeManagedReturnDisconnect(async () => {
    throw new Error("socket hang up");
  });
  assert.equal(outcome, "transport-failure");
});

test("cut observer accepts a gateway 502 that no application produced", async () => {
  const outcome = await observeManagedReturnDisconnect(async () => ({
    status: () => 502,
    headers: () => ({ "x-entryway-test-gateway-error": "1" }),
  }));
  assert.equal(outcome, "gateway-502");
});

for (const status of [200, 400, 409, 503]) {
  test(`cut observer rejects non-502 response ${status}`, async () => {
    await assert.rejects(
      observeManagedReturnDisconnect(async () => ({ status: () => status })),
      { message: `ManagedReturnUnexpectedResponse:${status}` },
    );
  });
}

test("same-origin upstream 502 is not a gateway failure", async () => {
  for (const headers of [
    { "x-request-id": "app-request" },
    { "x-request-id": "app-request", "x-entryway-test-gateway-error": "1" },
    {},
  ]) {
    await assert.rejects(
      observeManagedReturnDisconnect(async () => ({
        status: () => 502,
        headers: () => headers,
      })),
      { message: "ManagedReturnUnexpectedResponse:502" },
    );
  }
});

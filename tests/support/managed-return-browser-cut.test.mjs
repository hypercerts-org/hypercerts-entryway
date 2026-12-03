import assert from "node:assert/strict";
import test from "node:test";
import { observeManagedReturnDisconnect } from "./managed-return-browser-cut.mjs";

for (const mode of ["failure", "gateway"]) {
  for (const order of ["before-submit-returns", "after-submit-returns"]) {
    test(`cut observer accepts ${mode} ${order}`, async () => {
      let registered = false;
      let resolveRequest;
      const page = {
        waitForRequest(predicate) {
          registered = true;
          return new Promise((resolve) => {
            resolveRequest = (request) => {
              assert.equal(predicate(request), true);
              resolve(request);
            };
          });
        },
      };
      const request = {
        url: () => "https://entryway.example/account/migration-confirm",
        method: () => "POST",
        response: async () =>
          mode === "failure"
            ? null
            : {
                status: () => 502,
                headers: () => ({ "x-entryway-test-gateway-error": "1" }),
              },
        failure: () =>
          mode === "failure" ? { errorText: "connection closed" } : null,
      };
      const outcome = await observeManagedReturnDisconnect(
        page,
        "https://entryway.example",
        async () => {
          assert.equal(registered, true);
          if (order === "before-submit-returns") resolveRequest(request);
          else setImmediate(() => resolveRequest(request));
        },
      );
      assert.equal(
        outcome,
        mode === "failure" ? "transport-failure" : "gateway-502",
      );
    });
  }
}
for (const status of [200, 400, 409, 503]) {
  test(`cut observer rejects non-502 response ${status}`, async () => {
    const request = {
      url: () => "https://entryway.example/account/migration-confirm",
      method: () => "POST",
      response: async () => ({ status: () => status }),
    };
    await assert.rejects(
      observeManagedReturnDisconnect(
        { waitForRequest: async () => request },
        "https://entryway.example",
        async () => {},
      ),
      { message: `ManagedReturnUnexpectedResponse:${status}` },
    );
  });
}

test("cut observer ignores foreign origins and unrelated methods", async () => {
  const request = {
    url: () => "https://entryway.example/account/migration-confirm",
    method: () => "POST",
    response: async () => ({
      status: () => 502,
      headers: () => ({ "x-entryway-test-gateway-error": "1" }),
    }),
  };
  const page = {
    waitForRequest: async (predicate) => {
      assert.equal(
        predicate({
          ...request,
          url: () => "https://foreign.example/account/migration-confirm",
        }),
        false,
      );
      assert.equal(predicate({ ...request, method: () => "GET" }), false);
      return request;
    },
  };
  assert.equal(
    await observeManagedReturnDisconnect(
      page,
      "https://entryway.example",
      async () => {},
    ),
    "gateway-502",
  );
});

test("same-origin upstream 502 is not a gateway failure", async () => {
  for (const headers of [
    { "x-request-id": "app-request" },
    { "x-request-id": "app-request", "x-entryway-test-gateway-error": "1" },
    {},
  ]) {
    const request = {
      response: async () => ({ status: () => 502, headers: () => headers }),
    };
    await assert.rejects(
      observeManagedReturnDisconnect(
        { waitForRequest: async () => request },
        "https://entryway.example",
        async () => {},
      ),
      { message: "ManagedReturnUnexpectedResponse:502" },
    );
  }
});

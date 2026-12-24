import assert from "node:assert/strict";
import { test } from "node:test";
import { mountAccountSettingsXrpc } from "./xrpc-routes.mjs";

function mounted({ currentRetainedKey = "did:key:former" } = {}) {
  const handlers = new Map();
  const statusCalls = [];
  const revoked = [];
  mountAccountSettingsXrpc({
    accounts: {
      setStatus: async (did, status, options) => {
        if (options?.confirm && !(await options.confirm()))
          throw Object.assign(new Error("stale"), { error: "InvalidToken" });
        statusCalls.push({ did, status, deleteAfter: options?.deleteAfter });
      },
      retainedSourceSigningKey: async () => {
        if (currentRetainedKey instanceof Error) throw currentRetainedKey;
        return currentRetainedKey;
      },
    },
    security: {
      revokeAccount: async (did, options) => revoked.push({ did, ...options }),
    },
    protocolOperations: {},
    config: { issuer: "https://entryway.example" },
    route() {},
    authenticatedRoute(_verb, name, fn) {
      handlers.set(name, fn);
    },
    adminCaller() {},
  });
  return {
    deactivate: handlers.get("server.deactivateAccount"),
    statusCalls,
    revoked,
  };
}

const account = { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" };
const past = "2000-01-01T00:00:00.000Z";

test("no credential schedules a deletion through deactivateAccount", async () => {
  const future = "2999-01-01T00:00:00.000Z";
  for (const auth of [
    { service: true, retainedSource: "did:key:former" },
    { service: true },
    // A main-password session and an OAuth token carry no marker.
    {},
    { scope: "account:status" },
  ])
    for (const deleteAfter of [past, future]) {
      const { deactivate, statusCalls, revoked } = mounted();
      const expectedMessage =
        'Deletion is scheduled in account settings, with a code sent by email. Sign in at https://entryway.example/account and open Account, then "Account status and deletion". To deactivate only, leave out deleteAfter';
      await assert.rejects(
        deactivate({ auth, body: { deleteAfter } }, account),
        (error) =>
          error.status === 400 &&
          error.error === "InvalidRequest" &&
          error.message === expectedMessage,
      );
      assert.deepEqual(statusCalls, []);
      assert.deepEqual(revoked, []);

      await deactivate({ auth, body: {} }, account);
      assert.deepEqual(statusCalls, [
        { did: account.did, status: "deactivated", deleteAfter: undefined },
      ]);
      assert.deepEqual(revoked, [
        { did: account.did, preserveBrowserSessions: true },
      ]);
    }
});

test("a retained-source deactivation is refused when the former key stopped applying before the write", async () => {
  for (const currentRetainedKey of [
    null,
    "did:key:other",
    new Error("directory unreachable"),
  ]) {
    const { deactivate, statusCalls, revoked } = mounted({
      currentRetainedKey,
    });
    await assert.rejects(
      deactivate(
        { auth: { retainedSource: "did:key:former" }, body: {} },
        account,
      ),
      { error: "InvalidToken" },
    );
    assert.deepEqual(statusCalls, []);
    assert.deepEqual(revoked, []);
  }
});

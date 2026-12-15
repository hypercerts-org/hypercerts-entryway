import assert from "node:assert/strict";
import { test } from "node:test";
import { mountAccountSettingsXrpc } from "./xrpc-routes.mjs";

function mounted() {
  const handlers = new Map();
  const statusCalls = [];
  const revoked = [];
  mountAccountSettingsXrpc({
    accounts: {
      setStatus: async (did, status, options) =>
        statusCalls.push({ did, status, deleteAfter: options?.deleteAfter }),
    },
    security: { revokeAccount: async (did) => revoked.push(did) },
    protocolOperations: {},
    route() {},
    authenticatedRoute(_verb, name, fn) {
      handlers.set(name, fn);
    },
    admin() {},
  });
  return {
    deactivate: handlers.get("server.deactivateAccount"),
    statusCalls,
    revoked,
  };
}

const account = { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" };
const past = "2000-01-01T00:00:00.000Z";

test("a retained source deactivates without ever scheduling deletion", async () => {
  const { deactivate, statusCalls, revoked } = mounted();
  await assert.rejects(
    deactivate(
      { auth: { retainedSource: true }, body: { deleteAfter: past } },
      account,
    ),
    { status: 400, error: "InvalidRequest" },
  );
  assert.deepEqual(statusCalls, []);
  assert.deepEqual(revoked, []);

  await deactivate({ auth: { retainedSource: true }, body: {} }, account);
  assert.deepEqual(statusCalls, [
    { did: account.did, status: "deactivated", deleteAfter: undefined },
  ]);
  assert.deepEqual(revoked, [account.did]);
});

test("an account's own credential may still schedule deletion on deactivation", async () => {
  const { deactivate, statusCalls } = mounted();
  await deactivate({ auth: {}, body: { deleteAfter: past } }, account);
  assert.deepEqual(statusCalls, [
    { did: account.did, status: "deactivated", deleteAfter: past },
  ]);
});

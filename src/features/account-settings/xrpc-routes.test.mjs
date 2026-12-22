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

test("a deactivation from outside the fleet never schedules deletion", async () => {
  for (const auth of [
    { retainedSource: "did:key:former", outsideFleet: true },
    { outsideFleet: true },
  ]) {
    const { deactivate, statusCalls, revoked } = mounted();
    await assert.rejects(
      deactivate({ auth, body: { deleteAfter: past } }, account),
      { status: 400, error: "InvalidRequest" },
    );
    assert.deepEqual(statusCalls, []);
    assert.deepEqual(revoked, []);

    await deactivate({ auth, body: {} }, account);
    assert.deepEqual(statusCalls, [
      { did: account.did, status: "deactivated", deleteAfter: undefined },
    ]);
    assert.deepEqual(revoked, [account.did]);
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

test("an account's own credential may still schedule deletion on deactivation", async () => {
  const { deactivate, statusCalls } = mounted();
  await deactivate({ auth: {}, body: { deleteAfter: past } }, account);
  assert.deepEqual(statusCalls, [
    { did: account.did, status: "deactivated", deleteAfter: past },
  ]);
});

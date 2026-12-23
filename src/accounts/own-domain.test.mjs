import assert from "node:assert/strict";
import test from "node:test";
import { domainNamesDid } from "../../dist/src/accounts/own-domain.js";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const answering = (found) => ({ resolve: async () => found });

test("a domain names the DID its record holds and no other", async () => {
  assert.equal(await domainNamesDid("a.test", did, answering(did)), true);
  assert.equal(
    await domainNamesDid(
      "a.test",
      did,
      answering("did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"),
    ),
    false,
  );
  assert.equal(
    await domainNamesDid("a.test", did, answering(undefined)),
    false,
  );
});

test("a lookup that never ends counts as no record", async () => {
  const silent = { resolve: () => new Promise(() => {}) };
  const started = Date.now();
  assert.equal(await domainNamesDid("a.test", did, silent, 20), false);
  assert.ok(Date.now() - started < 2_000);
});

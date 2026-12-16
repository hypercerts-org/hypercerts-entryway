import assert from "node:assert/strict";
import test from "node:test";
import { trustedClientIds } from "../../../dist/src/features/oauth-authorization/trusted-clients.mjs";

const clientUrl = "https://client.example.test";

test("without an explicit list the trusted client is the one served from clientUrl", () => {
  assert.deepEqual(trustedClientIds({ clientUrl }), [
    "https://client.example.test/client-metadata.json",
  ]);
});

test("an explicit list is returned as it is, including an empty one", () => {
  const list = ["https://other.example.test/client-metadata.json"];
  assert.equal(trustedClientIds({ clientUrl, trustedClientIds: list }), list);
  assert.deepEqual(trustedClientIds({ clientUrl, trustedClientIds: [] }), []);
});

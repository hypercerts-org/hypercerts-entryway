import assert from "node:assert/strict";
import test from "node:test";
import { ensureValidHandle } from "@atproto/syntax";
import {
  DEFAULT_HANDLE_MODE,
  generateRandomHandleLocalPart,
  isHandleMode,
  resolveHandleMode,
} from "../../dist/src/accounts/handle-mode.js";

test("the first valid source wins: query, then client metadata, then Admin default", () => {
  assert.equal(
    resolveHandleMode({
      queryParam: "random",
      clientMetadataMode: "picker",
      configDefault: "picker-with-random",
    }),
    "random",
  );
  assert.equal(
    resolveHandleMode({
      clientMetadataMode: "picker",
      configDefault: "random",
    }),
    "picker",
  );
  assert.equal(resolveHandleMode({ configDefault: "random" }), "random");
  assert.equal(resolveHandleMode({}), "picker-with-random");
});

test("unknown, differently cased and non-string values fall through", () => {
  assert.equal(
    resolveHandleMode({
      queryParam: "Picker",
      clientMetadataMode: 3,
      configDefault: "random",
    }),
    "random",
  );
  assert.equal(
    resolveHandleMode({
      queryParam: ["random"],
      clientMetadataMode: "",
      configDefault: { mode: "picker" },
    }),
    DEFAULT_HANDLE_MODE,
  );
});

test("isHandleMode accepts only the three exact mode names", () => {
  for (const mode of ["picker", "random", "picker-with-random"])
    assert.equal(isHandleMode(mode), true);
  for (const value of ["", "PICKER", "random ", null, undefined, 1, {}])
    assert.equal(isHandleMode(value), false);
});

test("generated labels are valid hosted handles and differ between calls", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const label = generateRandomHandleLocalPart("entryway.example.test");
    assert.match(label, /^[a-z][a-z0-9]{11,15}$/);
    ensureValidHandle(`${label}.entryway.example.test`);
    seen.add(label);
  }
  assert.equal(seen.size, 200);
});

test("a leading dot on the handle domain is ignored and an unusable domain throws", () => {
  const label = generateRandomHandleLocalPart(".entryway.example.test");
  ensureValidHandle(`${label}.entryway.example.test`);
  const coded = {
    code: "InvalidHandleDomain",
    error: "InvalidHandleDomain",
    status: 500,
  };
  assert.throws(() => generateRandomHandleLocalPart("not a domain"), coded);
  assert.throws(
    () =>
      generateRandomHandleLocalPart(Array(4).fill("a".repeat(63)).join(".")),
    coded,
  );
});

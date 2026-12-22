import assert from "node:assert/strict";
import test from "node:test";
import {
  isHandleDomains,
  parseHandleDomains,
  removedHandleDomains,
  resolveHandleDomains,
} from "../../dist/src/accounts/handle-domains.js";
import { validateHostedHandle } from "../../dist/src/accounts/input-schema.js";

test("handle domain lists accept nested lowercase domains", () => {
  assert.equal(isHandleDomains([".users.example.org"]), true);
  assert.equal(isHandleDomains([".example.org", ".users.example.org"]), true);
});

test("handle domain lists refuse malformed, duplicate and oversized input", () => {
  for (const value of [
    [],
    ".users.example.org",
    ["users.example.org"],
    [".Users.example.org"],
    [".org"],
    [".bad_label.org"],
    [".users.localhost"],
    [".a.example.org", ".a.example.org"],
    Array.from({ length: 21 }, (_, index) => `.d${index}.example.org`),
  ])
    assert.equal(isHandleDomains(value), false, JSON.stringify(value));
});

test("administrator text is normalized to lowercase dotted domains", () => {
  assert.deepEqual(parseHandleDomains("Users.example.org, .b.example.org\n"), [
    ".users.example.org",
    ".b.example.org",
  ]);
});

test("an invalid stored value falls back to the configured list", () => {
  const configured = [".certified.test"];
  assert.deepEqual(resolveHandleDomains(["bad"], configured), configured);
  assert.deepEqual(resolveHandleDomains(undefined, configured), configured);
  assert.deepEqual(resolveHandleDomains([".a.example.org"], configured), [
    ".a.example.org",
  ]);
});

test("a handle under a nested domain is hosted by whichever domain fits its label", () => {
  const domains = [".example.org", ".users.example.org"];
  validateHostedHandle("bob.users.example.org", domains);
  assert.throws(() => validateHostedHandle("a.b.users.example.org", domains));
});

test("removed domains are those the new list drops, compared with a leading dot", () => {
  assert.deepEqual(
    removedHandleDomains(
      [".a.example.org", ".b.example.org"],
      [".b.example.org"],
    ),
    [".a.example.org"],
  );
  // The environment value may omit the dot.
  assert.deepEqual(
    removedHandleDomains(["users.example.org"], [".users.example.org"]),
    [],
  );
  assert.deepEqual(
    removedHandleDomains(
      [".a.example.org"],
      ["a.example.org", ".c.example.org"],
    ),
    [],
  );
  // Reordering and adding remove nothing.
  assert.deepEqual(
    removedHandleDomains(
      [".a.example.org", ".b.example.org"],
      [".b.example.org", ".a.example.org", ".c.example.org"],
    ),
    [],
  );
});

test("handle validation reads the domain list once for the hosted and reserved checks", async () => {
  const { createAccountPrimitives } =
    await import("../../dist/src/accounts/primitives.mjs");
  // The list changes between reads; a second read would miss the reservation.
  const lists = [[".old.test"], [".new.test"]];
  let reads = 0;
  const primitives = createAccountPrimitives({
    config: {},
    storage: {
      getHandleClaim: async () => null,
      getByHandle: async () => null,
    },
    handleDomains: async () => lists[Math.min(reads++, lists.length - 1)],
    reservedHandles: async () => ["admin"],
  });
  await assert.rejects(primitives.validateHandle("admin.old.test", undefined), {
    error: "HandleNotAvailable",
  });
  assert.equal(reads, 1);
  reads = 1;
  await assert.rejects(primitives.validateHandle("admin.new.test", undefined), {
    error: "HandleNotAvailable",
  });
  assert.equal(reads, 2);
});

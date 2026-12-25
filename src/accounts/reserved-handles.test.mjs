import assert from "node:assert/strict";
import test from "node:test";
import { validateHostedHandle } from "../../dist/src/accounts/input-schema.js";
import {
  DEFAULT_RESERVED_HANDLES,
  MAX_RESERVED_HANDLES,
  isReservedHandle,
  isReservedHandles,
  parseReservedHandles,
  resolveReservedHandles,
} from "../../dist/src/accounts/reserved-handles.js";

test("a reserved list is up to 500 distinct lowercase labels, and empty is valid", () => {
  assert.equal(isReservedHandles([]), true);
  assert.equal(isReservedHandles(["admin", "a-b", "x9"]), true);
  assert.equal(
    isReservedHandles(Array.from({ length: 500 }, (_, i) => `n${i}`)),
    true,
  );
  for (const bad of [
    "admin",
    ["Admin"],
    ["a.b"],
    ["-a"],
    ["a-"],
    [""],
    [1],
    ["admin", "admin"],
    Array.from({ length: MAX_RESERVED_HANDLES + 1 }, (_, i) => `n${i}`),
  ])
    assert.equal(isReservedHandles(bad), false, JSON.stringify(bad));
});

test("a stored list replaces the default and an unusable one falls back to it", () => {
  assert.deepEqual(resolveReservedHandles(undefined), DEFAULT_RESERVED_HANDLES);
  assert.deepEqual(resolveReservedHandles(["Bad"]), DEFAULT_RESERVED_HANDLES);
  assert.deepEqual(resolveReservedHandles(["billing"]), ["billing"]);
  assert.deepEqual(resolveReservedHandles([]), []);
  assert.equal(isReservedHandles([...DEFAULT_RESERVED_HANDLES]), true);
  for (const label of DEFAULT_RESERVED_HANDLES)
    validateHostedHandle(`${label}.example.org`, [".example.org"]);
  assert.deepEqual(
    [...DEFAULT_RESERVED_HANDLES],
    [
      "admin",
      "api",
      "app",
      "auth",
      "autoconfig",
      "autodiscover",
      "bounce",
      "dns",
      "entryway",
      "ftp",
      "imap",
      "login",
      "mail",
      "mx1",
      "mx2",
      "ns1",
      "ns2",
      "oauth",
      "pds",
      "pop",
      "send",
      "smtp",
      "status",
      "support",
      "www",
      "xrpc",
    ],
  );
  assert.equal(
    isReservedHandle("bounce.hypercerts.cloud", DEFAULT_RESERVED_HANDLES, [
      ".hypercerts.cloud",
    ]),
    true,
  );
  assert.equal(
    isReservedHandle("bouncer.hypercerts.cloud", DEFAULT_RESERVED_HANDLES, [
      ".hypercerts.cloud",
    ]),
    false,
  );
  assert.equal(
    isReservedHandle("bounce.example.org", DEFAULT_RESERVED_HANDLES, [
      ".hypercerts.cloud",
    ]),
    false,
  );
});

test("administrator text becomes lowercase labels without repeats", () => {
  assert.deepEqual(parseReservedHandles(" Admin, auth\nADMIN  support "), [
    "admin",
    "auth",
    "support",
  ]);
  assert.deepEqual(parseReservedHandles("  "), []);
});

test("a label is reserved only directly under a hosted domain", () => {
  const reserved = ["admin"];
  const domains = [".example.org"];
  assert.equal(isReservedHandle("admin.example.org", reserved, domains), true);
  assert.equal(isReservedHandle("Admin.Example.org", reserved, domains), true);
  assert.equal(isReservedHandle("admin.alice.net", reserved, domains), false);
  assert.equal(
    isReservedHandle("admins.example.org", reserved, domains),
    false,
  );
  assert.equal(
    isReservedHandle("a.admin.example.org", reserved, domains),
    false,
  );
  assert.equal(isReservedHandle("admin.example.org", [], domains), false);
  const nested = [".users.example.org", ".example.org"];
  assert.equal(
    isReservedHandle("admin.users.example.org", reserved, nested),
    true,
  );
  assert.equal(isReservedHandle("admin.example.org", reserved, nested), true);
  assert.equal(
    isReservedHandle("admin.example.org", reserved, ["example.org"]),
    true,
  );
});

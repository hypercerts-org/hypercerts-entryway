import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import https from "node:https";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPdsRegistryTargets } from "../../dist/src/pds/registry-targets.mjs";

test("target policy accepts only canonical HTTPS origins and explicit IP addresses", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "entryway-targets-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "targets.json");
  assert.equal(await loadPdsRegistryTargets(undefined), undefined);
  const write = (value) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await write({ "https://pds.example": ["192.0.2.1", "2001:db8::1"] });
  assert.deepEqual(
    [...(await loadPdsRegistryTargets(file))],
    [["https://pds.example", ["192.0.2.1", "2001:db8::1"]]],
  );
  for (const value of [
    { "http://pds.example": ["192.0.2.1"] },
    { "https://pds.example/path": ["192.0.2.1"] },
    { "https://pds.example": ["pds.example"] },
    { "https://pds.example": [] },
    { "https://192.0.2.1": ["192.0.2.2"] },
  ]) {
    await write(value);
    await assert.rejects(
      loadPdsRegistryTargets(file),
      (error) => error.message === "InvalidPdsRegistryTargets",
    );
  }
});

test("startup verifier snapshot isolates later address and CA mutations", async () => {
  const { snapshotPdsRegistryVerifier, pdsVerifierPolicy } =
    await import("../../dist/src/pds/registry-targets.mjs");
  const revision = {
    publicUrl: "https://pds.example",
    internalUrl: "https://pds.example",
  };
  const source = {
    targets: new Map([["https://pds.example", ["192.0.2.1"]]]),
    ca: Buffer.from("initial CA"),
  };
  const pinned = snapshotPdsRegistryVerifier(source);
  const fingerprint = pdsVerifierPolicy(revision, pinned);
  source.targets.get("https://pds.example").push("192.0.2.2");
  source.ca.fill(0);
  pinned.ca.fill(0);
  assert.deepEqual(pinned.targets.get("https://pds.example"), ["192.0.2.1"]);
  assert.equal(pdsVerifierPolicy(revision, pinned), fingerprint);
  assert.equal(snapshotPdsRegistryVerifier(pinned), pinned);
});

test("stock qualification rejects a path endpoint before making requests", async () => {
  const { checkPdsOutbound } =
    await import("../../dist/src/pds/registry-check.mjs");
  const result = await checkPdsOutbound(
    {
      publicUrl: "https://pds.example/path",
      internalUrl: "https://pds.example/",
      serviceDid: "did:web:pds.example",
      stagedIncomingMigration: false,
    },
    "https://issuer.example",
    "unused",
    undefined,
  );
  assert.equal(result.reason, "unsupported-stock-endpoint");
  assert.equal(result.adminAttempted, false);
});

test("registry discovery retains the exact staged resource path", async () => {
  const { registryProtectedResource } =
    await import("../../dist/src/pds/registry-resource.js");
  const { mountAssociatedResourceMetadata } =
    await import("../../dist/src/features/oauth-authorization/provider.mjs");
  const stagedUrl = "https://staged.example/qualified/resource";
  assert.equal(registryProtectedResource(stagedUrl, true), stagedUrl);
  assert.equal(
    registryProtectedResource("https://staged.example/", true),
    "https://staged.example",
  );
  assert.equal(
    registryProtectedResource("https://stock.example/", false),
    "https://stock.example",
  );
  let handler;
  mountAssociatedResourceMetadata(
    { get: (_path, callback) => (handler = callback) },
    { metadata: {} },
    {
      associatedPds: async () => [
        { protectedResource: registryProtectedResource(stagedUrl, true) },
      ],
    },
  );
  let body;
  await handler(
    {},
    {
      set() {},
      json(value) {
        body = value;
      },
    },
    (error) => {
      throw error;
    },
  );
  assert.deepEqual(body.protected_resources, [stagedUrl]);
});

test("a staged root-URL host passes with its origin as the protected resource", async (t) => {
  const { checkPdsOutbound } =
    await import("../../dist/src/pds/registry-check.mjs");
  const requested = [];
  t.mock.method(https, "request", (url, _options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      const path = new URL(url).pathname;
      requested.push(path);
      const response = new EventEmitter();
      response.statusCode = 200;
      response.destroy = () => {};
      onResponse(response);
      const body = path.endsWith("describeServer")
        ? { did: "did:web:staged.example" }
        : path.endsWith("oauth-protected-resource")
          ? {
              resource: "https://staged.example",
              authorization_servers: ["https://issuer.example"],
            }
          : { infos: [] };
      response.emit("data", Buffer.from(JSON.stringify(body)));
      response.emit("end");
    };
    return request;
  });
  const result = await checkPdsOutbound(
    {
      publicUrl: "https://staged.example/",
      internalUrl: "https://staged.example/",
      serviceDid: "did:web:staged.example",
      stagedIncomingMigration: true,
    },
    "https://issuer.example",
    "unused",
    {
      targets: new Map([["https://staged.example", ["192.0.2.1"]]]),
      ca: Buffer.alloc(0),
    },
  );
  assert.equal(result.publicMetadataOk, true);
  assert.equal(result.internalMetadataOk, true);
  assert.equal(result.reason, "ok");
  assert.ok(
    requested.some((path) => path.endsWith("oauth-protected-resource")),
  );
});

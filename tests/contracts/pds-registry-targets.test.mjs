import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import https from "node:https";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPdsRegistryTargets } from "../../dist/src/pds/registry-targets.mjs";
import { registryPdsFetch } from "../../dist/src/pds/registry-transport.mjs";
import { getPdsJson } from "../../dist/src/pds/registry-http.mjs";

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

test("verifier snapshot fingerprint follows targets and CA and holds no input", async () => {
  const { snapshotPdsRegistryVerifier } =
    await import("../../dist/src/pds/registry-targets.mjs");
  const build = (entries, ca = "FIXTURE-CA-ZZ one") =>
    snapshotPdsRegistryVerifier({
      targets: new Map(entries),
      ca: Buffer.from(ca),
    }).fingerprint;
  const a = ["https://a.example", ["192.0.2.1", "192.0.2.2"]];
  const b = ["https://b.example", ["198.51.100.7"]];
  const base = build([a, b]);
  assert.deepEqual(build([b, a]), base);
  assert.equal(
    base.caDigest,
    createHash("sha256").update("FIXTURE-CA-ZZ one").digest("hex"),
  );
  assert.equal(base.origins, 2);
  const address = build([[a[0], ["192.0.2.1", "192.0.2.3"]], b]);
  assert.notEqual(address.targetsDigest, base.targetsDigest);
  assert.notEqual(address.digest, base.digest);
  assert.equal(address.caDigest, base.caDigest);
  const swapped = build([[a[0], ["192.0.2.2", "192.0.2.1"]], b]);
  assert.notEqual(swapped.targetsDigest, base.targetsDigest);
  const ca = build([a, b], "FIXTURE-CA-ZZ two");
  assert.notEqual(ca.caDigest, base.caDigest);
  assert.notEqual(ca.digest, base.digest);
  assert.equal(ca.targetsDigest, base.targetsDigest);
  const text = JSON.stringify(base);
  for (const leaked of [
    "192.0.2.1",
    "192.0.2.2",
    "198.51.100.7",
    "FIXTURE-CA-ZZ",
  ])
    assert.ok(!text.includes(leaked));
});

test("verifier policy ignores the CA bytes but follows the target addresses", async () => {
  const { pdsVerifierPolicy } =
    await import("../../dist/src/pds/registry-targets.mjs");
  const revision = {
    publicUrl: "https://pds.example",
    internalUrl: "https://pds.example",
  };
  const policy = (addresses, ca) =>
    pdsVerifierPolicy(revision, {
      targets: new Map([["https://pds.example", addresses]]),
      ca: Buffer.from(ca),
    });
  const base = policy(["192.0.2.1"], "CA one");
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(policy(["192.0.2.1"], "CA two"), base);
  assert.notEqual(policy(["192.0.2.2"], "CA one"), base);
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

test("the stock check reports the first failure and stops before the admin read", async (t) => {
  const { checkPdsOutbound } =
    await import("../../dist/src/pds/registry-check.mjs");
  const issuer = "https://issuer.example";
  const good = {
    describe: { did: "did:web:pds.example" },
    metadata: {
      resource: "https://pds.example",
      authorization_servers: [issuer],
    },
    admin: { infos: [] },
  };
  let served = good;
  const requested = [];
  t.mock.method(https, "request", (url, _options, onResponse) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      const { hostname, pathname } = new URL(url);
      requested.push(`${hostname}${pathname}`);
      const kind = pathname.endsWith("describeServer")
        ? "describe"
        : pathname.endsWith("oauth-protected-resource")
          ? "metadata"
          : "admin";
      const reply = served[kind];
      const response = new EventEmitter();
      response.statusCode = reply.status ?? 200;
      response.destroy = () => {};
      onResponse(response);
      response.emit("data", Buffer.from(reply.raw ?? JSON.stringify(reply)));
      response.emit("end");
    };
    return request;
  });
  const verifier = {
    targets: new Map([
      ["https://pds.example", ["192.0.2.1"]],
      ["https://internal.example", ["192.0.2.2"]],
    ]),
    ca: Buffer.alloc(0),
  };
  const revision = {
    publicUrl: "https://pds.example",
    internalUrl: "https://internal.example",
    serviceDid: "did:web:pds.example",
    stagedIncomingMigration: false,
  };
  const run = async (override) => {
    served = { ...good, ...override };
    requested.length = 0;
    return checkPdsOutbound(revision, issuer, "secret", verifier);
  };
  const ok = await run({});
  assert.deepEqual(ok, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  assert.deepEqual(requested, [
    "pds.example/xrpc/com.atproto.server.describeServer",
    "pds.example/.well-known/oauth-protected-resource",
    "internal.example/xrpc/com.atproto.server.describeServer",
    "internal.example/.well-known/oauth-protected-resource",
    "internal.example/xrpc/com.atproto.admin.getAccountInfos",
  ]);
  const wrongDid = { did: "did:web:other.example" };
  const wrongResource = { ...good.metadata, resource: "https://other.example" };
  const cases = [
    [{ describe: wrongDid }, "did-mismatch", false],
    [{ describe: { raw: "null" } }, "did-mismatch", false],
    [{ describe: { status: 500 } }, "unexpected-status", false],
    [{ metadata: wrongResource }, "metadata-mismatch", false],
    [
      {
        metadata: {
          ...good.metadata,
          authorization_servers: [issuer, issuer],
        },
      },
      "metadata-mismatch",
      false,
    ],
    [
      {
        metadata: { ...good.metadata, authorization_servers: [`${issuer}x`] },
      },
      "metadata-mismatch",
      false,
    ],
    [{ metadata: { raw: "null" } }, "metadata-mismatch", false],
    [{ metadata: { status: 404 } }, "unexpected-status", false],
    [{ describe: wrongDid, metadata: wrongResource }, "did-mismatch", false],
    [{ admin: { status: 401 } }, "admin-rejected", true],
    [{ admin: { status: 403 } }, "admin-rejected", true],
    [{ admin: { status: 500 } }, "unexpected-status", true],
    [{ admin: { raw: "{}" } }, "invalid-response", true],
    [{ admin: { raw: "null" } }, "invalid-response", true],
  ];
  for (const [override, reason, adminAttempted] of cases) {
    const result = await run(override);
    assert.equal(result.reason, reason, JSON.stringify(override));
    assert.equal(result.adminAttempted, adminAttempted);
    assert.equal(result.adminOk, false);
    assert.equal(
      requested.some((entry) => entry.endsWith("getAccountInfos")),
      adminAttempted,
    );
  }
});

test("registryPdsFetch preserves multi-value headers on HEAD regardless of method case", async (t) => {
  const verifier = {
    targets: new Map([["https://pds.example", ["192.0.2.1"]]]),
    ca: Buffer.from("ca"),
  };
  t.mock.method(https, "request", (_url, _opts, onResponse) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = { "set-cookie": ["a=1", "b=2"] };
      res.resume = () => {};
      res.destroy = () => {};
      onResponse(res);
    };
    return req;
  });
  for (const method of ["HEAD", "head"]) {
    const res = await registryPdsFetch(
      "https://pds.example/xrpc/foo",
      { method },
      verifier,
      1024,
    );
    assert.deepEqual(res.headers.getSetCookie(), ["a=1", "b=2"]);
  }
});

test("getPdsJson rejects userinfo URLs, missing CA, and invalid origins", async () => {
  const verifier = {
    targets: new Map([["https://pds.example", ["192.0.2.1"]]]),
    ca: Buffer.from("ca"),
  };
  assert.deepEqual(
    await getPdsJson(
      "https://user:pass@pds.example",
      "/xrpc/_health",
      verifier,
    ),
    { reason: "target-not-allowed" },
  );
  assert.deepEqual(await getPdsJson("not-a-url", "/xrpc/_health", verifier), {
    reason: "target-not-allowed",
  });
  assert.deepEqual(
    await getPdsJson("https://pds.example", "/xrpc/_health", {
      targets: verifier.targets,
      ca: undefined,
    }),
    { reason: "target-not-allowed" },
  );
});

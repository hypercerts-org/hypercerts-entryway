import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import test, { mock } from "node:test";
import { MemoryStore } from "express-rate-limit";
import express from "express";
import { exportJWK, generateKeyPair } from "jose";
import { openTestDatabase } from "../support/database-fixture.mjs";
import {
  createOAuth,
  createOAuthRateLimits,
  createPushedRequestAddressLimit,
} from "../../dist/src/features/oauth-authorization/provider.mjs";

const POLICY = "pushed-authorization-request";

async function start(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const { privateKey } = await generateKeyPair("ES256K", { extractable: true });
  const config = {
    issuer: "https://entryway.atmosbox.test",
    serviceDid: "did:web:entryway.atmosbox.test",
    clientUrl: "https://client.atmosbox.test",
    jwtJwk: { ...(await exportJWK(privateKey)), alg: "ES256K" },
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    handleDomains: [".entryway.atmosbox.test"],
  };
  const storage = { listByEmail: async () => [], getByDid: async () => null };
  const accounts = {
    get: async () => null,
    associatedPds: async () => [],
    storage,
  };
  const app = express();
  app.set("trust proxy", 1);
  mock.method(console, "error", () => {});
  t.after(() => mock.restoreAll());
  await createOAuth({
    app,
    db,
    config,
    accounts,
    accountAccess: {},
    mail: { send: async () => {} },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const par = (address) =>
    fetch(`${base}/oauth/par`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": address,
      },
      body: JSON.stringify({
        client_id: "http://localhost",
        redirect_uri: "http://127.0.0.1/",
        response_type: "code",
        scope: "atproto",
        code_challenge: createHash("sha256")
          .update(randomBytes(32))
          .digest("base64url"),
        code_challenge_method: "S256",
      }),
    });
  const parEmpty = (address) =>
    fetch(`${base}/oauth/par`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": address,
      },
      body: "{}",
    });
  return { db, par, parEmpty };
}

test("a public client gets 50 sign-in starts per address, then a 429 the app can read", async (t) => {
  const { db, par } = await start(t);
  for (let i = 0; i < 50; i++)
    assert.equal((await par("203.0.113.1")).status, 201, `request ${i + 1}`);
  const refused = await par("203.0.113.1");
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).error, "rate_limit_exceeded");
  const wait = Number(refused.headers.get("retry-after"));
  assert.ok(wait >= 1 && wait <= 300, `Retry-After ${wait}`);
  assert.equal(refused.headers.get("access-control-allow-origin"), "*");
  assert.match(
    refused.headers.get("access-control-expose-headers"),
    /retry-after/i,
  );
  assert.equal((await par("203.0.113.2")).status, 201);
  assert.equal((await db.list("oauth:requests")).length, 51);
});

const context = (clientId, address, method = "none") => ({
  kind: "client",
  deviceMetadata: { ipAddress: address },
  client: { id: clientId },
  clientAuth: { method },
});

async function manager() {
  const { RateLimitManager } =
    await import("../../node_modules/@atproto/oauth-provider/dist/rate-limit/rate-limit-manager.js");
  return new RateLimitManager({ enabled: false }, createOAuthRateLimits());
}

test("a confidential client is served up to its own limit whatever else shares its address", async () => {
  const limits = await manager();
  const backend = (id) =>
    context(`https://${id}.example/meta`, "198.51.100.1", "private_key_jwt");
  for (let i = 0; i < 3000; i++) await limits.consume(POLICY, backend("a"));
  await assert.rejects(limits.consume(POLICY, backend("a")), {
    error: "rate_limit_exceeded",
  });
  await limits.consume(POLICY, backend("b"));
});

async function addressLimited(t, limit) {
  const limits = await manager();
  const app = express();
  app.set("trust proxy", 1);
  app.use(createPushedRequestAddressLimit({ limit }));
  app.post("/oauth/par", express.json(), async (req, res) => {
    await limits.consume(POLICY, context(req.body.client_id, req.ip));
    res.status(201).json({});
  });
  app.get("/oauth/par", (_req, res) => res.json({}));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return (address, clientId = "http://localhost", method = "POST") =>
    fetch(`${base}/oauth/par`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": address,
      },
      body:
        method === "POST" ? JSON.stringify({ client_id: clientId }) : undefined,
    });
}

test("an address over its limit is refused before the provider, and refusals add no stored counters", async (t) => {
  const keys = new Set();
  const increment = MemoryStore.prototype.increment;
  mock.method(MemoryStore.prototype, "increment", function (key) {
    keys.add(key);
    return increment.call(this, key);
  });
  t.after(() => mock.restoreAll());
  const push = await addressLimited(t, 5);
  const longId = (i) =>
    `http://localhost?redirect_uri=http://127.0.0.1/${i}${"x".repeat(5000)}`;
  for (let i = 0; i < 5; i++)
    assert.equal((await push("203.0.113.9", longId(i))).status, 201);
  const stored = keys.size;
  assert.ok(stored > 0);
  for (const key of keys) assert.ok(key.length <= 64, "keys are digests");
  for (let i = 5; i < 60; i++) {
    const refused = await push("203.0.113.9", longId(i));
    assert.equal(refused.status, 429);
    if (i === 5) {
      assert.equal((await refused.json()).error, "rate_limit_exceeded");
      const wait = Number(refused.headers.get("retry-after"));
      assert.ok(wait >= 1 && wait <= 300);
      assert.equal(refused.headers.get("access-control-allow-origin"), "*");
      assert.match(
        refused.headers.get("access-control-expose-headers"),
        /retry-after/i,
      );
    }
  }
  assert.equal(keys.size, stored);
  assert.equal((await push("203.0.113.10", longId(99))).status, 201);
  // Only POST counts.
  assert.equal((await push("203.0.113.9", "x", "GET")).status, 200);
});

test("IPv6 addresses of one /56 share one count", async (t) => {
  const push = await addressLimited(t, 2);
  assert.equal((await push("2001:db8:0:1::1")).status, 201);
  assert.equal((await push("2001:db8:0:2::2")).status, 201);
  assert.equal((await push("2001:db8:0:3::3")).status, 429);
  assert.equal((await push("2001:db8:1:0::1")).status, 201);
});

test("a public client shares its 50-request limit across one IPv6 /56", async () => {
  const limits = await manager();
  const clientId = "http://localhost";
  for (let i = 0; i < 50; i++)
    await limits.consume(
      POLICY,
      context(clientId, `2001:db8:0:${i.toString(16)}::1`),
    );
  await assert.rejects(
    limits.consume(POLICY, context(clientId, "2001:db8:0:ff::99")),
    { error: "rate_limit_exceeded" },
  );
  await limits.consume(POLICY, context(clientId, "2001:db8:1:0::1"));
});

test("the real provider mount refuses the 3001st request of an address before reading it", async (t) => {
  const { parEmpty } = await start(t);
  // An empty body is invalid, so it never reaches the provider's own limits:
  // a 429 can only come from the address limit mounted in front of it.
  const statuses = new Set();
  for (let batch = 0; batch < 30; batch++)
    for (const response of await Promise.all(
      Array.from({ length: 100 }, () => parEmpty("203.0.113.50")),
    ))
      statuses.add(response.status);
  assert.deepEqual([...statuses], [400]);
  const refused = await parEmpty("203.0.113.50");
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).error, "rate_limit_exceeded");
  assert.equal((await parEmpty("203.0.113.51")).status, 400);
});

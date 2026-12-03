import assert from "node:assert/strict";
import https from "node:https";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  createManagedCreateBarrier,
  managedCreateBarrierDecision,
} from "./managed-create-barrier.mjs";
import { interceptRegistryXrpc } from "./registry-request-hook.mjs";

const origin = "https://destination.example";
const target = `${origin}/xrpc/com.atproto.server.createAccount`;
const did = "did:plc:syntheticfixture";
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("registry barrier holds only the expected create and forwards its bytes and transport options unchanged", async (t) => {
  const barrier = await createManagedCreateBarrier({ timeoutMs: 1000 });
  t.after(() => barrier.cleanup());
  const calls = [];
  const original = https.request;
  https.request = (url, options) => {
    const sent = { url: String(url), options, chunks: [], ended: false };
    calls.push(sent);
    return {
      on() {
        return this;
      },
      write(chunk) {
        sent.chunks.push(Buffer.from(chunk));
      },
      end() {
        sent.ended = true;
      },
    };
  };
  t.after(() => {
    https.request = original;
  });
  interceptRegistryXrpc(
    "com.atproto.server.createAccount",
    managedCreateBarrierDecision({
      origin,
      directory: barrier.directory,
      timeoutMs: 1000,
    }),
  );
  await writeFile(join(barrier.directory, "expected-did"), did);
  const options = {
    method: "POST",
    lookup() {},
    headers: { authorization: "synthetic", "content-type": "application/json" },
    rejectUnauthorized: true,
  };
  const send = (url, opts, body) => {
    const request = https.request(new URL(url), opts, () => {});
    request.write(body);
    request.end();
  };
  const body = JSON.stringify({ did, handle: "synthetic.test" });
  for (const [url, requestOptions, requestBody] of [
    [target.replace(origin, "https://other.example"), options, body],
    [target, { ...options, method: "GET" }, body],
    [target, options, JSON.stringify({ did: "did:plc:other" })],
    [`${origin}/xrpc/com.atproto.server.other`, options, body],
  ]) {
    const before = calls.length;
    send(url, requestOptions, requestBody);
    for (let attempt = 0; attempt < 50 && calls.length === before; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.length, before + 1);
    await assert.rejects(access(join(barrier.directory, "reached")), {
      code: "ENOENT",
    });
  }
  send(target, options, body);
  await barrier.reached();
  assert.equal(calls.length, 4);
  send(target, options, body);
  await tick();
  assert.equal(calls.length, 5);
  await barrier.release();
  for (let attempt = 0; attempt < 50 && calls.length < 6; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 6);
  const sent = calls[5];
  assert.equal(sent.url, target);
  assert.equal(sent.options.lookup, options.lookup);
  assert.equal(sent.options.rejectUnauthorized, true);
  assert.deepEqual(sent.options.headers, options.headers);
  assert.equal(Buffer.concat(sent.chunks).toString(), body);
  assert.equal(sent.ended, true);
});

test("barrier bounds waits, rejects unsafe origins and cleans up", async () => {
  const barrier = await createManagedCreateBarrier({ timeoutMs: 30 });
  try {
    assert.throws(
      () =>
        managedCreateBarrierDecision({
          origin: "http://destination.example",
          directory: barrier.directory,
        }),
      /HTTPS/,
    );
    const decide = managedCreateBarrierDecision({
      origin,
      directory: barrier.directory,
      timeoutMs: 30,
    });
    await writeFile(join(barrier.directory, "expected-did"), did);
    await assert.rejects(barrier.reached(), /timed out/);
    await assert.rejects(
      decide({ url: target, method: "POST", body: JSON.stringify({ did }) }),
      /timed out/,
    );
  } finally {
    await barrier.cleanup();
  }
  await assert.rejects(access(barrier.directory), { code: "ENOENT" });
});

test("concurrent exact creates arm the barrier only once", async (t) => {
  const barrier = await createManagedCreateBarrier({ timeoutMs: 1000 });
  t.after(() => barrier.cleanup());
  await writeFile(join(barrier.directory, "expected-did"), did);
  const decide = managedCreateBarrierDecision({
    origin,
    directory: barrier.directory,
    timeoutMs: 1000,
  });
  const input = { url: target, method: "POST", body: JSON.stringify({ did }) };
  let settled = 0;
  const attempts = [decide(input), decide(input)].map((attempt) =>
    attempt.then(() => {
      settled++;
    }),
  );
  await barrier.reached();
  for (let attempt = 0; attempt < 50 && settled === 0; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, 1);
  await barrier.release();
  await Promise.all(attempts);
  assert.equal(settled, 2);
});

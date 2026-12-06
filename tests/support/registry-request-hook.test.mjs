// Native tests for the registry request preload hook behind the crash and
// managed-recovery checkpoint preloads. The hook replaces node:https.request
// for one XRPC method on the pinned registry transport; every case installs
// the hook over a spy standing in for the native function and restores it.
import assert from "node:assert/strict";
import https from "node:https";
import { test } from "node:test";
import { interceptRegistryXrpc } from "./registry-request-hook.mjs";

const createAccount = "com.atproto.server.createAccount";
// The pinned registry transport marks its requests with a custom lookup, and
// the hook keys on that marker to tell them apart from ordinary https calls.
const registryOptions = () => ({
  lookup: () => {},
  headers: { authorization: "Bearer fixture" },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

function hookNative(t, method, decide, nativeRequest) {
  const original = https.request;
  https.request = nativeRequest;
  interceptRegistryXrpc(method, decide);
  t.after(() => {
    https.request = original;
  });
}

function fakeRequest() {
  const request = {
    events: new Map(),
    writes: [],
    ended: 0,
    on(event, listener) {
      const registered = request.events.get(event) ?? [];
      registered.push(listener);
      request.events.set(event, registered);
      return request;
    },
    write(chunk) {
      request.writes.push(Buffer.from(chunk));
      return true;
    },
    end() {
      request.ended += 1;
      return request;
    },
  };
  return request;
}

test("non-registry requests stay on the native https.request", (t) => {
  const sentinel = { native: true };
  const seen = [];
  hookNative(
    t,
    createAccount,
    () => {
      throw new Error("decide must not run for non-registry requests");
    },
    (url) => {
      seen.push(String(url));
      return sentinel;
    },
  );
  const stringUrl = "https://pds1.test/xrpc/com.atproto.server.createAccount";
  assert.equal(
    https.request(stringUrl, registryOptions(), () => {}),
    sentinel,
  );
  assert.equal(
    https.request(
      new URL("https://pds1.test/xrpc/com.atproto.session.get"),
      registryOptions(),
      () => {},
    ),
    sentinel,
  );
  assert.equal(
    https.request(
      new URL("https://pds1.test/xrpc/com.atproto.server.createAccount"),
      {},
      () => {},
    ),
    sentinel,
  );
  assert.deepEqual(seen, [
    stringUrl,
    "https://pds1.test/xrpc/com.atproto.session.get",
    "https://pds1.test/xrpc/com.atproto.server.createAccount",
  ]);
});

test("a held decision answers the intercepted call without sending", async (t) => {
  const contexts = [];
  hookNative(
    t,
    createAccount,
    (context) => {
      contexts.push(context);
      return { hold: true };
    },
    () => {
      throw new Error("the native request must not run while held");
    },
  );
  const request = https.request(
    new URL("https://pds1.test/xrpc/com.atproto.server.createAccount"),
    registryOptions(),
    () => {},
  );
  request.on("error", () => {
    throw new Error("a held request must not fail");
  });
  assert.equal(request.write(JSON.stringify({ handle: "crash-x" })), true);
  assert.equal(request.end(), request);
  await settle();
  assert.deepEqual(contexts, [
    {
      url: "https://pds1.test/xrpc/com.atproto.server.createAccount",
      method: "GET",
      headers: { authorization: "Bearer fixture" },
      body: '{"handle":"crash-x"}',
    },
  ]);
});

test("an undecided request sends the buffered body through the native request", async (t) => {
  const sent = [];
  hookNative(
    t,
    createAccount,
    () => undefined,
    (url, options, callback) => {
      const request = fakeRequest();
      sent.push({ url, options, callback, request });
      return request;
    },
  );
  const url = new URL(
    "https://pds1.test/xrpc/com.atproto.server.createAccount",
  );
  const options = {
    lookup: () => {},
    headers: { "content-type": "application/json" },
  };
  const delivered = [];
  const request = https.request(url, options, (response) =>
    delivered.push(response),
  );
  const onError = () => {};
  request.on("error", onError);
  request.write("create ");
  request.write(Buffer.from("account"));
  request.end();
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, url);
  assert.equal(sent[0].options.lookup, options.lookup);
  assert.deepEqual(sent[0].options.headers, {
    "content-type": "application/json",
  });
  assert.deepEqual(
    Buffer.concat(sent[0].request.writes).toString(),
    "create account",
  );
  assert.equal(sent[0].request.ended, 1);
  assert.equal(sent[0].request.events.get("error")?.[0], onError);
  assert.deepEqual(delivered, []);
});

test("a decision replaces only the outgoing headers", async (t) => {
  const sent = [];
  hookNative(
    t,
    createAccount,
    () => ({ headers: { authorization: "Bearer staged" } }),
    (url, options) => {
      const request = fakeRequest();
      sent.push({ options, request });
      return request;
    },
  );
  const options = {
    lookup: () => {},
    headers: { "content-type": "application/json" },
  };
  https
    .request(
      new URL("https://pds2.test/xrpc/com.atproto.server.createAccount"),
      options,
      () => {},
    )
    .end();
  await settle();
  assert.deepEqual(sent[0].options.headers, {
    authorization: "Bearer staged",
  });
  assert.equal(sent[0].options.lookup, options.lookup);
});

test("onResponse delivers the upstream response to the transport callback", async (t) => {
  const upstream = { statusCode: 200 };
  hookNative(
    t,
    createAccount,
    () => ({ onResponse: (response, deliver) => deliver(response) }),
    (url, options, callback) => {
      callback(upstream);
      return fakeRequest();
    },
  );
  let delivered;
  https
    .request(
      new URL("https://pds2.test/xrpc/com.atproto.server.createAccount"),
      registryOptions(),
      (response) => {
        delivered = response;
      },
    )
    .end();
  await settle();
  assert.equal(delivered, upstream);
});

test("onResponse can fail the request instead of delivering it", async (t) => {
  const loss = new Error("lost after consuming");
  hookNative(
    t,
    createAccount,
    () => ({ onResponse: (response, deliver, fail) => fail(loss) }),
    (url, options, callback) => {
      callback({ statusCode: 200 });
      return fakeRequest();
    },
  );
  const failures = [];
  const request = https.request(
    new URL("https://pds2.test/xrpc/com.atproto.server.createAccount"),
    registryOptions(),
    () => {
      throw new Error("delivery must not happen after a fail decision");
    },
  );
  request.on("error", (error) => failures.push(error));
  request.end();
  await settle();
  assert.deepEqual(failures, [loss]);
});

test("a rejected decision fails the request without sending it", async (t) => {
  const refusal = new Error("checkpoint refused");
  hookNative(
    t,
    createAccount,
    () => Promise.reject(refusal),
    () => {
      throw new Error("a rejected decision must not send");
    },
  );
  const failures = [];
  const request = https.request(
    new URL("https://pds1.test/xrpc/com.atproto.server.createAccount"),
    registryOptions(),
    () => {
      throw new Error("delivery must not happen after a refusal");
    },
  );
  request.on("error", (error) => failures.push(error));
  request.end();
  await settle();
  assert.deepEqual(failures, [refusal]);
});

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import express from "express";
import { mountHandleChangeXrpc } from "../../../dist/src/features/handle-change/xrpc-routes.mjs";
import { requestFailureEvent } from "../../../dist/src/logging/request-event.js";
import { installProtocolConformance } from "../../../tests/support/protocol-differences.mjs";

// resolveHandle is answered by the real route handler here, so its answers
// must conform to the reference lexicon.
const conformance = await installProtocolConformance(
  express,
  "com.atproto.identity.resolveHandle",
  {
    differences: {
      "com.atproto.identity.resolveHandle": {
        "RequestFailed 500":
          "an unexpected failure is reported as RequestFailed without its cause; a stock server answers InternalServerError",
      },
    },
  },
);
after(() => {
  conformance.restore();
  assert.deepEqual(conformance.unexplained(), []);
  assert.deepEqual(conformance.unused(), []);
});

test("resolveHandle forwards a rejected reader through Express and serves the next request", async (t) => {
  const app = express();
  let unavailable = true;
  const failure = new Error("private database diagnostic");
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  mountHandleChangeXrpc({
    app,
    route() {},
    accounts: {
      storage: {
        async getByHandle() {
          if (unavailable) throw failure;
          return { did, status: "active" };
        },
      },
    },
  });
  let forwarded;
  // eslint-disable-next-line no-unused-vars -- Express requires four-argument error middleware.
  app.use((error, _req, res, _next) => {
    forwarded = error;
    const event = requestFailureEvent(500, error, "route-regression");
    res.status(event.status).json({ error: event.code });
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/xrpc/com.atproto.identity.resolveHandle?handle=alice.test`;
  const rejected = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(rejected.status, 500);
  assert.deepEqual(await rejected.json(), { error: "RequestFailed" });
  assert.equal(forwarded, failure);
  unavailable = false;
  const recovered = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { did });
});

test("resolveHandle returns HandleNotFound for departed accounts", async (t) => {
  const app = express();
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  mountHandleChangeXrpc({
    app,
    route() {},
    accounts: {
      storage: {
        async getByHandle(handle) {
          if (handle === "departed.test")
            return { did, handle, status: "departed" };
          return null;
        },
      },
    },
  });
  // eslint-disable-next-line no-unused-vars -- Express requires four-argument error middleware.
  app.use((error, _req, res, _next) => {
    res
      .status(error.status ?? 500)
      .json({ error: error.error ?? "RequestFailed" });
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/xrpc/com.atproto.identity.resolveHandle?handle=departed.test`;
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "HandleNotFound" });
});

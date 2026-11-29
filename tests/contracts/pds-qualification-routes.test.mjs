import assert from "node:assert/strict";
import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import test from "node:test";
import express from "express";
import { HttpError } from "../../dist/src/http/http-error.mjs";
import { mountPdsRegistryRoutes } from "../../dist/src/features/pds-registry/routes.mjs";

const origin = "https://entryway.example";
const issuePath = "/admin/pds-registry/hosts/qual-candidate/qualification";
const consumePath = "/admin/pds-registry/qualification/consume";
const admin = `Basic ${Buffer.from("admin:fixture-global").toString("base64")}`;
const grant = `ewq_${"A".repeat(43)}`;
const request = {
  revision: 3,
  requestKey: "test-request",
  method: "com.atproto.server.createAccount",
  intentDigest: `sha256:${"a".repeat(64)}`,
};
const issued = {
  scope: { attemptId: "saved-attempt" },
  grant,
  state: "issued",
  expiresAt: 123,
};
async function call(app, method, url, headers, body) {
  const chunks = [];
  const transport = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const req = new IncomingMessage(transport);
  req.method = method;
  req.url = url;
  req.headers = {
    ...headers,
    ...(body === undefined
      ? {}
      : { "content-length": String(Buffer.byteLength(body)) }),
  };
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  req.complete = true;
  if (body !== undefined) req.push(body);
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(transport);
  const finished = once(res, "finish", { signal: AbortSignal.timeout(2000) });
  app(req, res);
  await finished;
  const payload = Buffer.concat(chunks).toString("utf8");
  return {
    status: res.statusCode,
    headers: res.getHeaders(),
    body: payload.slice(payload.indexOf("\r\n\r\n") + 4),
  };
}
function fixture({ configured = true } = {}) {
  const app = express();
  const requests = [],
    consumed = [],
    adminCalls = [];
  app.use(express.json());
  mountPdsRegistryRoutes({
    app,
    config: { issuer: origin, pds: [] },
    registry: { readHost: async (hostId) => ({ hostId, stagedRevision: 3 }) },
    qualification: configured
      ? {
          request: async (hostId, input) => {
            requests.push([hostId, input]);
            return issued;
          },
          consume: async (scope, token) => {
            if (token !== grant) throw new Error("PdsQualificationDenied");
            consumed.push(scope);
            return { scope, state: "possibly-dispatched" };
          },
        }
      : undefined,
    admin: async (req, did, global) => {
      adminCalls.push({ did, global });
      if (req.headers.authorization !== admin)
        throw new HttpError(
          401,
          "AuthRequired",
          "Administrator credentials required",
        );
    },
  });
  // eslint-disable-next-line no-unused-vars -- Error middleware requires four arguments.
  app.use((error, _req, res, _next) =>
    res.status(error.status ?? 500).json({ error: error.error ?? "Internal" }),
  );
  return { app, requests, consumed, adminCalls };
}

test("qualification routes are absent without a configured controller", async () => {
  const { app, requests, consumed } = fixture({ configured: false });
  assert.equal(
    (await call(app, "GET", issuePath, { authorization: admin })).status,
    404,
  );
  assert.equal(
    (
      await call(
        app,
        "POST",
        consumePath,
        {
          authorization: `Bearer ${grant}`,
          "content-type": "application/json",
        },
        "{}",
      )
    ).status,
    404,
  );
  assert.deepEqual([requests, consumed], [[], []]);
});

test("browser and JSON command authorize the same candidate write under global operator auth", async () => {
  const { app, requests, adminCalls } = fixture();
  const unauthenticated = await call(app, "GET", issuePath, {});
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers["www-authenticate"], /^Basic /);
  const form = await call(app, "GET", issuePath, { authorization: admin });
  assert.equal(form.status, 200);
  assert.match(
    form.body,
    /Candidate: <strong>qual-candidate<\/strong>, revision 3/,
  );
  assert.match(form.body, /does not qualify or promote the deployment/);
  assert.equal(form.headers["cache-control"], "no-store");
  const formHeaders = {
    authorization: admin,
    "content-type": "application/x-www-form-urlencoded",
  };
  const formBody = new URLSearchParams(request).toString();
  for (const headers of [
    formHeaders,
    { ...formHeaders, origin: "https://elsewhere.example" },
  ])
    assert.equal(
      (await call(app, "POST", issuePath, headers, formBody)).status,
      403,
    );
  assert.equal(requests.length, 0);
  const browser = await call(
    app,
    "POST",
    issuePath,
    { ...formHeaders, origin },
    formBody,
  );
  assert.equal(browser.status, 200);
  assert.match(browser.headers["content-disposition"], /^attachment;/);
  assert.deepEqual(JSON.parse(browser.body), issued);
  const json = { authorization: admin, "content-type": "application/json" };
  assert.equal(
    (
      await call(
        app,
        "POST",
        issuePath,
        { ...json, authorization: `Bearer ${grant}` },
        JSON.stringify(request),
      )
    ).status,
    401,
  );
  const command = await call(
    app,
    "POST",
    issuePath,
    json,
    JSON.stringify(request),
  );
  assert.equal(command.status, 200);
  assert.equal(command.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(command.body), issued);
  assert.deepEqual(requests, [
    ["qual-candidate", request],
    ["qual-candidate", request],
  ]);
  assert.ok(
    adminCalls.every(({ did, global }) => did === undefined && global === true),
  );
});

test("controller consumption accepts only the scoped bearer and does not call operator auth", async () => {
  const { app, consumed, adminCalls } = fixture();
  const json = { "content-type": "application/json" };
  for (const authorization of [
    admin,
    "Bearer callback-fixture",
    "Bearer wrong-grant",
  ]) {
    const response = await call(
      app,
      "POST",
      consumePath,
      { ...json, authorization },
      JSON.stringify(issued.scope),
    );
    assert.equal(response.status, 403);
  }
  assert.deepEqual(consumed, []);
  const response = await call(
    app,
    "POST",
    consumePath,
    { ...json, authorization: `Bearer ${grant}` },
    JSON.stringify(issued.scope),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    scope: issued.scope,
    state: "possibly-dispatched",
  });
  assert.deepEqual([consumed, adminCalls], [[issued.scope], []]);
});

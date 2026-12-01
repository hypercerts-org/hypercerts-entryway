import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { loadQualificationOperatorAuthorization } from "../../dist/src/features/pds-registry/qualification-operator.js";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const origin = "https://entryway.example";
const hostA = "candidate-a",
  hostB = "candidate-b";
const issuePath = (host) => `/admin/pds-registry/hosts/${host}/qualification`;
const consumePath = "/admin/pds-registry/qualification/consume";
const basic = (role, secret) =>
  `Basic ${Buffer.from(`${role}:${secret}`).toString("base64")}`;
const operatorSecret = () => `ewqo_${randomBytes(32).toString("hex")}`;
const digest = (secret) => createHash("sha256").update(secret).digest("hex");
const writeIntent = (name) => ({
  revision: 1,
  requestKey: name,
  method: "com.atproto.server.createAccount",
  intentDigest: `sha256:${digest(name)}`,
});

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

async function fixture(t, { controller = true, operators = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qualification-operator-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = await openDatabase(
    await testDatabaseConfiguration(),
    "registry-bootstrap",
  );
  t.after(() => db.close());
  const key = await Secp256k1Keypair.create();
  const adminPassword = operatorSecret();
  const callbackToken = randomBytes(32).toString("base64url");
  const operatorA = operatorSecret();
  const config = {
    issuer: origin,
    serviceDid: "did:web:entryway.example",
    jwtPublicHex: Buffer.from(key.publicKeyBytes()).toString("hex"),
    plcRotationKeyDid: key.did(),
    pds: [],
    adminPassword,
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
  };
  const lifecycle = createLifecycle({
    probe: db.probe,
    configuration: { probeTimeoutMs: 100, shutdownTimeoutMs: 1000 },
  });
  lifecycle.initialize();
  const keyring = parsePdsRegistryKeyring({
    activeKeyId: "fixture",
    keys: { fixture: randomBytes(32).toString("base64") },
  });
  const operatorsFile = join(directory, "operators.json");
  await writeFile(
    operatorsFile,
    JSON.stringify({
      [hostA]: digest(operatorA),
      [hostB]: digest(operatorSecret()),
    }),
    { mode: 0o600 },
  );
  const authorizeQualificationHost = operators
    ? await loadQualificationOperatorAuthorization(operatorsFile, adminPassword)
    : undefined;
  const descriptions = [],
    lookups = [],
    requests = [];
  const appRuntime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: keyring,
    healthContacts: {},
    workerId: "fixture",
    authorizeQualificationHost,
    describeQualificationCandidate: controller
      ? async (context) => {
          descriptions.push(context.hostId);
          const now = await db.databaseTime();
          return {
            ...context,
            version: 1,
            issuer: "fixture-controller",
            audience: "fleet",
            keyId: "fixture-key",
            purpose: "describe-binding",
            nonce: "A".repeat(43),
            controllerEpoch: "epoch",
            deploymentId: context.hostId,
            routeId: "test-route",
            generation: 1,
            imageDigest: `sha256:${digest("image")}`,
            configDigest: `sha256:${digest("config")}`,
            launcherDigest: `sha256:${digest("launcher")}`,
            incarnation: "instance",
            observedAt: now,
            expiresAt: now + 25000,
            signature: "A".repeat(86),
          };
        }
      : undefined,
  });
  const { app, registry, qualification } = appRuntime;
  for (const hostId of [hostA, hostB]) {
    await registry.stageHostWithCredentials(
      {
        host: {
          hostId,
          serviceDid: `did:web:${hostId}.example`,
          publicUrl: `https://${hostId}.example/`,
          internalUrl: `https://${hostId}.internal/`,
          order: 1,
          stagedIncomingMigration: true,
        },
        credentials: {
          outboundPassword: randomBytes(32).toString("hex"),
          inboundToken:
            hostId === hostA
              ? callbackToken
              : randomBytes(32).toString("base64url"),
        },
      },
      0,
      `stage-${hostId}`,
    );
  }
  const readHost = registry.readHost;
  registry.readHost = (id) => {
    lookups.push(id);
    return readHost(id);
  };
  if (qualification) {
    const request = qualification.request;
    qualification.request = (host, input) => {
      requests.push([host, input]);
      return request(host, input);
    };
  }
  return {
    app,
    directory,
    adminPassword,
    callbackToken,
    operatorA,
    readHost,
    requests,
    lookups,
    descriptions,
  };
}

const json = { "content-type": "application/json" };
const form = { "content-type": "application/x-www-form-urlencoded", origin };
async function assertDisabled(f) {
  for (const hostId of [hostA, hostB]) {
    const { lifecycle, association, activeRevision } = await f.readHost(hostId);
    assert.deepEqual(
      { lifecycle, association, activeRevision },
      {
        lifecycle: "disabled",
        association: "unassociated",
        activeRevision: null,
      },
    );
  }
}

test("qualification issuance is absent without controller and host operator configuration", async (t) => {
  const noController = await fixture(t, { controller: false });
  const noOperators = await fixture(t, { operators: false });
  for (const f of [noController, noOperators]) {
    const auth = { authorization: basic("qualification", f.operatorA) };
    assert.equal(
      (await call(f.app, "GET", issuePath(hostA), auth)).status,
      404,
    );
    assert.equal(
      (
        await call(
          f.app,
          "POST",
          issuePath(hostA),
          { ...json, ...auth },
          JSON.stringify(writeIntent("off")),
        )
      ).status,
      404,
    );
    assert.deepEqual([f.requests, f.lookups, f.descriptions], [[], [], []]);
  }
  assert.equal(
    (await call(noController.app, "POST", consumePath, json, "{}")).status,
    404,
  );
  assert.equal(
    (await call(noOperators.app, "POST", consumePath, json, "{}")).status,
    403,
  );
});

test("browser qualification denies other hosts before lookup and issues only for its authenticated host", async (t) => {
  const f = await fixture(t);
  const auth = { authorization: basic("qualification", f.operatorA) };
  const formBody = (intent) => new URLSearchParams(intent).toString();
  const post = (
    host,
    authorization,
    intent = writeIntent("browser-form"),
    suppliedOrigin = origin,
  ) =>
    call(
      f.app,
      "POST",
      issuePath(host),
      {
        "content-type": form["content-type"],
        ...(suppliedOrigin ? { origin: suppliedOrigin } : {}),
        authorization,
      },
      formBody(intent),
    );
  const denied = await call(f.app, "GET", issuePath(hostB), auth);
  assert.equal(denied.status, 401);
  assert.match(denied.headers["www-authenticate"], /^Basic /);
  assert.equal(
    (await call(f.app, "GET", issuePath("missing-host"), auth)).body,
    denied.body,
  );
  assert.equal((await post(hostB, auth.authorization)).status, 401);
  for (const authorization of [
    basic("qualification", f.callbackToken),
    basic("admin", f.adminPassword),
    basic("qualification", f.adminPassword),
    `Bearer ${f.callbackToken}`,
  ]) {
    assert.equal(
      (await call(f.app, "GET", issuePath(hostA), { authorization })).status,
      401,
    );
    assert.equal((await post(hostA, authorization)).status, 401);
  }
  assert.deepEqual([f.lookups, f.requests, f.descriptions], [[], [], []]);
  const rendered = await call(f.app, "GET", issuePath(hostA), auth);
  assert.equal(rendered.status, 200);
  assert.match(
    rendered.body,
    /Candidate: <strong>candidate-a<\/strong>, revision 1/,
  );
  assert.match(rendered.body, /does not qualify or\s+promote the deployment/);
  assert.equal(rendered.headers["cache-control"], "no-store");
  assert.deepEqual(f.lookups, [hostA]);
  const requestKey = /name="requestKey" value="([a-f0-9-]+)"/.exec(
    rendered.body,
  )?.[1];
  const revision = /name="revision" value="(\d+)"/.exec(rendered.body)?.[1];
  assert.ok(requestKey);
  const input = {
    ...writeIntent("browser-form"),
    requestKey,
    revision: Number(revision),
  };
  for (const suppliedOrigin of [null, "https://elsewhere.example"]) {
    assert.equal(
      (await post(hostA, auth.authorization, input, suppliedOrigin)).status,
      403,
    );
  }
  assert.deepEqual(f.requests, []);
  const approved = await post(hostA, auth.authorization, input);
  assert.equal(approved.status, 200);
  assert.match(approved.headers["content-disposition"], /^attachment;/);
  assert.ok(JSON.parse(approved.body).grant);
  assert.deepEqual(f.requests, [[hostA, input]]);
  assert.deepEqual(f.descriptions, [hostA]);
  for (const [suffix, input] of [
    [
      "lifecycle",
      {
        command: "enable",
        revision: 1,
        expectedLifecycleVersion: 0,
        commandKey: "enable",
      },
    ],
    [
      "associate",
      {
        revision: 1,
        attestationId: "6850c56f-6971-45e8-9d80-84877a274ed5",
        idempotencyKey: "associate",
      },
    ],
  ]) {
    assert.equal(
      (
        await call(
          f.app,
          "POST",
          `/admin/pds-registry/hosts/${hostA}/${suffix}`,
          { ...json, ...auth },
          JSON.stringify(input),
        )
      ).status,
      401,
    );
  }
  assert.equal(
    (
      await call(
        f.app,
        "POST",
        `/admin/pds-registry/hosts/${hostA}/promote`,
        { ...json, ...auth },
        "{}",
      )
    ).status,
    404,
  );
  await assertDisabled(f);
});

// The CLI executes unchanged in a child; only its fetch transport crosses IPC into the in-process Express app.
const ipcFetch = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = (url, options) => new Promise((resolve) => {
    process.once("message", ({ status, headers, body }) => {
      process.disconnect();
      resolve(new Response(body, { status, headers }));
    });
    process.send({ url: String(url), method: options.method, headers: options.headers, body: options.body });
  });
`)}`;
async function runCli(f, host, secret, name) {
  const authFile = join(f.directory, `${name}-auth`);
  const requestFile = join(f.directory, `${name}-request`);
  const grantFile = join(f.directory, `${name}-grant`);
  await writeFile(authFile, secret, { mode: 0o600 });
  await writeFile(requestFile, JSON.stringify(writeIntent(name)), {
    mode: 0o600,
  });
  const script = fileURLToPath(
    new URL("../../scripts/pds-registry.mjs", import.meta.url),
  );
  const child = fork(
    script,
    [
      "qualify",
      "--url",
      origin,
      "--host",
      host,
      "--auth-file",
      authFile,
      "--request-file",
      requestFile,
      "--grant-file",
      grantFile,
    ],
    { execArgv: ["--import", ipcFetch], silent: true, timeout: 5000 },
  );
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const closed = once(child, "close");
  try {
    const [request] = await once(child, "message", {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(request.url, origin + issuePath(host));
    const response = await call(
      f.app,
      request.method,
      new URL(request.url).pathname,
      request.headers,
      request.body,
    );
    child.send(response);
    const [exit] = await closed;
    return { exit, stdout, stderr, grantFile };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

test("actual pds-registry qualify command uses the same host-scoped issuance operation", async (t) => {
  const f = await fixture(t);
  for (const [host, secret, name] of [
    [hostB, f.operatorA, "cli-foreign"],
    [hostA, f.callbackToken, "cli-callback"],
    [hostA, f.adminPassword, "cli-admin"],
  ]) {
    const denied = await runCli(f, host, secret, name);
    assert.equal(denied.exit, 1);
    assert.equal(denied.stdout, "");
    assert.equal(denied.stderr.trim(), "Registry request failed (401)");
    await assert.rejects(stat(denied.grantFile), { code: "ENOENT" });
  }
  assert.deepEqual([f.requests, f.lookups, f.descriptions], [[], [], []]);
  const issued = await runCli(f, hostA, f.operatorA, "cli-own");
  assert.equal(issued.exit, 0);
  assert.equal(issued.stderr, "");
  assert.equal(JSON.parse(issued.stdout).grantSaved, true);
  const saved = JSON.parse(await readFile(issued.grantFile, "utf8"));
  assert.equal(saved.scope.deployment.hostId, hostA);
  assert.ok(!issued.stdout.includes(saved.grant));
  assert.deepEqual(f.requests, [[hostA, writeIntent("cli-own")]]);
  assert.deepEqual(f.descriptions, [hostA]);
  await assertDisabled(f);
});

test("controller consumption continues to accept only the scoped bearer", async (t) => {
  const f = await fixture(t);
  const approved = await call(
    f.app,
    "POST",
    issuePath(hostA),
    { ...json, authorization: basic("qualification", f.operatorA) },
    JSON.stringify(writeIntent("consume")),
  );
  assert.equal(approved.status, 200);
  const { scope, grant } = JSON.parse(approved.body);
  for (const authorization of [
    basic("admin", f.adminPassword),
    basic("qualification", f.operatorA),
    `Bearer ${f.callbackToken}`,
    "Bearer wrong-grant",
  ]) {
    assert.equal(
      (
        await call(
          f.app,
          "POST",
          consumePath,
          { ...json, authorization },
          JSON.stringify(scope),
        )
      ).status,
      403,
    );
  }
  assert.deepEqual(f.descriptions, [hostA]);
  const consumed = await call(
    f.app,
    "POST",
    consumePath,
    { ...json, authorization: `Bearer ${grant}` },
    JSON.stringify(scope),
  );
  assert.equal(consumed.status, 200);
  assert.equal(JSON.parse(consumed.body).state, "possibly-dispatched");
  assert.deepEqual(f.descriptions, [hostA, hostA]);
});

test("qualification routes spend shared budgets before authentication", async (t) => {
  const f = await fixture(t);
  const { consumeBudget, issueBudget } =
    await import("../../dist/src/features/pds-registry/qualification-routes.mjs");
  const wrong = { authorization: basic("qualification", operatorSecret()) };
  for (let index = 0; index < issueBudget.limit; index++)
    assert.equal(
      (await call(f.app, "GET", issuePath(hostA), wrong)).status,
      401,
    );
  // Failed credentials exhausted this host's budget, including for the
  // right operator; another host keeps its own budget.
  const limited = await call(f.app, "GET", issuePath(hostA), {
    authorization: basic("qualification", f.operatorA),
  });
  assert.equal(limited.status, 429);
  assert.equal(JSON.parse(limited.body).error, "RateLimitExceeded");
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal(
    (
      await call(
        f.app,
        "POST",
        issuePath(hostA),
        { ...json, authorization: basic("qualification", f.operatorA) },
        JSON.stringify(writeIntent("limited")),
      )
    ).status,
    429,
  );
  assert.equal((await call(f.app, "GET", issuePath(hostB), wrong)).status, 401);
  assert.deepEqual(f.requests, []);
  for (let index = 0; index < consumeBudget.limit; index++)
    assert.equal(
      (
        await call(
          f.app,
          "POST",
          consumePath,
          { ...json, authorization: "Bearer wrong-grant" },
          "{}",
        )
      ).status,
      403,
    );
  assert.equal(
    (
      await call(
        f.app,
        "POST",
        consumePath,
        { ...json, authorization: "Bearer wrong-grant" },
        "{}",
      )
    ).status,
    429,
  );
});

test("qualification operator configuration refuses shared admin or cross-host credentials", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qualification-config-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "operators.json");
  const admin = operatorSecret();
  const operator = operatorSecret();
  for (const invalid of [
    { [hostA]: digest(admin) },
    { [hostA]: digest(operator), [hostB]: digest(operator) },
    { [hostA]: operator },
  ]) {
    await writeFile(path, JSON.stringify(invalid), { mode: 0o600 });
    await assert.rejects(loadQualificationOperatorAuthorization(path, admin), {
      message: "InvalidPdsQualificationOperatorsConfiguration",
    });
  }
});

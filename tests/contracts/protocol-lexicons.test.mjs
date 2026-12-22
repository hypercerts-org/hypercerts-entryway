import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForCbor } from "@atproto/common";
import express from "express";
import { decodeJwt } from "jose";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { createApp } from "../../dist/src/app.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { CustodyPlcClient } from "../../dist/src/plc/observations.js";
import { loadProtocolLexicons } from "../support/lexicons.mjs";
import {
  differentErrors,
  differentOutput,
  installProtocolConformance,
} from "../support/protocol-differences.mjs";

const protocol = await loadProtocolLexicons();
const conformance = await installProtocolConformance(express, "com.atproto.");

const issuer = "https://entryway.example.test";
const adminBasic = (password) =>
  `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;

/** Every route the mounted application serves under `com.atproto.`. */
function servedMethods(app) {
  const served = new Map();
  for (const layer of app._router.stack) {
    const path = layer.route?.path;
    if (typeof path !== "string" || !path.startsWith("/xrpc/com.atproto."))
      continue;
    const nsid = path.slice("/xrpc/".length);
    for (const verb of Object.keys(layer.route.methods))
      served.set(nsid, [...(served.get(nsid) ?? []), verb]);
  }
  return served;
}

let world;
before(async () => {
  world = await createWorld();
});
after(async () => {
  conformance.restore();
  await world?.close();
});

/** The real application assembly over a real database. Its PDS hosts answer
 * through a replaced `https.request` underneath the real registry transport,
 * and the PLC directory through the directory client's four reads and its one
 * write; nothing else is stubbed but outbound mail delivery. */
async function createWorld() {
  const closers = [];
  const closeAll = async () => {
    for (const close of closers.reverse()) await close();
  };
  try {
    return await assembleWorld(closers, closeAll);
  } catch (error) {
    await closeAll();
    throw error;
  }
}

async function assembleWorld(closers, closeAll) {
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      { format: "jwk" },
    ),
    alg: "ES256K",
  };
  const pds = (id) => ({
    id,
    url: `https://${id}.example.test/`,
    internalUrl: `https://${id}.example.test/`,
    did: `did:web:${id}.example.test`,
    adminPassword: randomBytes(16).toString("hex"),
  });
  const hosts = [pds("pds1"), pds("pds2")];
  const config = {
    issuer,
    serviceDid: "did:web:entryway.example.test",
    clientUrl: "https://client.example.test",
    handleDomains: [".example.test"],
    plcUrl: "http://plc.invalid:2582",
    jwtJwk,
    jwtPublicHex: `04${Buffer.from(jwtJwk.x, "base64url").toString("hex")}${Buffer.from(jwtJwk.y, "base64url").toString("hex")}`,
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: offline.did(),
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    adminPassword: randomBytes(16).toString("hex"),
    mail: { host: "mail.invalid", port: 25 },
    pdsHealth: { intervalMs: 30000, timeoutMs: 3000 },
    database: { backend: "sqlite", mode: "multi-node" },
  };
  const db = await openDatabase(await testDatabaseConfiguration());
  closers.push(() => db.close());
  const seeded = await seedRegistry(db, hosts, {
    trust: pdsPublicTrust(config),
  });

  // Outbound mail: every message is kept so a test can read its code.
  const mails = [];
  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: {
      async deliver(message) {
        mails.push(message);
      },
    },
  });

  const directory = new Map();

  // The PDS hosts.
  const originalRequest = https.request;
  const stock = createStockPds(directory);
  https.request = (input, options, callback) => {
    const request = new EventEmitter();
    const chunks = [];
    request.write = (chunk) => chunks.push(Buffer.from(chunk));
    request.destroy = () => {};
    request.end = () => {
      const url = new URL(input);
      stock
        .answer({
          host: url.hostname.split(".")[0],
          method: url.pathname.split("/").at(-1),
          query: url.searchParams,
          headers: options.headers,
          body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined,
        })
        .then(
          ({ status = 200, body = {} }) => {
            const response = Readable.from([Buffer.from(JSON.stringify(body))]);
            response.statusCode = status;
            response.headers = { "content-type": "application/json" };
            callback(response);
          },
          (error) => request.emit("error", error),
        );
    };
    return request;
  };
  closers.push(() => {
    https.request = originalRequest;
  });

  // The PLC directory.
  const patched = [
    "getDocument",
    "getLastOp",
    "getAuditableLog",
    "sendOperation",
  ];
  const originals = Object.fromEntries(
    patched.map((name) => [name, CustodyPlcClient.prototype[name]]),
  );
  const last = (did) => directory.get(did).at(-1);
  Object.assign(CustodyPlcClient.prototype, {
    async getDocument(did) {
      return plc.formatDidDoc({
        did,
        ...plc.normalizeOp(last(did)),
      });
    },
    async getLastOp(did) {
      return last(did);
    },
    async getAuditableLog(did) {
      return Promise.all(
        directory.get(did).map(async (operation) => ({
          did,
          operation,
          cid: String(await cidForCbor(operation)),
          nullified: false,
          createdAt: new Date().toISOString(),
        })),
      );
    },
    async sendOperation(did, operation) {
      directory.set(did, [...(directory.get(did) ?? []), operation]);
    },
  });
  closers.push(() => Object.assign(CustodyPlcClient.prototype, originals));

  const lifecycle = createLifecycle({
    probe: async (timeout) => db.probe(timeout),
    configuration: { probeTimeoutMs: 100, shutdownTimeoutMs: 1000 },
  });
  lifecycle.initialize();
  const runtime = createRegistryBootstrap({
    config,
    db,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
  });
  const { app } = await createApp({
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
    registryRuntime: runtime,
    config,
    db,
    mail,
    lifecycle,
  });
  const server = app.listen(0, "127.0.0.1");
  closers.push(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  const call = (
    nsid,
    { method, query, body, authorization, headers = {} } = {},
  ) =>
    new Promise((resolve, reject) => {
      const search = query ? `?${new URLSearchParams(query)}` : "";
      const request = http.request(
        {
          host: "127.0.0.1",
          port: server.address().port,
          path: `/xrpc/${nsid}${search}`,
          method: method ?? (body === undefined ? "GET" : "POST"),
          headers: {
            host: new URL(issuer).host,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
            ...(authorization ? { authorization } : {}),
            ...headers,
          },
          signal: AbortSignal.timeout(15_000),
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({
              status: response.statusCode,
              body: text ? JSON.parse(text) : undefined,
            });
          });
        },
      );
      request.on("error", reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });

  return {
    app,
    config,
    hosts,
    db,
    mail,
    mails,
    stock,
    directory,
    call,
    close: closeAll,
  };
}

/**
 * A PDS that answers as the reference PDS does, from the state its methods
 * leave behind. Every request Entryway sends it and every answer it gives is
 * checked against the reference lexicon, so a relayed body or a request
 * Entryway builds cannot drift unnoticed; `violations` collects the findings.
 */
function createStockPds(directory) {
  const accounts = new Map();
  const violations = [];
  const unavailable = new Set();
  const verify = (what, nsid, check) => {
    try {
      check();
    } catch (error) {
      violations.push(`${what} ${nsid}: ${error.message}`);
    }
  };
  async function reply({ host, method, query, headers, body }) {
    const account = (did) => accounts.get(did);
    switch (method) {
      case "com.atproto.server.reserveSigningKey":
        return {
          body: { signingKey: (await Secp256k1Keypair.create()).did() },
        };
      case "com.atproto.server.createAccount":
        directory.set(body.did, [body.plcOp]);
        accounts.set(body.did, {
          did: body.did,
          handle: body.handle,
          host,
          active: true,
        });
        return {
          body: {
            did: body.did,
            handle: body.handle,
            accessJwt: "pds-access",
            refreshJwt: "pds-refresh",
          },
        };
      case "com.atproto.admin.updateSubjectStatus": {
        const row = account(body.subject.did);
        if (body.deactivated) row.active = !body.deactivated.applied;
        if (body.takedown) row.takedown = body.takedown;
        return { body: { subject: body.subject } };
      }
      case "com.atproto.admin.getSubjectStatus": {
        const row = account(query.get("did"));
        return {
          body: {
            subject: {
              $type: "com.atproto.admin.defs#repoRef",
              did: row.did,
            },
            takedown: { applied: row.takedown?.applied === true },
            deactivated: { applied: !row.active },
          },
        };
      }
      case "com.atproto.admin.updateAccountHandle":
        account(body.did).handle = body.handle;
        return {};
      case "com.atproto.admin.deleteAccount":
        accounts.delete(body.did);
        return {};
      case "com.atproto.server.checkAccountStatus":
        return {
          body: {
            activated: true,
            validDid: true,
            repoCommit:
              "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
            repoRev: "3jzfcijpj2z2a",
            repoBlocks: 3,
            indexedRecords: 0,
            privateStateValues: 0,
            expectedBlobs: 0,
            importedBlobs: 0,
          },
        };
      case "com.atproto.identity.submitPlcOperation": {
        // The PDS itself submits the operation to the directory.
        const did = decodeJwt(headers.authorization.slice(7)).sub;
        directory.set(did, [...directory.get(did), body.operation]);
        return {};
      }
      default:
        return {};
    }
  }
  return {
    accounts,
    violations,
    failNext: (method) => unavailable.add(method),
    async answer(request) {
      const { method, query, body } = request;
      verify("request", method, () =>
        body === undefined
          ? protocol.assertValidXrpcParams(method, Object.fromEntries(query))
          : protocol.assertValidXrpcInput(method, body),
      );
      // A method made unavailable answers once as a PDS that is down would.
      if (unavailable.delete(method))
        return { status: 503, body: { error: "UpstreamFailure" } };
      const answer = await reply(request);
      verify("answer", method, () =>
        protocol.assertValidXrpcOutput(method, answer.body ?? {}),
      );
      return answer;
    },
  };
}

const bearer = (token) => `Bearer ${token}`;
const password = "correct horse battery staple";
const accounts = {};

/** The text of the mail to `email` sent after `since` messages had been sent.
 * A request may leave its mail queued, as the mail worker sends it later. */
async function mailAfter(since, email) {
  await world.mail.retryPending();
  const message = world.mails.slice(since).find((m) => m.recipient === email);
  assert.ok(message, `no mail to ${email}`);
  return message.text;
}
const otpIn = (text) => text.match(/Use (\d{8}) to/)[1];
const tokenIn = (text) => text.match(/token is ([\w-]+\.\d{8})\./)[1];

/** A success answer: the request is made, must be HTTP 200 and is returned. */
async function succeeds(nsid, options) {
  const seen = conformance.violations.length;
  const response = await world.call(nsid, options);
  assert.equal(
    response.status,
    200,
    `${nsid}: ${response.body?.error} ${response.body?.message}`,
  );
  assert.deepEqual(conformance.violations.slice(seen), []);
  return response.body;
}

/** A refusal: the status and error name the client receives. */
async function refused(nsid, options) {
  const { status, body } = await world.call(nsid, options);
  return { status, error: body?.error };
}

/** Signs up through the emailed code, as a client of the stock API does. */
async function signUp(label) {
  const email = `${label}@example.com`;
  const handle = `${label}.example.test`;
  const since = world.mails.length;
  await succeeds("org.hypercerts.entryway.signup.requestCode", {
    body: { email },
  });
  const session = await succeeds("com.atproto.server.createAccount", {
    body: {
      email,
      handle,
      password,
      verificationCode: otpIn(await mailAfter(since, email)),
    },
  });
  return { ...session, email, handle };
}

const signIn = (account, pass = password) =>
  succeeds("com.atproto.server.createSession", {
    body: { identifier: account.email, password: pass },
  });

const asSession = (session) => ({ authorization: bearer(session.accessJwt) });
const asAdmin = () => ({
  authorization: adminBasic(world.config.adminPassword),
});

/** Ends the life of the challenge a mailed token names. */
async function expire(token) {
  const id = token.split(".")[0];
  await world.db.set("security:challenges", id, {
    ...(await world.db.get("security:challenges", id)),
    expiresAt: Date.now() - 1,
  });
}

test("a new account, its sessions and the server description", async () => {
  const alice = (accounts.alice = await signUp("alice"));
  assert.ok(world.stock.accounts.has(alice.did));
  const signedIn = await signIn(alice);
  await succeeds("com.atproto.server.getSession", asSession(signedIn));
  const refreshed = await succeeds("com.atproto.server.refreshSession", {
    method: "POST",
    authorization: bearer(signedIn.refreshJwt),
  });
  await succeeds("com.atproto.server.deleteSession", {
    method: "POST",
    authorization: bearer(refreshed.refreshJwt),
  });
  const described = await succeeds("com.atproto.server.describeServer");
  assert.deepEqual(described.availableUserDomains, [".example.test"]);
});

test("app passwords and invite codes", async () => {
  const { alice } = accounts;
  const session = await signIn(alice);
  const invite = await succeeds("com.atproto.server.createInviteCode", {
    ...asAdmin(),
    body: { useCount: 2, forAccount: alice.did },
  });
  const invites = await succeeds(
    "com.atproto.server.getAccountInviteCodes",
    asSession(session),
  );
  assert.deepEqual(
    invites.codes.map(({ code }) => code),
    [invite.code],
  );
  const created = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(session),
    body: { name: "contract-bot" },
  });
  const listed = await succeeds(
    "com.atproto.server.listAppPasswords",
    asSession(session),
  );
  assert.deepEqual(
    listed.passwords.map(({ name }) => name),
    [created.name],
  );
  await succeeds("com.atproto.server.revokeAppPassword", {
    ...asSession(session),
    body: { name: created.name },
  });
});

test("email confirmation and change", async () => {
  const erin = await signUp("erin");
  let since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailConfirmation", {
    method: "POST",
    ...asSession(erin),
  });
  await succeeds("com.atproto.server.confirmEmail", {
    ...asSession(erin),
    body: {
      email: erin.email,
      token: tokenIn(await mailAfter(since, erin.email)),
    },
  });
  since = world.mails.length;
  const pending = await succeeds("com.atproto.server.requestEmailUpdate", {
    method: "POST",
    ...asSession(erin),
  });
  assert.equal(pending.tokenRequired, true);
  const oldToken = tokenIn(await mailAfter(since, erin.email));
  since = world.mails.length;
  await succeeds("com.atproto.server.updateEmail", {
    ...asSession(erin),
    body: { email: "erin-new@example.com", token: oldToken },
  });
  await succeeds("com.atproto.server.confirmEmail", {
    ...asSession(erin),
    body: {
      email: "erin-new@example.com",
      token: tokenIn(await mailAfter(since, "erin-new@example.com")),
    },
  });
});

test("password reset", async () => {
  const frank = await signUp("frank");
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestPasswordReset", {
    body: { email: frank.email },
  });
  await succeeds("com.atproto.server.resetPassword", {
    body: {
      token: tokenIn(await mailAfter(since, frank.email)),
      password: `${password} again`,
    },
  });
});

test("deactivation, reactivation and account status", async () => {
  const grace = await signUp("grace");
  const session = await signIn(grace);
  await succeeds("com.atproto.server.checkAccountStatus", asSession(session));
  await succeeds("com.atproto.server.deactivateAccount", {
    ...asSession(session),
    body: {},
  });
  await succeeds("com.atproto.server.activateAccount", {
    method: "POST",
    ...asSession(await signIn(grace)),
  });
});

test("an account deletes itself with an emailed token", async () => {
  const heidi = await signUp("heidi");
  const since = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(heidi),
  });
  await succeeds("com.atproto.server.deleteAccount", {
    body: {
      did: heidi.did,
      password,
      token: tokenIn(await mailAfter(since, heidi.email)),
    },
  });
});

test("handles, PLC operations and signing keys", async () => {
  const ivan = await signUp("ivan");
  const session = await signIn(ivan);
  const resolved = await succeeds("com.atproto.identity.resolveHandle", {
    query: { handle: ivan.handle },
  });
  assert.equal(resolved.did, ivan.did);
  await succeeds("com.atproto.identity.updateHandle", {
    ...asSession(session),
    body: { handle: "ivan-two.example.test" },
  });
  const since = world.mails.length;
  await succeeds("com.atproto.identity.requestPlcOperationSignature", {
    method: "POST",
    ...asSession(session),
  });
  const { operation } = await succeeds(
    "com.atproto.identity.signPlcOperation",
    {
      ...asSession(session),
      body: { token: otpIn(await mailAfter(since, ivan.email)) },
    },
  );
  await succeeds("com.atproto.identity.submitPlcOperation", {
    ...asSession(session),
    body: { operation },
  });
  await succeeds("com.atproto.server.reserveSigningKey", { body: {} });
});

test("operator methods", async () => {
  const judy = await signUp("judy");
  await succeeds("com.atproto.admin.sendEmail", {
    ...asAdmin(),
    body: {
      recipientDid: judy.did,
      senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      content: "Your report was received",
    },
  });
  assert.deepEqual(
    await succeeds("com.atproto.admin.updateAccountEmail", {
      ...asAdmin(),
      body: { account: judy.did, email: "judy-new@example.com" },
    }),
    {
      did: judy.did,
      email: "judy-new@example.com",
      reauthenticationRequired: true,
    },
  );
  await succeeds("com.atproto.admin.updateAccountPassword", {
    ...asAdmin(),
    body: { did: judy.did, password: `${password} by an operator` },
  });
  const subject = { $type: "com.atproto.admin.defs#repoRef", did: judy.did };
  await succeeds("com.atproto.admin.updateSubjectStatus", {
    ...asAdmin(),
    body: { subject, takedown: { applied: true, ref: "case-1" } },
  });
  const status = await succeeds("com.atproto.admin.getSubjectStatus", {
    ...asAdmin(),
    query: { did: judy.did },
  });
  assert.equal(status.takedown.applied, true);
});

test("temporary methods", async () => {
  const session = await signIn(accounts.alice);
  await succeeds("com.atproto.temp.checkSignupQueue", asSession(session));
  const { ref } = await succeeds(
    "org.hypercerts.entryway.admin.registerScopeReference",
    { ...asAdmin(), body: { scope: "atproto transition:generic" } },
  );
  await succeeds("com.atproto.temp.dereferenceScope", {
    query: { scope: ref },
  });
  await succeeds("com.atproto.temp.requestPhoneVerification", {
    body: { phoneNumber: "+15555550100" },
  });
});

test("error names no other test asserted reach the client through the application's error handler", async () => {
  const karl = await signUp("karl");
  const session = await signIn(karl);
  assert.deepEqual(
    await refused("com.atproto.server.confirmEmail", {
      ...asSession(session),
      body: { email: "other@example.com", token: "id.12345678" },
    }),
    { status: 400, error: "InvalidEmail" },
  );

  let since = world.mails.length;
  await succeeds("com.atproto.server.requestEmailUpdate", {
    method: "POST",
    ...asSession(session),
  });
  const update = (token) => ({
    ...asSession(session),
    body: { email: "karl-new@example.com", token },
  });
  assert.deepEqual(
    await refused(
      "com.atproto.server.updateEmail",
      update("unknown-challenge.12345678"),
    ),
    { status: 400, error: "InvalidToken" },
  );
  const emailToken = tokenIn(await mailAfter(since, karl.email));
  await expire(emailToken);
  assert.deepEqual(
    await refused("com.atproto.server.updateEmail", update(emailToken)),
    { status: 400, error: "ExpiredToken" },
  );

  since = world.mails.length;
  await succeeds("com.atproto.server.requestPasswordReset", {
    body: { email: karl.email },
  });
  const resetToken = tokenIn(await mailAfter(since, karl.email));
  await expire(resetToken);
  assert.deepEqual(
    await refused("com.atproto.server.resetPassword", {
      body: { token: resetToken, password: `${password} once more` },
    }),
    { status: 400, error: "ExpiredToken" },
  );

  since = world.mails.length;
  await succeeds("com.atproto.server.requestAccountDelete", {
    method: "POST",
    ...asSession(session),
  });
  const deleteToken = tokenIn(await mailAfter(since, karl.email));
  await expire(deleteToken);
  assert.deepEqual(
    await refused("com.atproto.server.deleteAccount", {
      body: { did: karl.did, password, token: deleteToken },
    }),
    { status: 400, error: "ExpiredToken" },
  );
});

test("refusals, declared by the lexicons or listed as differences", async () => {
  const { alice } = accounts;
  const session = await signIn(alice);
  const since = world.mails.length;
  await succeeds("org.hypercerts.entryway.signup.requestCode", {
    body: { email: "newcomer@example.com" },
  });
  const code = otpIn(await mailAfter(since, "newcomer@example.com"));
  const newcomer = (extra) => ({
    body: {
      email: "newcomer@example.com",
      handle: "newcomer.example.test",
      password,
      verificationCode: code,
      ...extra,
    },
  });
  const appPassword = await succeeds("com.atproto.server.createAppPassword", {
    ...asSession(session),
    body: { name: "refusals" },
  });
  const appSession = await succeeds("com.atproto.server.createSession", {
    body: { identifier: alice.email, password: appPassword.password },
  });
  const mallory = await signUp("mallory");
  const takedown = {
    subject: { $type: "com.atproto.admin.defs#repoRef", did: mallory.did },
    takedown: { applied: true },
  };
  // The PDS is down for the one call that carries the takedown to it.
  world.stock.failNext("com.atproto.admin.updateSubjectStatus");
  const refusals = [
    [
      "server.createAccount",
      newcomer({ verificationCode: "00000000" }),
      400,
      "InvalidToken",
    ],
    [
      "server.createAccount",
      newcomer({ email: "not an email" }),
      400,
      "InvalidEmail",
    ],
    [
      "server.createAccount",
      newcomer({ handle: alice.handle }),
      409,
      "HandleNotAvailable",
    ],
    [
      "server.createSession",
      { body: { identifier: alice.email, password: "wrong wrong wrong" } },
      401,
      "AuthenticationRequired",
    ],
    ["server.getSession", {}, 401, "AuthRequired"],
    [
      "server.getSession",
      { authorization: "Bearer nonsense" },
      401,
      "InvalidToken",
    ],
    ["server.createInviteCode", { body: { useCount: 1 } }, 401, "AuthRequired"],
    [
      "server.createAppPassword",
      { ...asSession(appSession), body: { name: "escalation" } },
      403,
      "InsufficientScope",
    ],
    [
      "server.resetPassword",
      { body: { token: "id.12345678", password: "short" } },
      400,
      "InvalidPassword",
    ],
    [
      "server.reserveSigningKey",
      { body: { pdsId: "untrusted" } },
      409,
      "AccountUnavailable",
    ],
    [
      "identity.resolveHandle",
      { query: { handle: "nobody.example.test" } },
      400,
      "HandleNotFound",
    ],
    [
      "identity.updateHandle",
      { ...asSession(session), body: { handle: "grace.example.test" } },
      409,
      "HandleNotAvailable",
    ],
    [
      "identity.signPlcOperation",
      { ...asSession(session), body: { token: "00000000" } },
      400,
      "InvalidToken",
    ],
    [
      "admin.updateAccountPassword",
      { ...asAdmin(), body: { did: alice.did, password: "short" } },
      400,
      "InvalidPassword",
    ],
    [
      "admin.getSubjectStatus",
      { ...asAdmin(), query: { did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz" } },
      404,
      "AccountNotFound",
    ],
    [
      "temp.requestPhoneVerification",
      { body: { phoneNumber: "nope" } },
      400,
      "InvalidPhoneNumber",
    ],
    [
      "temp.dereferenceScope",
      { query: { scope: "ref:unknown" } },
      400,
      "InvalidScopeReference",
    ],
    ["admin.updateSubjectStatus", { body: takedown }, 401, "AuthRequired"],
    [
      "admin.getSubjectStatus",
      { query: { did: mallory.did } },
      401,
      "AuthRequired",
    ],
    [
      "admin.updateSubjectStatus",
      { ...asAdmin(), body: takedown },
      503,
      "PdsTakedownPending",
    ],
  ];
  for (const [name, options, status, error] of refusals)
    assert.deepEqual(
      await refused(`com.atproto.${name}`, options),
      { status, error },
      name,
    );
});

test("every served com.atproto method has a lexicon and a checked success answer", () => {
  const served = servedMethods(world.app);
  assert.ok(served.size > 0);
  const lexiconType = { get: "query", post: "procedure" };
  const problems = [];
  for (const [nsid, verbs] of served) {
    const type = protocol.getDef(nsid)?.type;
    if (!type)
      problems.push(`${nsid}: no lexicon in @atproto/pds ${protocol.version}`);
    else if (verbs.some((verb) => lexiconType[verb] !== type))
      problems.push(`${nsid}: served as ${verbs} but the lexicon is a ${type}`);
    if (!conformance.exercised.has(nsid))
      problems.push(`${nsid}: no success answer was checked`);
  }
  assert.deepEqual(problems, []);
});

test("every difference from the lexicons is listed, and every listed one still happens", () => {
  const observed = new Set(conformance.violations);
  assert.deepEqual(conformance.unexplained(), []);
  assert.deepEqual(
    [...differentErrors.keys()].filter((violation) => !observed.has(violation)),
    [],
    "listed differences no request produces",
  );
  assert.deepEqual(
    [...differentOutput.keys()].filter(
      (nsid) => !conformance.unlistedOutput.has(nsid),
    ),
    [],
    "listed answers no request produces",
  );
});

// The stand-in PDS answers every method itself, so checkAccountStatus and
// reserveSigningKey above relay what it says and show only that Entryway passes
// a conforming answer on. What this checks is what Entryway sends the PDS.
test("Entryway's requests to the PDS conform to the PDS's lexicons", () => {
  assert.deepEqual(world.stock.violations, []);
});

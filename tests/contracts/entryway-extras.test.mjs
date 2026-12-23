import {
  seedRegistry,
  registryAccountResources,
} from "../support/registry-fixture.mjs";
import { openDatabase as openRegistryDatabase } from "../../dist/src/database/connection.js";
import { testDatabaseConfiguration as registryDatabaseConfiguration } from "../support/database-fixture.mjs";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { cidForLex } from "@atproto/lex-cbor";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createProtocolOperations } from "../../dist/src/compose-protocol-operations.mjs";

async function fixture(t, plcMail) {
  const db = await openRegistryDatabase(await registryDatabaseConfiguration());
  t.after(async () => await db.close());
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const repo = await Secp256k1Keypair.create();
  const hosts = [
    {
      id: "pds1",
      did: "did:web:pds1.entryway.atmosbox.test",
      url: "https://pds1.entryway.atmosbox.test",
      internalUrl: "https://pds1.entryway.atmosbox.test/",
    },
  ];
  const seeded = await seedRegistry(db, hosts);
  const placement = seeded.placement(db);
  const config = {
    issuer: "https://entryway.atmosbox.test",
    betterAuthSecret: "protocol-operations-test-secret-at-least-32-characters",
    jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
  };
  const { did, op } = await plc.createOp({
    signingKey: repo.did(),
    rotationKeys: [rotation.did()],
    handle: "alice.entryway.atmosbox.test",
    pds: hosts[0].url,
    signer: rotation,
  });
  const row = {
    did,
    handle: "alice.entryway.atmosbox.test",
    email: "alice@example.com",
    status: "active",
    pdsId: "pds1",
    pdsUrl: new URL(hosts[0].url).toString(),
    pdsRevision: (await seeded.registry.readHost("pds1")).activeRevision,
  };
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
  });
  const accounts = {
    ...registryAccountResources(placement),
    registryVerifier: seeded.verifier,
    custody: createCustodyInventoryStorage(db),
    ownership,
    serialized: (did, perform, intent) =>
      ownership.accountStep(did, intent, perform),
    plcSigner: await Secp256k1MigrationPlcSigner.fromHex(
      Buffer.from(await rotation.export()).toString("hex"),
    ),
    get(id) {
      return [did, row.handle, row.email].includes(id) ? row : null;
    },
    plcClient: {
      async getLastOp() {
        return op;
      },
    },
  };
  const captured = new Map();
  const protocolOperations = await createProtocolOperations({
    plcMail: plcMail ?? {
      async queueOtp(request) {
        return {
          async deliver() {
            captured.set(request.email, request.otp);
          },
        };
      },
    },
    db,
    config,
    accounts,
    registryTransport: (url, options, verifier, maxBytes) => {
      assert.equal(verifier, seeded.verifier);
      assert.equal(maxBytes, 1024 * 1024);
      return fetch(url, options);
    },
  });
  return {
    db,
    config,
    hosts,
    accounts,
    row,
    op,
    rotation,
    protocolOperations,
    captured,
  };
}

test("signup and phone proofs are purpose-bound, single-use, expire and exhaust attempts", async (t) => {
  const { protocolOperations, db, captured } = await fixture(t);
  await protocolOperations.requestSignup({ email: " Alice@Example.COM " });
  const emailToken = captured.get("alice@example.com");
  await protocolOperations.requestPhoneVerification({
    phoneNumber: "+491234567890",
  });
  const phoneToken = (await db.get("sms-outbox", "+491234567890")).otp;
  await assert.rejects(
    async () =>
      await protocolOperations.verifyPhone({
        phoneNumber: "+491234567890",
        token: emailToken,
      }),
    {
      error: "InvalidToken",
    },
  );
  await protocolOperations.verifySignup({
    email: "alice@example.com",
    token: emailToken,
  });
  await assert.rejects(
    async () =>
      await protocolOperations.verifySignup({
        email: "alice@example.com",
        token: emailToken,
      }),
    {
      error: "InvalidToken",
    },
  );
  await protocolOperations.verifyPhone({
    phoneNumber: "+491234567890",
    token: phoneToken,
  });
  await assert.rejects(
    async () =>
      await protocolOperations.verifyPhone({
        phoneNumber: "+491234567890",
        token: phoneToken,
      }),
    {
      error: "InvalidToken",
    },
  );
  await protocolOperations.requestSignup({ email: "attempts@example.com" });
  const exhausted = captured.get("attempts@example.com");
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      async () =>
        await protocolOperations.verifySignup({
          email: "attempts@example.com",
          token: "incorrect",
        }),
      { error: "InvalidToken" },
    );
  await assert.rejects(
    async () =>
      await protocolOperations.verifySignup({
        email: "attempts@example.com",
        token: exhausted,
      }),
    {
      error: "InvalidToken",
    },
  );
  await protocolOperations.requestSignup({ email: "expired@example.com" });
  const token = captured.get("expired@example.com");
  const key = "signup:expired@example.com";
  await db.set("entryway:challenges", key, {
    ...(await db.get("entryway:challenges", key)),
    expiresAt: Date.now() - 1,
  });
  await assert.rejects(
    async () =>
      await protocolOperations.verifySignup({
        email: "expired@example.com",
        token,
      }),
    {
      error: "InvalidToken",
    },
  );
});

test("PLC operation signing requires current authority and a single-use account email proof", async (t) => {
  const { protocolOperations, db, row, rotation, op, captured } =
    await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  await assert.rejects(
    protocolOperations.signPlcOperation(row, { token, services: {} }),
    {
      error: "InvalidPlcOperation",
    },
  );
  const userRecovery = await Secp256k1Keypair.create();
  const { operation } = await protocolOperations.signPlcOperation(row, {
    token,
    rotationKeys: [userRecovery.did()],
    services: {
      atproto_pds: {
        type: "AtprotoPersonalDataServer",
        endpoint: "https://new-pds.example.com",
      },
    },
  });
  await plc.assureValidSig([rotation.did()], operation);
  assert.deepEqual(operation.rotationKeys, [userRecovery.did()]);
  assert.equal(
    operation.services.atproto_pds.endpoint,
    "https://new-pds.example.com",
  );
  assert.equal(operation.prev, String(await cidForLex(op)));
  await assert.rejects(protocolOperations.signPlcOperation(row, { token }), {
    error: "InvalidToken",
  });
  const history = await createCustodyInventoryStorage(db).getHistory(row.did);
  assert.equal(history.length, 1);
  assert.equal(history[0].kind, "signed");
  assert.equal(history[0].operation.sig, undefined);
  assert.deepEqual(history[0].operation.rotationKeys, operation.rotationKeys);
});

test("PLC authorization commits wrong guesses and rolls back proof when history fails", async (t) => {
  const { protocolOperations, db, row, captured } = await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  const challengeKey = `plc-operation:${row.did}:${row.email}`;
  await assert.rejects(
    protocolOperations.signPlcOperation(row, { token: "wrong" }),
    { error: "InvalidToken" },
  );
  assert.equal((await db.get("entryway:challenges", challengeKey)).attempts, 1);
  const insert = db.insert.bind(db);
  db.insert = async (table, ...args) => {
    if (table === "custody_history") throw new Error("History unavailable");
    return insert(table, ...args);
  };
  await assert.rejects(
    protocolOperations.signPlcOperation(row, { token }),
    /History unavailable/,
  );
  assert.ok(await db.get("entryway:challenges", challengeKey));
  assert.equal(
    (await createCustodyInventoryStorage(db).getHistory(row.did)).length,
    0,
  );
  db.insert = insert;
  await protocolOperations.signPlcOperation(row, { token });
  assert.equal(await db.get("entryway:challenges", challengeKey), null);
});

test("concurrent PLC releases consume one proof and response loss requires fresh confirmation", async (t) => {
  const { protocolOperations, db, row, captured } = await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  const outcomes = await Promise.allSettled([
    protocolOperations.signPlcOperation(row, { token }),
    protocolOperations.signPlcOperation(row, { token }),
  ]);
  assert.equal(
    outcomes.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    outcomes.filter((result) => result.status === "rejected").length,
    1,
  );
  // Discarding the successful response cannot make its spent proof reusable.
  await assert.rejects(protocolOperations.signPlcOperation(row, { token }), {
    error: "InvalidToken",
  });
  assert.equal(
    (await createCustodyInventoryStorage(db).getHistory(row.did)).length,
    1,
  );
});

test("PLC signing rejects unknown fields, invalid endpoint URLs and keys without consuming a valid proof", async (t) => {
  const { protocolOperations, row, captured } = await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  await assert.rejects(
    protocolOperations.signPlcOperation(row, { token, did: "did:plc:other" }),
    {
      error: "InvalidRequest",
    },
  );
  for (const endpoint of [
    "http://private.example",
    "https://user:password@new-pds.example",
    "https://new-pds.example/#fragment",
  ])
    await assert.rejects(
      protocolOperations.signPlcOperation(row, {
        token,
        services: {
          atproto_pds: { type: "AtprotoPersonalDataServer", endpoint },
        },
      }),
      { error: "InvalidPlcOperation" },
    );
  await assert.rejects(
    protocolOperations.signPlcOperation(row, {
      token,
      rotationKeys: ["did:key:invalid"],
    }),
    {
      error: "InvalidPlcOperation",
    },
  );
  await protocolOperations.signPlcOperation(row, { token });
});

test("password reset invalidates outstanding PLC signatures even through fresh PDS service authorization", async (t) => {
  const { protocolOperations, db, row, captured } = await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const staleCode = captured.get(row.email);
  // account-security increments this durable epoch on recovery/reset/revocation.
  // A PDS can still issue a fresh service JWT from a stateless old access token.
  await db.set("security:versions", row.did, 1);
  await assert.rejects(
    protocolOperations.signPlcOperation(row, { token: staleCode }),
    {
      error: "InvalidToken",
    },
  );
  assert.equal((await db.list("events")).length, 0);
  await protocolOperations.requestPlcOperationSignature(row);
  const key = `plc-operation:${row.did}:${row.email}`;
  const current = await db.get("entryway:challenges", key);
  const { did, version, ...unversioned } = current;
  await db.set("entryway:challenges", key, unversioned);
  await assert.rejects(
    protocolOperations.signPlcOperation(row, {
      token: captured.get(row.email),
    }),
    {
      error: "InvalidToken",
    },
  );
  await db.set("entryway:challenges", key, current);
  await protocolOperations.signPlcOperation(row, {
    token: captured.get(row.email),
  });
});

test("PLC signing rechecks email authority and deletion after asynchronous directory resolution", async (t) => {
  const { protocolOperations, accounts, db, row, op, captured } =
    await fixture(t);
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  const authenticatedSnapshot = { ...row };
  let release, entered;
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  accounts.plcClient.getLastOp = () =>
    new Promise((resolve) => {
      release = resolve;
      entered();
    });
  const signing = protocolOperations.signPlcOperation(authenticatedSnapshot, {
    token,
  });
  await reached;
  row.email = "new-owner@example.com";
  release(op);
  await assert.rejects(signing, { error: "InvalidToken" });
  assert.equal((await db.list("events")).length, 0);
  accounts.plcClient.getLastOp = async () => op;
  row.email = authenticatedSnapshot.email;
  row.status = "deleted";
  await assert.rejects(protocolOperations.signPlcOperation(row, { token }), {
    error: "InvalidToken",
  });
});

test("pending migration blocks PLC request, signing and submission including work already awaiting the directory", async (t) => {
  const { protocolOperations, accounts, db, row, op, captured } =
    await fixture(t);
  let migrationPending = false;
  accounts.assertNoMigration = (did) => {
    assert.equal(did, row.did);
    if (migrationPending)
      throw Object.assign(new Error("Finish the pending migration first"), {
        error: "MigrationPending",
        status: 409,
      });
  };
  await protocolOperations.requestPlcOperationSignature(row);
  const token = captured.get(row.email);
  let release, entered;
  const reached = new Promise((resolve) => {
    entered = resolve;
  });
  accounts.plcClient.getLastOp = () =>
    new Promise((resolve) => {
      release = resolve;
      entered();
    });
  const signing = protocolOperations.signPlcOperation(row, { token });
  await reached;
  migrationPending = true;
  release(op);
  await assert.rejects(signing, { error: "MigrationPending" });
  await assert.rejects(
    async () => await protocolOperations.requestPlcOperationSignature(row),
    { error: "MigrationPending" },
  );
  await assert.rejects(protocolOperations.signPlcOperation(row, { token }), {
    error: "MigrationPending",
  });
  await assert.rejects(
    protocolOperations.submitPlcOperation(row, { operation: op }),
    {
      error: "MigrationPending",
    },
  );
  assert.equal((await db.list("events")).length, 0);
  assert.ok(
    await db.get(
      "entryway:challenges",
      `plc-operation:${row.did}:${row.email}`,
    ),
  );
  migrationPending = false;
  accounts.plcClient.getLastOp = async () => op;
  await protocolOperations.signPlcOperation(row, { token });
});

test("stock invite available is total capacity; used and disabled codes are filtered consistently", async (t) => {
  const { protocolOperations, db, row } = await fixture(t);
  const { code } = await protocolOperations.createInviteCode({
    useCount: 2,
    forAccount: row.did,
  });
  await protocolOperations.reserveInvite(code, "first@example.com");
  await protocolOperations.reserveInvite(undefined, " First@Example.COM ");
  await protocolOperations.completeInvite({
    email: "first@example.com",
    did: row.did,
  });
  await protocolOperations.completeInvite({
    email: "first@example.com",
    did: row.did,
  });
  let result = (
    await protocolOperations.getAccountInviteCodes(row, { includeUsed: false })
  ).codes;
  assert.equal(result.length, 1);
  assert.equal(
    result[0].available,
    2,
    "available denotes total uses allowed in the stock PDS contract",
  );
  assert.equal(result[0].uses.length, 1);
  await protocolOperations.reserveInvite(code, "second@example.com");
  await protocolOperations.completeInvite({
    email: "second@example.com",
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
  });
  assert.equal(
    (
      await protocolOperations.getAccountInviteCodes(row, {
        includeUsed: false,
      })
    ).codes.length,
    0,
  );
  await assert.rejects(
    async () =>
      await protocolOperations.reserveInvite(code, "third@example.com"),
    {
      error: "InvalidInviteCode",
    },
  );
  const disabled = (
    await protocolOperations.createInviteCode({
      useCount: 1,
      forAccount: row.did,
    })
  ).code;
  await db.set("entryway:invites", disabled, {
    ...(await db.get("entryway:invites", disabled)),
    disabled: true,
  });
  result = (
    await protocolOperations.getAccountInviteCodes(row, { includeUsed: true })
  ).codes;
  assert.equal(
    result.some((invite) => invite.code === disabled),
    false,
  );
});

test("scope references are content-addressed, stable and cannot silently fall back on missing scopes", async (t) => {
  const { protocolOperations } = await fixture(t);
  const scope = "atproto repo:org.hypercerts.spike.note?action=create";
  const first = await protocolOperations.registerScope(scope);
  const second = await protocolOperations.registerScope(scope);
  assert.equal(first.ref, second.ref);
  assert.equal(first.ref, `ref:${await cidForLex(scope)}`);
  assert.deepEqual(await protocolOperations.dereferenceScope(first.ref), {
    scope,
  });
  await assert.rejects(
    async () => await protocolOperations.dereferenceScope("ref:missing"),
    { error: "InvalidScopeReference" },
  );
  await assert.rejects(protocolOperations.registerScope("transition:generic"), {
    error: "InvalidScope",
  });
  await assert.rejects(protocolOperations.registerScope("ref:some atproto"), {
    error: "InvalidScope",
  });
});

test("account inspection and PLC submission use short target-PDS tokens and propagate stock rejections", async (t) => {
  const { protocolOperations, row, hosts } = await fixture(t);
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("com.atproto.identity.submitPlcOperation"))
      return Response.json(
        {
          error: "InvalidRequest",
          message: "Incorrect endpoint on atproto_pds service",
        },
        { status: 400 },
      );
    return Response.json({ activated: true, validDid: true });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  assert.deepEqual(await protocolOperations.checkAccountStatus(row), {
    activated: true,
    validDid: true,
  });
  await assert.rejects(
    protocolOperations.submitPlcOperation(row, { operation: { services: {} } }),
    {
      error: "InvalidRequest",
    },
  );
  await protocolOperations.requestPlcOperationSignature(row);
  for (const { url, init } of calls) {
    assert.equal(new URL(url).origin, new URL(hosts[0].internalUrl).origin);
    const token = init.headers.authorization.slice(7);
    assert.deepEqual(decodeProtectedHeader(token), {
      alg: "ES256K",
      typ: "at+jwt",
    });
    const payload = decodeJwt(token);
    assert.equal(payload.sub, row.did);
    assert.equal(payload.aud, hosts[0].did);
    assert.equal(payload.scope, "com.atproto.access");
    assert.equal(payload.exp - payload.iat, 30);
    // Redirect rejection belongs to registryPdsFetch, not Fetch options;
    // this controlled seam asserts its verifier and response bound above.
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("internal account token lasts exactly 30 seconds even when the clock crosses a second between reads", async (t) => {
  const { protocolOperations, row, config } = await fixture(t);
  const original = globalThis.fetch;
  const RealDate = Date;
  let now = 1700000000999;
  const tokens = [];
  globalThis.fetch = async (url, init) => {
    tokens.push(init.headers.authorization.slice(7));
    return Response.json({ activated: true, validDid: true });
  };
  globalThis.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length ? args : [(now += 1000)]));
    }
    static now() {
      return (now += 1000);
    }
  };
  t.after(() => {
    globalThis.fetch = original;
    globalThis.Date = RealDate;
  });
  await protocolOperations.checkAccountStatus(row);
  globalThis.Date = RealDate;
  assert.equal(tokens.length, 1);
  const { kty, crv, x, y, alg } = config.jwtJwk;
  const { iat } = decodeJwt(tokens[0]);
  const { payload } = await jwtVerify(
    tokens[0],
    await importJWK({ kty, crv, x, y, alg }, "ES256K"),
    { currentDate: new Date(iat * 1000) },
  );
  assert.equal(payload.exp - payload.iat, 30);
});

const staleHead = "If-Match does not match the most recent operation";
async function lostSubmission(t, { headAfterLoss }) {
  const { protocolOperations, row, accounts, db, op } = await fixture(t);
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const prev = (await cidForLex(op)).toString();
  const operation = { ...op, prev, sig: "retried-signature" };
  const operationCid = (await cidForLex(operation)).toString();
  const third = { ...op, prev, sig: "third-signature" };
  let sends = 0;
  let respond = () => {
    throw new DOMException("Controlled timeout", "TimeoutError");
  };
  globalThis.fetch = async (url) => {
    if (!String(url).endsWith("com.atproto.identity.submitPlcOperation"))
      return Response.json({});
    sends++;
    return respond();
  };
  const store = createOperationOwnershipStore(db);
  const submit = () =>
    protocolOperations.submitPlcOperation(row, { operation });
  const head = headAfterLoss({ op, operation, third });
  accounts.plcClient.getLastOp = async () => head.current;
  await assert.rejects(submit());
  const first = await store.pendingExternal(row.did);
  assert.equal(first.state, "dispatched");
  await assert.rejects(submit(), { code: "OperationRecoveryRequired" });
  assert.equal(sends, 1);
  await store.approveRecovery({
    operationId: first.operationId,
    externalAttemptId: first.id,
    executionAttemptId: first.executionAttemptId,
    target: first.target,
    dispatcherIsolationReference: "fixture:old-continuation-completed",
    upstreamDrainReference: "fixture:remote-completion-barrier",
    action: "retry-if-safe",
  });
  return {
    store,
    db,
    row,
    first,
    protocolOperations,
    submit,
    operationCid,
    sends: () => sends,
    respond: (next) => {
      respond = next;
    },
  };
}

test("a landed submission whose response was lost is acknowledged by observation and never re-sent or rejected", async (t) => {
  const f = await lostSubmission(t, {
    headAfterLoss: ({ operation }) => ({ current: operation }),
  });
  await f.submit();
  assert.equal(f.sends(), 1);
  const rows = await f.db.read("external_operation_attempts");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, f.first.id);
  assert.equal(rows[0].state, "acknowledged");
  assert.equal(await f.store.pendingExternal(f.row.did), null);
});

test("an unapplied lost submission is retried once and a stale-predecessor answer settles that retry", async (t) => {
  const f = await lostSubmission(t, {
    headAfterLoss: ({ op }) => ({ current: op }),
  });
  f.respond(() =>
    Response.json(
      { error: "InvalidRequest", message: staleHead },
      { status: 400 },
    ),
  );
  await assert.rejects(f.submit(), { error: "InvalidRequest" });
  assert.equal(f.sends(), 2);
  const rows = await f.db.read("external_operation_attempts");
  assert.equal(rows.length, 2);
  const retry = rows.find((r) => r.id !== f.first.id);
  assert.equal(retry.state, "rejected");
  assert.deepEqual(JSON.parse(retry.result), {
    status: 400,
    error: "InvalidRequest",
    reason: "stale-predecessor",
  });
  assert.deepEqual(JSON.parse(rows.find((r) => r.id === f.first.id).result), {
    recovery: "unapplied",
  });
  assert.equal(await f.store.pendingExternal(f.row.did), null);
  assert.equal((await f.db.read("operation_admissions")).length, 0);
  await f.protocolOperations.requestPlcOperationSignature(f.row);
});

test("a diverged lost submission is not sent after approval and stays pending", async (t) => {
  const f = await lostSubmission(t, {
    headAfterLoss: ({ third }) => ({ current: third }),
  });
  await assert.rejects(f.submit(), { code: "OperationRecoveryRequired" });
  assert.equal(f.sends(), 1);
  assert.equal((await f.store.pendingExternal(f.row.did)).id, f.first.id);
});

test("parallel protocol attempt reservations preserve the configured limit", async (t) => {
  const { protocolOperations, db } = await fixture(t);
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      protocolOperations.rateLimit("parallel", 3),
    ),
  );
  assert.equal(
    attempts.filter((result) => result.status === "fulfilled").length,
    3,
  );
  assert.ok(
    attempts
      .filter((result) => result.status === "rejected")
      .every((result) => result.reason.error === "RateLimitExceeded"),
  );
  assert.equal((await db.get("entryway:limits", "parallel")).count, 3);
});

test("challenge mail queues atomically and dispatches only after commit", async (t) => {
  let db, row;
  let delivered = 0;
  let failQueue = false;
  const f = await fixture(t, {
    async queueOtp(request) {
      if (request.type === "signup")
        return {
          async deliver() {
            delivered++;
          },
        };
      assert.equal(request.type, "plc-operation");
      await db.set("fixture:queued-mail", request.email, {
        type: request.type,
      });
      if (failQueue) throw new Error("Injected queue failure");
      return {
        async deliver() {
          assert.ok(
            await db.get(
              "entryway:challenges",
              `plc-operation:${row.did}:${row.email}`,
            ),
          );
          delivered++;
        },
      };
    },
  });
  ({ db, row } = f);
  failQueue = true;
  await assert.rejects(
    f.protocolOperations.requestPlcOperationSignature(row),
    /queue failure/,
  );
  assert.equal(
    await db.get(
      "entryway:challenges",
      `plc-operation:${row.did}:${row.email}`,
    ),
    null,
  );
  assert.equal(await db.get("fixture:queued-mail", row.email), null);
  assert.equal(delivered, 0);
  failQueue = false;
  await f.protocolOperations.requestPlcOperationSignature(row);
  assert.equal(delivered, 1);
  assert.ok(await db.get("fixture:queued-mail", row.email));
  await f.protocolOperations.requestSignup({ email: "unchanged@example.com" });
  assert.equal(delivered, 2);
});

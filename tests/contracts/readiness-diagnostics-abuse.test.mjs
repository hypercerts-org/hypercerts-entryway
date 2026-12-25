import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import express from "express";
import { Secp256k1Keypair } from "@atproto/crypto";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { createRegistryBootstrap } from "../../dist/src/compose-registry-bootstrap.mjs";
import { pdsPublicTrust } from "../../dist/src/features/pds-registry/trust.mjs";
import { createApp } from "../../dist/src/app.mjs";
import { createLifecycle } from "../../dist/src/http/lifecycle.js";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import {
  normalizeClientIp,
  createRateLimit,
} from "../../dist/src/accounts/rate-limit.js";
import {
  classifyExternalAttempt,
  createOperationOwnership,
  noExternalResult,
} from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { ArrivalPdsClient } from "../../dist/src/pds/arrival-client.js";
import { requestFailureEvent } from "../../dist/src/logging/request-event.js";
import { createAccountAuthority } from "../../dist/src/database/drizzle/account-authority.mjs";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createProtocolChallenges } from "../../dist/src/accounts/challenges.mjs";
import { createAccountConsole } from "../../dist/src/http/account-console.mjs";
import { errorText as adminErrorText } from "../../dist/src/features/admin/pages.js";
import { createAdminAuthFailureGuard } from "../../dist/src/http/instance-status.js";
import { HttpError } from "../../dist/src/http/http-error.mjs";

async function createFullTestApp(t, overrides = {}) {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const jwtJwk = {
    ...generateKeyPairSync("ec", { namedCurve: "secp256k1" }).privateKey.export(
      { format: "jwk" },
    ),
    alg: "ES256K",
  };
  const config = {
    issuer: "https://entryway.example.test",
    serviceDid: "did:web:entryway.example.test",
    clientUrl: "https://client.example.test",
    handleDomains: [".example.test"],
    plcUrl: "https://plc.example.test",
    adminPassword: "entryway-secret-admin-pw",
    betterAuthSecret: randomBytes(32).toString("hex"),
    dpopSecret: randomBytes(32).toString("hex"),
    jwtJwk,
    jwtPublicHex: `04${Buffer.from(jwtJwk.x, "base64url").toString("hex")}${Buffer.from(jwtJwk.y, "base64url").toString("hex")}`,
    plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
    plcRotationKeyDid: rotation.did(),
    plcRecoveryKeyDid: offline.did(),
    database: {
      backend: db.schemaIdentity.backend,
      mode:
        db.schemaIdentity.backend === "postgresql"
          ? "multi-node"
          : "single-node",
    },
    mail: { mode: "private", host: "127.0.0.1", port: 2525 },
    pdsHealth: { intervalMs: 10_000, timeoutMs: 3_000 },
    ...overrides.config,
  };
  const seeded = await seedRegistry(
    db,
    [
      {
        id: "pds1",
        did: "did:web:pds1.example.test",
        url: "https://pds1.example.test/",
      },
    ],
    { trust: pdsPublicTrust(config) },
  );
  let dbProbeEnabled = true;
  const origProbe = db.probe.bind(db);
  db.probe = async (timeoutMs) =>
    dbProbeEnabled ? origProbe(timeoutMs) : false;
  const lifecycle = createLifecycle({
    probe: (timeoutMs) => db.probe(timeoutMs),
    configuration: {
      probeTimeoutMs: 2_000,
      shutdownTimeoutMs: 15_000,
      withdrawalMs: 5_000,
    },
  });
  lifecycle.initialize();
  const outbox = createMailOutbox(db);
  const mail = createMailFeature({
    outbox,
    workerId: lifecycle.instanceId,
    transport: {
      async send() {
        return { messageId: "test-msg" };
      },
    },
  });
  const registryRuntime = createRegistryBootstrap({
    db,
    config,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
  });
  const { app } = await createApp({
    config,
    db,
    mail,
    lifecycle,
    registryKeyring: seeded.keyring,
    registryTargets: seeded.verifier,
    registryRuntime,
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const call = (path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method,
          headers: {
            host: "entryway.example.test",
            ...(payload !== undefined
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                }
              : {}),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => {
            resolve({
              status: res.statusCode,
              headers: {
                get: (name) => {
                  const val = res.headers[name.toLowerCase()];
                  return Array.isArray(val) ? val.join(", ") : (val ?? null);
                },
              },
              text: async () => text,
              json: async () => JSON.parse(text),
            });
          });
        },
      );
      req.on("error", reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  const adminHeader = (password = config.adminPassword) => ({
    authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`,
  });
  return {
    db,
    config,
    lifecycle,
    outbox,
    mail,
    call,
    adminHeader,
    setDbProbeEnabled: (value) => {
      dbProbeEnabled = value;
    },
  };
}

test("normalizeClientIp strips IPv4-mapped IPv6 and groups IPv6 by /56", () => {
  assert.equal(normalizeClientIp("198.51.100.7"), "198.51.100.7");
  assert.equal(normalizeClientIp("::ffff:198.51.100.7"), "198.51.100.7");
  assert.equal(
    normalizeClientIp("2001:db8:abcd:1201::1"),
    "2001:0db8:abcd:1200::/56",
  );
  assert.equal(
    normalizeClientIp("2001:db8:abcd:12ff:dead:beef::99"),
    "2001:0db8:abcd:1200::/56",
  );
  assert.notEqual(
    normalizeClientIp("2001:db8:abcd:1300::1"),
    "2001:0db8:abcd:1200::/56",
  );
});

test("/_ready distinguishes ready, draining, keyring-unavailable and database-unavailable with dependency and recovery counts", async (t) => {
  const f = await createFullTestApp(t);
  // Host boundary: client origin and unknown hosts receive 404 on /_ready.
  const clientHostRes = await f.call("/_ready", {
    headers: {
      ...f.adminHeader(),
      host: new URL(f.config.clientUrl).hostname,
    },
  });
  assert.equal(clientHostRes.status, 404);
  const unknownHostRes = await f.call("/_ready", {
    headers: { ...f.adminHeader(), host: "unknown.example.test" },
  });
  assert.equal(unknownHostRes.status, 404);
  // Fleet health counts treat unknown-state and superseded-policy rows as unprobed.
  const [policy] = await f.db.read("pds_host_verifier_policies");
  const now = Date.now();
  await f.db.update("pds_host_health", {
    revision: policy.revision,
    state: "unknown",
    failures: 0,
    successes: 1,
    observed_at: now,
    monitor_observed_at: now,
    completed_at: now,
    public_ok: true,
    internal_ok: true,
    policy_generation: policy.generation,
    policy_fingerprint: policy.fingerprint,
  });
  const readyRes = await f.call("/_ready", { headers: f.adminHeader() });
  assert.equal(readyRes.status, 200);
  const readyBody = await readyRes.json();
  assert.equal(readyBody.status, "ready");
  assert.equal(readyBody.reason, null);
  assert.equal(readyBody.dependencies.database.status, "ready");
  assert.equal(readyBody.dependencies.keyring.status, "ready");
  assert.equal(readyBody.dependencies.pdsFleet.healthy, 0);
  assert.equal(readyBody.dependencies.pdsFleet.unhealthy, 0);
  assert.equal(readyBody.dependencies.pdsFleet.unprobed, 1);
  // A stored healthy result from a superseded policy is also counted as unprobed, not healthy.
  await f.db.update("pds_host_health", {
    state: "healthy",
    successes: 2,
    policy_fingerprint: "superseded-policy-fp",
  });
  const supersededSummary = await f.db.diagnosticsSummary();
  assert.equal(supersededSummary.pdsFleet.healthy, 0);
  assert.equal(supersededSummary.pdsFleet.unhealthy, 0);
  assert.equal(supersededSummary.pdsFleet.unprobed, 1);
  assert.equal(readyBody.dependencies.pdsFleet.total, 1);
  assert.equal(readyBody.dependencies.pdsFleet.placementEnabled, 1);
  assert.equal(readyBody.dependencies.mail.failed, 0);
  assert.equal(readyBody.recovery.uncertainExternalAttempts, 0);
  assert.equal(readyBody.recovery.pendingAuthorityOperations, 0);

  // Database unavailable: even if pooled db.get would hang (as pg.Pool does
  // during a real PostgreSQL outage), /_ready returns 503 immediately via the
  // bounded probe and falls back to the in-memory auth guard without stalling.
  f.setDbProbeEnabled(false);
  const origGet = f.db.get.bind(f.db);
  f.db.get = () =>
    new Promise(() => {
      // Simulates a stalled pg.Pool query during a real DB outage.
    });
  const outageStart = Date.now();
  const dbDownRes = await f.call("/_ready", { headers: f.adminHeader() });
  const outageElapsedMs = Date.now() - outageStart;
  assert.equal(dbDownRes.status, 503);
  assert.ok(
    outageElapsedMs < 2_000,
    `/_ready stalled for ${outageElapsedMs}ms during DB outage`,
  );
  const dbDownBody = await dbDownRes.json();
  assert.equal(dbDownBody.status, "unavailable");
  assert.equal(dbDownBody.reason, "database-unavailable");
  assert.equal(dbDownBody.dependencies.database.status, "unavailable");
  assert.equal(dbDownBody.recovery, null);
  assert.equal(
    JSON.stringify(dbDownBody).includes(f.config.adminPassword),
    false,
  );
  // Unauthorized /_ready during DB outage also returns 401 without stalling.
  const unauthOutageStart = Date.now();
  const unauthDownRes = await f.call("/_ready", {
    headers: f.adminHeader("wrong"),
  });
  assert.equal(unauthDownRes.status, 401);
  assert.ok(Date.now() - unauthOutageStart < 2_000);
  f.db.get = origGet;

  // OAuth 503 refusal via lifecycle includes CORS and OAuth-shaped error while DB is down.
  const oauthDown = await f.call("/oauth/token", { method: "POST", body: {} });
  assert.equal(oauthDown.status, 503);
  assert.equal(oauthDown.headers.get("access-control-allow-origin"), "*");
  assert.equal(oauthDown.headers.get("retry-after"), "2");
  const oauthBody = await oauthDown.json();
  assert.equal(oauthBody.error, "temporarily_unavailable");
  assert.ok(oauthBody.error_description);

  // Restore DB, then mark keyring unusable.
  f.setDbProbeEnabled(true);
  f.lifecycle.markUnusable("keyring-unavailable");
  const keyringRes = await f.call("/_ready", { headers: f.adminHeader() });
  assert.equal(keyringRes.status, 503);
  const keyringBody = await keyringRes.json();
  assert.equal(keyringBody.status, "unavailable");
  assert.equal(keyringBody.reason, "keyring-unavailable");
  assert.equal(keyringBody.dependencies.keyring.status, "unusable");

  // Begin drain: /_ready reports draining with 503.
  f.lifecycle.beginDrain();
  const drainRes = await f.call("/_ready", { headers: f.adminHeader() });
  assert.equal(drainRes.status, 503);
  const drainBody = await drainRes.json();
  assert.equal(drainBody.status, "draining");
  assert.equal(drainBody.reason, "draining");
});

test("/_operations/pending, /_operations/status, and /_operations/account-diagnostics expose actionable recovery states without secrets", async (t) => {
  const f = await createFullTestApp(t);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(f.db),
    heartbeatMs: 0,
  });
  const did = "did:plc:diagaccount123456789012";
  // Create an uncertain PLC publication attempt.
  await assert.rejects(
    ownership.run(
      did,
      { kind: "handle", request: { handle: "diag.example.test" } },
      () =>
        ownership.dispatch(
          {
            step: "plc-publish",
            target: "https://plc.example.test",
            method: "com.atproto.identity.submitPlcOperation",
            intent: { did },
          },
          {
            ...noExternalResult,
            send: async () => {
              throw new Error("controlled plc reply drop");
            },
            observe: async () => ({ state: "diverged" }),
          },
        ),
    ),
    /controlled plc reply drop/,
  );

  // Queue and fail a mail outbox entry containing a secret OTP and email to verify redaction.
  const secretOtp = "98765432";
  const secretEmail = "private-recipient@example.test";
  const mailId = randomUUID();
  const now = Date.now();
  await f.outbox.enqueue({
    id: mailId,
    recipient: secretEmail,
    purpose: "sign-in",
    payload: {
      kind: "otp",
      code: secretOtp,
      subject: `Sign-in code ${secretOtp}`,
      text: `Your code is ${secretOtp}`,
      html: `<p>${secretOtp}</p>`,
    },
    state: "queued",
    attemptCount: 0,
    nextAttemptAt: now,
    createdAt: now,
    expiresAt: now + 600_000,
  });
  const claimed = await f.outbox.claimAttempt(
    mailId,
    "worker-diag",
    30_000,
    now,
  );
  assert.ok(claimed);
  await f.outbox.markFailure(claimed, now, null, "unknown");

  // Seed a custody observation with operator-only keys (missing independent user recovery authority).
  await f.db.insert("custody_observations", {
    id: "obs-operator-only",
    did,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      observedAt: "2026-12-24T12:00:00.000Z",
      rotationKeys: [f.config.plcRecoveryKeyDid, f.config.plcRotationKeyDid],
    }),
  });

  // GET /_operations/pending lists uncertain attempt + redacted mail attention item.
  const pendingRes = await f.call("/_operations/pending", {
    headers: f.adminHeader(),
  });
  assert.equal(pendingRes.status, 200);
  const pendingText = await pendingRes.text();
  assert.equal(pendingText.includes(secretOtp), false);
  assert.equal(pendingText.includes(secretEmail), false);
  const pending = JSON.parse(pendingText);
  assert.equal(pending.uncertainAttempts.length, 1);
  assert.equal(
    pending.uncertainAttempts[0].diagnosticCategory,
    "pending-plc-publication",
  );
  assert.equal(pending.pendingOperations.length, 1);
  assert.equal(pending.mailOutbox.summary.failed, 1);
  assert.equal(pending.mailOutbox.summary.deliveryUncertain, 1);
  assert.equal(pending.mailOutbox.attention[0].id, mailId);
  assert.equal(
    pending.mailOutbox.attention[0].lastErrorCode,
    "DeliveryUnknown",
  );

  // POST /_operations/status classifies pending PLC publication.
  const statusRes = await f.call("/_operations/status", {
    method: "POST",
    headers: f.adminHeader(),
    body: { resource: did },
  });
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.status, "recovery-required");
  assert.equal(statusBody.diagnosticCategory, "pending-plc-publication");

  // POST /_operations/account-diagnostics reports missing independent recovery authority.
  const diagRes = await f.call("/_operations/account-diagnostics", {
    method: "POST",
    headers: f.adminHeader(),
    body: { did },
  });
  assert.equal(diagRes.status, 200);
  const diagBody = await diagRes.json();
  assert.equal(diagBody.independentRecovery.hasUserRecoveryKey, false);
  assert.equal(
    diagBody.independentRecovery.reason,
    "missing-independent-recovery-authority",
  );
  assert.match(diagBody.independentRecovery.note, /Whole-authority outages/);

  // Adding a user recovery key changes the diagnostic to independent-user-key-present.
  const userKey = await Secp256k1Keypair.create();
  await f.db.insert("custody_observations", {
    id: "obs-with-user-key",
    did,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      observedAt: "2026-12-24T13:00:00.000Z",
      rotationKeys: [
        userKey.did(),
        f.config.plcRecoveryKeyDid,
        f.config.plcRotationKeyDid,
      ],
    }),
  });
  const diagAfter = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did },
    })
  ).json();
  assert.equal(diagAfter.independentRecovery.hasUserRecoveryKey, true);
  assert.equal(
    diagAfter.independentRecovery.reason,
    "independent-user-key-present",
  );

  // Real CustodyObservation shape (snapshot.headCid + entries[].operation.rotationKeys)
  // is parsed accurately and overrides older entries.
  const realObsDid = "did:plc:realobs1234567890123456";
  await f.db.insert("custody_observations", {
    id: "obs-real-shape",
    did: realObsDid,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      snapshot: {
        headCid: "bafyreicurrenthead",
        observedAt: "2026-12-24T14:00:00.000Z",
      },
      entries: [
        {
          cid: "bafyreioldhead",
          operation: {
            rotationKeys: [userKey.did(), f.config.plcRecoveryKeyDid],
          },
        },
        {
          cid: "bafyreicurrenthead",
          operation: {
            rotationKeys: [
              f.config.plcRecoveryKeyDid,
              f.config.plcRotationKeyDid,
            ],
          },
        },
      ],
    }),
  });
  const realObsDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: realObsDid },
    })
  ).json();
  assert.equal(realObsDiag.independentRecovery.hasUserRecoveryKey, false);
  assert.equal(
    realObsDiag.independentRecovery.reason,
    "missing-independent-recovery-authority",
  );
  assert.equal(
    realObsDiag.independentRecovery.observedAt,
    "2026-12-24T14:00:00.000Z",
  );

  // Multiple custody_operations without observations resolve deterministically
  // by custody_history timestamp (newest operation wins even when CID sorts earlier).
  const multiOpDid = "did:plc:multiop1234567890123456";
  await f.db.insert("custody_operations", {
    did: multiOpDid,
    cid: "bafyreiz-older-with-user-key",
    operation: JSON.stringify({
      prev: null,
      rotationKeys: [
        userKey.did(),
        f.config.plcRecoveryKeyDid,
        f.config.plcRotationKeyDid,
      ],
    }),
  });
  await f.db.insert("custody_operations", {
    did: multiOpDid,
    cid: "bafyreia-newer-operator-only",
    operation: JSON.stringify({
      prev: "bafyreiz-older-with-user-key",
      rotationKeys: [f.config.plcRecoveryKeyDid, f.config.plcRotationKeyDid],
    }),
  });
  await f.db.insert("custody_history", {
    id: "hist-1",
    did: multiOpDid,
    cid: "bafyreiz-older-with-user-key",
    kind: "signed",
    supporting_observation_id: null,
    operation_id: "op-1",
    provenance: "entryway-authorized",
    at: "2026-12-24T10:00:00.000Z",
  });
  await f.db.insert("custody_history", {
    id: "hist-2",
    did: multiOpDid,
    cid: "bafyreia-newer-operator-only",
    kind: "signed",
    supporting_observation_id: null,
    operation_id: "op-2",
    provenance: "entryway-authorized",
    at: "2026-12-24T11:00:00.000Z",
  });
  const multiOpDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: multiOpDid },
    })
  ).json();
  assert.equal(multiOpDiag.independentRecovery.hasUserRecoveryKey, false);
  assert.equal(
    multiOpDiag.independentRecovery.reason,
    "missing-independent-recovery-authority",
  );

  // Without custody_history, PLC prev-chain tip determines the latest operation.
  const chainTipDid = "did:plc:chaintip123456789012345";
  await f.db.insert("custody_operations", {
    did: chainTipDid,
    cid: "bafyreiz-genesis-operator-only",
    operation: JSON.stringify({
      prev: null,
      rotationKeys: [f.config.plcRecoveryKeyDid, f.config.plcRotationKeyDid],
    }),
  });
  await f.db.insert("custody_operations", {
    did: chainTipDid,
    cid: "bafyreia-tip-adds-user-key",
    operation: JSON.stringify({
      prev: "bafyreiz-genesis-operator-only",
      rotationKeys: [
        userKey.did(),
        f.config.plcRecoveryKeyDid,
        f.config.plcRotationKeyDid,
      ],
    }),
  });
  const chainTipDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: chainTipDid },
    })
  ).json();
  assert.equal(chainTipDiag.independentRecovery.hasUserRecoveryKey, true);
  assert.equal(
    chainTipDiag.independentRecovery.reason,
    "independent-user-key-present",
  );

  // An account with neither custody_observations nor custody_operations
  // (including malformed accounts.data JSON) stays custody-unobserved rather
  // than fabricating operator-only custody.
  const unobservedDid = "did:plc:unobserved1234567890123";
  await f.db.insert("accounts", {
    did: unobservedDid,
    email: "unobserved@example.test",
    handle: "unobserved.example.test",
    pds_id: "pds1",
    status: "active",
    data: "{not-valid-json",
    sequence: 99,
    hosting_generation: 1,
  });
  const unobservedDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: unobservedDid },
    })
  ).json();
  assert.equal(unobservedDiag.independentRecovery.hasUserRecoveryKey, null);
  assert.equal(unobservedDiag.independentRecovery.reason, "custody-unobserved");
});

test("shared DB-backed Basic admin auth guard locks out brute force across admin endpoints without counting valid calls", async (t) => {
  const f = await createFullTestApp(t);
  // 35 unauthenticated requests (no Authorization header) stay 401 and do not
  // consume Basic password brute-force budget.
  for (let i = 0; i < 35; i++) {
    const missing = await f.call("/admin/pds-registry/hosts", {
      method: "POST",
      body: {},
    });
    assert.equal(missing.status, 401);
  }
  // 35 valid requests must never trigger a lockout.
  for (let i = 0; i < 35; i++) {
    const ok = await f.call("/_operations/pending", {
      headers: f.adminHeader(),
    });
    assert.equal(ok.status, 200);
  }
  // 30 failed Basic-auth attempts spread across distinct admin surfaces share one DB bucket.
  const targets = [
    { path: "/_operations/pending", method: "GET" },
    { path: "/admin/pds-registry/hosts", method: "GET" },
    { path: "/xrpc/org.hypercerts.entryway.admin.listPdsHosts", method: "GET" },
  ];
  for (let i = 0; i < 30; i++) {
    const target = targets[i % targets.length];
    const res = await f.call(target.path, {
      method: target.method,
      headers: f.adminHeader("wrong-password"),
    });
    assert.equal(res.status, 401);
  }
  // 31st call on any admin endpoint is refused with 429 + Retry-After.
  const locked = await f.call("/admin/pds-registry/hosts", {
    headers: f.adminHeader("wrong-password"),
  });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get("retry-after")) >= 1);
  const lockedOps = await f.call("/_operations/pending", {
    headers: f.adminHeader(),
  });
  assert.equal(lockedOps.status, 429);
  // Missing-Authorization probes on /_ready neither consume ready-auth-ip
  // budget nor return 429 after ready-auth-ip is locked out.
  for (let i = 0; i < 65; i++) {
    const missingReady = await f.call("/_ready");
    assert.equal(missingReady.status, 401);
  }
  const okReady = await f.call("/_ready", { headers: f.adminHeader() });
  assert.equal(okReady.status, 200);
  for (let i = 0; i < 60; i++) {
    const badReady = await f.call("/_ready", {
      headers: f.adminHeader("wrong-password"),
    });
    assert.equal(badReady.status, 401);
  }
  const lockedReady = await f.call("/_ready", { headers: f.adminHeader() });
  assert.equal(lockedReady.status, 429);
  assert.ok(Number(lockedReady.headers.get("retry-after")) >= 1);
  const missingWhileLocked = await f.call("/_ready");
  assert.equal(missingWhileLocked.status, 401);
});

test("unauthenticated server.deleteAccount refuses invalid token before revealing account existence, takedown, or spending victim password budget", async (t) => {
  const f = await createFullTestApp(t);
  const victimDid = "did:plc:victim12345678901234567";
  await f.db.insert("accounts", {
    did: victimDid,
    email: "victim@example.test",
    handle: "victim.example.test",
    pds_id: "pds1",
    status: "active",
    data: JSON.stringify({
      did: victimDid,
      email: "victim@example.test",
      handle: "victim.example.test",
      pdsId: "pds1",
      pdsUrl: "https://pds1.example.test",
      status: "active",
    }),
    sequence: 1,
    hosting_generation: 1,
    takedown_ref: "mod-takedown-1",
    takedown_sync_pending: false,
  });
  // Unauthenticated caller with bogus token on non-existent DID and taken-down victim DID both get uniform 400 InvalidToken.
  const unknownRes = await f.call("/xrpc/com.atproto.server.deleteAccount", {
    method: "POST",
    body: {
      did: "did:plc:doesnotexist12345678901",
      token: "bogus.12345678",
      password: "wrong",
    },
  });
  assert.equal(unknownRes.status, 400);
  assert.equal((await unknownRes.json()).error, "InvalidToken");

  const victimRes = await f.call("/xrpc/com.atproto.server.deleteAccount", {
    method: "POST",
    body: {
      did: victimDid,
      token: "bogus.12345678",
      password: "wrong",
    },
  });
  assert.equal(victimRes.status, 400);
  assert.equal((await victimRes.json()).error, "InvalidToken");
  // Victim's password lockout bucket was NOT touched.
  assert.equal(await f.db.get("legacy:auth-limits", victimDid), null);

  // Per-IP delete-ip limit triggers 429 + Retry-After after 30 calls.
  for (let i = 0; i < 28; i++) {
    const r = await f.call("/xrpc/com.atproto.server.deleteAccount", {
      method: "POST",
      body: { did: victimDid, token: "bogus.12345678", password: "wrong" },
    });
    assert.equal(r.status, 400);
  }
  const limited = await f.call("/xrpc/com.atproto.server.deleteAccount", {
    method: "POST",
    body: { did: victimDid, token: "bogus.12345678", password: "wrong" },
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
});

test("checkStagedReadiness distinguishes missing repo data, missing blobs, and pending DID publication", async () => {
  const makeClient = ({ status, signingKey = "did:key:zGood", blobs = [] }) =>
    new ArrivalPdsClient({
      endpoint: "https://dest.example.test",
      did: "did:plc:stageddiag1234567890123",
      fetch: async (url) => {
        const href = String(url);
        if (href.includes("checkAccountStatus"))
          return new Response(JSON.stringify(status), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (href.includes("getRecommendedDidCredentials"))
          return new Response(
            JSON.stringify({ verificationMethods: { atproto: signingKey } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        return new Response(JSON.stringify({ blobs }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

  await assert.rejects(
    makeClient({
      status: { validDid: false, activated: false, repoCommit: "" },
    }).checkStagedReadiness("Bearer tok", "did:key:zGood", false),
    (err) =>
      err.code === "OperationConflict" &&
      /repository data is missing/i.test(err.message),
  );
  await assert.rejects(
    makeClient({
      status: {
        validDid: false,
        activated: false,
        expectedBlobs: 2,
        importedBlobs: 1,
      },
      blobs: [{ cid: "bafkmissing" }],
    }).checkStagedReadiness("Bearer tok", "did:key:zGood", false),
    (err) =>
      err.code === "OperationConflict" &&
      /blob data is incomplete/i.test(err.message),
  );
  await assert.rejects(
    makeClient({
      status: { validDid: false, activated: false, repoCommit: "bafycommit" },
    }).checkStagedReadiness("Bearer tok", "did:key:zGood", true),
    (err) =>
      err.code === "OperationConflict" &&
      /DID publication is still pending/i.test(err.message),
  );
});

test("consumeChallenge does not spend hourly failed-attempt lockout on valid proofs, and entryway:challenges enforces hourly lockout + ExpiredToken", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const did = "did:plc:validproof1234567890123";
  await db.insert("accounts", {
    did,
    email: "valid@example.test",
    handle: "valid.example.test",
    pds_id: "pds1",
    status: "active",
    data: JSON.stringify({
      did,
      email: "valid@example.test",
      handle: "valid.example.test",
      pdsId: "pds1",
      pdsUrl: "https://pds1.example.test",
      status: "active",
    }),
    sequence: 1,
    hosting_generation: 1,
  });
  const storage = createAccountStorage(db);
  const accounts = { get: (id) => storage.getByDid(id) };
  const authority = createAccountAuthority({ db, accounts });
  // 16 valid challenge consumptions within 1 hour must ALL succeed.
  for (let i = 0; i < 16; i++) {
    const id = `valid-ch-${i}`;
    await db.set("security:challenges", id, {
      did,
      email: "valid@example.test",
      purpose: "email-confirm",
      hash: "aa".repeat(32),
      attempts: 0,
      expiresAt: Date.now() + 600_000,
      version: 0,
    });
    const row = await authority.consumeChallenge({
      id,
      purpose: "email-confirm",
      hash: "aa".repeat(32),
      expected: { did },
      malformed: false,
    });
    assert.equal(row.did, did);
  }

  // Protocol challenges distinguish ExpiredToken and lock out after 15 failed guesses across replacements.
  const sent = [];
  const challenges = await createProtocolChallenges({
    db,
    config: { betterAuthSecret: "0123456789abcdef".repeat(4) },
    accounts,
    plcMail: {
      queueOtp: async ({ otp }) => {
        sent.push(otp);
        return { deliver: async () => {} };
      },
    },
  });
  for (let round = 0; round < 3; round++) {
    await challenges.sendCode(
      "plc-operation",
      `${did}:valid@example.test`,
      "valid@example.test",
      "email",
      did,
    );
    for (let attempt = 0; attempt < 5; attempt++) {
      await assert.rejects(
        challenges.requireCode(
          "plc-operation",
          `${did}:valid@example.test`,
          "00000000",
        ),
        { error: "InvalidToken" },
      );
    }
  }
  // 4th fresh code is still blocked by the cross-replacement hourly lockout (429 + Retry-After).
  await challenges.sendCode(
    "plc-operation",
    `${did}:valid@example.test`,
    "valid@example.test",
    "email",
    did,
  );
  await assert.rejects(
    challenges.requireCode(
      "plc-operation",
      `${did}:valid@example.test`,
      sent.at(-1),
    ),
    (err) =>
      err.status === 429 &&
      err.error === "RateLimitExceeded" &&
      err.retryAfterSeconds >= 1,
  );
});

test("account-console masks unexpected 500 error messages and requestFailureEvent allows new application codes", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (line) => logs.push(line));
  const accountConsole = createAccountConsole({
    app: express(),
    accounts: { storage: {} },
    oauth: {},
    renderRecentLogin: () => ({ body: "" }),
    renderAccountError: ({ message }) => ({ body: `<p>${message}</p>` }),
  });
  let status = 0;
  let body = "";
  const handler = accountConsole.guarded(async () => {
    throw new Error("PG password=super-secret-internal-detail");
  });
  await handler(
    {},
    {
      headersSent: false,
      locals: { operationId: "op-500-test" },
      setHeader() {},
      set() {
        return this;
      },
      status(code) {
        status = code;
        return this;
      },
      type() {
        return this;
      },
      send(html) {
        body = String(html);
      },
    },
    () => {},
  );
  assert.equal(status, 500);
  assert.equal(body.includes("super-secret-internal-detail"), false);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes("super-secret-internal-detail"), false);

  for (const code of [
    "MailDeliveryFailed",
    "InvalidOperationRecovery",
    "OperationNoLongerEligible",
    "EmailConfirmed",
    "DrainAccountIneligible",
    "InvalidUpstreamResponse",
    "OperationScopeMismatch",
  ]) {
    assert.equal(
      requestFailureEvent(409, new HttpError(409, code, "secret"), "op-1").code,
      code,
    );
  }
});

test("createRateLimit attaches retryAfterSeconds on 429", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const limit = createRateLimit(db);
  await limit("unit-key", 1, 60_000);
  await assert.rejects(
    limit("unit-key", 1, 60_000),
    (err) =>
      err.status === 429 &&
      err.error === "RateLimitExceeded" &&
      err.retryAfterSeconds >= 1,
  );
});

test("createAdminAuthFailureGuard caps unexpired fallback entries under IPv6 prefix floods", async (t) => {
  const db = await openDatabase(await testDatabaseConfiguration());
  t.after(() => db.close());
  const guard = createAdminAuthFailureGuard(db, {
    limit: 2,
    windowMs: 60_000,
    maxFallbackEntries: 3,
  });
  // Flood 5 distinct unexpired IPv6 /56 prefixes while DB is unavailable.
  const prefixes = [
    "2001:db8:0:0100::1",
    "2001:db8:0:0200::1",
    "2001:db8:0:0300::1",
    "2001:db8:0:0400::1",
    "2001:db8:0:0500::1",
  ];
  for (const ip of prefixes) {
    await guard.recordFailure({ ip }, { dbAvailable: false });
    await guard.recordFailure({ ip }, { dbAvailable: false });
  }
  // Newest 3 prefixes stay locked out with 429; oldest 2 were evicted by the hard cap.
  for (const ip of prefixes.slice(2)) {
    await assert.rejects(
      guard.assertAllowed({ ip }, { dbAvailable: false }),
      (err) => err.status === 429 && err.error === "RateLimitExceeded",
    );
  }
  for (const ip of prefixes.slice(0, 2)) {
    await guard.assertAllowed({ ip }, { dbAvailable: false });
  }
});

test("diagnostics regressions: snapshot.at key removal, historical operator keys, PLC classification, stranded ops, and proof lockout Retry-After", async (t) => {
  // 1. classifyExternalAttempt classifies real PLC dispatch methods accurately.
  assert.equal(
    classifyExternalAttempt("publish-handle", "plc.sendOperation"),
    "pending-plc-publication",
  );
  assert.equal(
    classifyExternalAttempt("publish-source-handoff", "publish-plc-operation"),
    "pending-plc-publication",
  );
  assert.equal(
    classifyExternalAttempt("activate", "com.atproto.server.activateAccount"),
    "uncertain-pds-write",
  );
  assert.equal(
    classifyExternalAttempt("other", "custom.method"),
    "uncertain-external-write",
  );

  // 2. accountCustodyDiagnostics honors snapshot.at / at so a later observation removing a user key wins.
  const historicalRot = await Secp256k1Keypair.create();
  const historicalRec = await Secp256k1Keypair.create();
  const f = await createFullTestApp(t, {
    config: {
      historicalPlcRotationKeyDids: [historicalRot.did()],
      historicalPlcRecoveryKeyDids: [historicalRec.did()],
    },
  });
  const { db, config } = f;
  const did = "did:plc:custodyremoval000000000001";
  const userKey = (await Secp256k1Keypair.create()).did();
  await db.insert("accounts", {
    did,
    handle: "custody.example.test",
    email: "custody@example.test",
    pds_id: "pds1",
    status: "active",
    data: JSON.stringify({
      did,
      email: "custody@example.test",
      handle: "custody.example.test",
      pdsId: "pds1",
      pdsUrl: "https://pds1.example.test",
      status: "active",
    }),
    sequence: 101,
    hosting_generation: 1,
  });
  // Earlier observation (sorts FIRST by id) HAS userKey.
  await db.insert("custody_observations", {
    id: "obs-1-earlier",
    did,
    directory: config.plcUrl,
    value: JSON.stringify({
      id: "obs-1-earlier",
      did,
      directory: config.plcUrl,
      at: "2026-12-24T10:00:00.000Z",
      snapshot: {
        headCid: "cid-1",
        at: "2026-12-24T10:00:00.000Z",
        eventId: "ev-1",
        chain: ["cid-1"],
        nullified: [],
        tombstone: false,
      },
      entries: [
        {
          cid: "cid-1",
          nullified: false,
          operation: {
            type: "plc_operation",
            rotationKeys: [
              userKey,
              config.plcRecoveryKeyDid,
              config.plcRotationKeyDid,
            ],
          },
        },
      ],
    }),
  });
  // Later observation (sorts SECOND by id) REMOVED userKey, leaving only current + historical operator keys.
  await db.insert("custody_observations", {
    id: "obs-2-later",
    did,
    directory: config.plcUrl,
    value: JSON.stringify({
      id: "obs-2-later",
      did,
      directory: config.plcUrl,
      at: "2026-12-24T11:00:00.000Z",
      snapshot: {
        headCid: "cid-2",
        at: "2026-12-24T11:00:00.000Z",
        eventId: "ev-2",
        chain: ["cid-1", "cid-2"],
        nullified: [],
        tombstone: false,
      },
      entries: [
        {
          cid: "cid-2",
          nullified: false,
          operation: {
            type: "plc_operation",
            rotationKeys: [
              historicalRec.did(),
              historicalRot.did(),
              config.plcRecoveryKeyDid,
              config.plcRotationKeyDid,
            ],
          },
        },
      ],
    }),
  });

  // 3. Stranded operation (state: "running", pending: true) with acknowledged attempt appears in /_operations/pending and /_ready.
  const strandedOpId = randomUUID();
  const nowMs = Date.now();
  await db.insert("authority_operations", {
    id: strandedOpId,
    kind: "incoming-arrival",
    phase: "cutover-acknowledged",
    state: "running",
    pending: true,
    worker_id: "dead-worker",
    attempt_id: randomUUID(),
    fence: 1,
    attempt_count: 1,
    lease_expires_at: nowMs - 60_000,
    request_digest: "digest-stranded",
    created_at: nowMs,
    updated_at: nowMs,
  });
  await db.insert("operation_admissions", {
    resource: `arrival:${did}`,
    operation_id: strandedOpId,
  });

  const diagRes = await f.call("/_operations/account-diagnostics", {
    method: "POST",
    headers: f.adminHeader(),
    body: { did },
  });
  assert.equal(diagRes.status, 200);
  const diagBody = await diagRes.json();
  assert.equal(diagBody.independentRecovery.hasUserRecoveryKey, false);
  assert.equal(
    diagBody.independentRecovery.reason,
    "missing-independent-recovery-authority",
  );
  assert.equal(
    diagBody.independentRecovery.observedAt,
    "2026-12-24T11:00:00.000Z",
  );

  const pendingRes = await f.call("/_operations/pending", {
    headers: f.adminHeader(),
  });
  assert.equal(pendingRes.status, 200);
  const pendingBody = await pendingRes.json();
  assert.ok(
    pendingBody.pendingOperations.some((op) => op.operationId === strandedOpId),
  );

  const readyRes = await f.call("/_ready", {
    headers: f.adminHeader(),
  });
  assert.equal(readyRes.status, 200);
  const readyBody = await readyRes.json();
  assert.ok(readyBody.recovery.pendingAuthorityOperations >= 1);

  // 4. Security-proof hourly lockout preserves retryAfterSeconds on 429 HttpError.
  const storage = createAccountStorage(db);
  const authority = createAccountAuthority({
    db,
    accounts: { get: (id) => storage.getByDid(id) },
  });
  const proofId = randomUUID();
  const proofEmail = "lockout@example.test";
  await db.set("security:challenges", proofId, {
    did,
    email: proofEmail,
    purpose: "delete-account",
    hash: "a".repeat(64),
    version: 0,
    attempts: 0,
    expiresAt: Date.now() + 600_000,
  });
  const hourBucket = Math.floor(Date.now() / 3_600_000);
  await db.set("security:limits", `failed/${proofEmail}/${hourBucket}`, 15);
  await assert.rejects(
    () =>
      authority.consumeChallenge({
        id: proofId,
        purpose: "delete-account",
        hash: "b".repeat(64),
        expected: { did, email: proofEmail },
      }),
    (err) =>
      err.status === 429 &&
      err.error === "RateLimitExceeded" &&
      Number.isInteger(err.retryAfterSeconds) &&
      err.retryAfterSeconds >= 1,
  );

  // 5. Admin errorText masks 500/502 HttpError messages while preserving 4xx and deliberate 503 messages.
  assert.equal(
    adminErrorText(
      new HttpError(500, "InternalError", "PG password=super-secret-db-detail"),
    ),
    "The admin action could not be completed.",
  );
  assert.equal(
    adminErrorText(
      new HttpError(502, "UpstreamError", "raw upstream body leaked"),
    ),
    "The admin action could not be completed.",
  );
  assert.equal(
    adminErrorText(
      new HttpError(
        502,
        "OAuthAuthorizeFailed",
        "Could not find or reach the account's sign-in service.",
      ),
    ),
    "Could not find or reach the account's sign-in service.",
  );
  assert.equal(
    adminErrorText(
      new HttpError(503, "InvalidRequest", "Account actions are unavailable"),
    ),
    "Account actions are unavailable",
  );
  assert.equal(
    adminErrorText(new HttpError(400, "InvalidRequest", "Enter a valid host")),
    "Enter a valid host",
  );

  // 6. Tombstoned DID observation overrides earlier active keys and operation history.
  const tombstonedDid = "did:plc:tombstoned12345678901234";
  const tombstonedUserKey =
    "did:key:zQ3shUserRecoveryKey99999999999999999999999999999";
  await db.insert("custody_operations", {
    did: tombstonedDid,
    cid: "bafyreitombprior",
    operation: JSON.stringify({
      type: "plc_operation",
      prev: null,
      rotationKeys: [tombstonedUserKey],
    }),
  });
  await db.insert("custody_observations", {
    id: randomUUID(),
    did: tombstonedDid,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      snapshot: {
        headCid: "bafyreitombprior",
        at: "2026-12-24T10:00:00.000Z",
        tombstone: false,
      },
      entries: [
        {
          cid: "bafyreitombprior",
          operation: {
            type: "plc_operation",
            rotationKeys: [tombstonedUserKey],
          },
        },
      ],
    }),
  });
  await db.insert("custody_observations", {
    id: randomUUID(),
    did: tombstonedDid,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      snapshot: {
        headCid: "bafyreitombhead",
        at: "2026-12-24T12:00:00.000Z",
        tombstone: true,
      },
      entries: [
        {
          cid: "bafyreitombhead",
          operation: { type: "plc_tombstone", prev: "bafyreitombprior" },
        },
      ],
    }),
  });
  const tombDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: tombstonedDid },
    })
  ).json();
  assert.equal(tombDiag.independentRecovery.hasUserRecoveryKey, false);
  assert.equal(
    tombDiag.independentRecovery.reason,
    "missing-independent-recovery-authority",
  );
  assert.equal(
    tombDiag.independentRecovery.observedAt,
    "2026-12-24T12:00:00.000Z",
  );

  // 7. Equal-millisecond timestamp tie prefers the tombstone over an active observation.
  const tiedDid = "did:plc:tiedtomb1234567890123456";
  await db.insert("custody_observations", {
    id: "00000000-0000-0000-0000-000000000001",
    did: tiedDid,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      snapshot: {
        headCid: "bafyreitiedtomb",
        at: "2026-12-24T12:00:00.000Z",
        tombstone: true,
      },
      entries: [
        { cid: "bafyreitiedtomb", operation: { type: "plc_tombstone" } },
      ],
    }),
  });
  await db.insert("custody_observations", {
    id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
    did: tiedDid,
    directory: "https://plc.example.test",
    value: JSON.stringify({
      snapshot: {
        headCid: "bafyreitiedactive",
        at: "2026-12-24T12:00:00.000Z",
        tombstone: false,
      },
      entries: [
        {
          cid: "bafyreitiedactive",
          operation: {
            type: "plc_operation",
            rotationKeys: [tombstonedUserKey],
          },
        },
      ],
    }),
  });
  const tiedDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: tiedDid },
    })
  ).json();
  assert.equal(tiedDiag.independentRecovery.hasUserRecoveryKey, false);

  // 8. Historical departure hold from a prior hosting_generation does not flag departureHoldActive.
  const genDid = "did:plc:holdgen12345678901234567";
  await db.insert("accounts", {
    did: genDid,
    email: "holdgen@example.test",
    handle: "holdgen.example.test",
    pds_id: "pds1",
    status: "active",
    data: JSON.stringify({
      did: genDid,
      email: "holdgen@example.test",
      handle: "holdgen.example.test",
      pdsId: "pds1",
      pdsUrl: "https://pds1.example.test",
      status: "active",
    }),
    sequence: 99,
    hosting_generation: 2,
    takedown_ref: null,
    takedown_sync_pending: false,
  });
  const holdNowMs = Date.now();
  await db.insert("account_departure_holds", {
    did: genDid,
    hosting_generation: 1,
    source_host_id: "pds1",
    source_revision: 1,
    operation_id: strandedOpId,
    reason: "stale-generation-hold",
    observed_head_cid: "bafyreistalehold",
    created_at_ms: holdNowMs,
    updated_at_ms: holdNowMs,
  });
  const genDiag = await (
    await f.call("/_operations/account-diagnostics", {
      method: "POST",
      headers: f.adminHeader(),
      body: { did: genDid },
    })
  ).json();
  assert.equal(genDiag.account.departureHoldActive, false);
  const holdSummary = await db.diagnosticsSummary();
  assert.equal(holdSummary.recovery.departureHolds, 0);

  // 9. /_ready bounds post-probe pooled DB calls so an exhausted pool cannot stall it.
  const origDiag = db.diagnosticsSummary;
  const origGet2 = db.get;
  db.diagnosticsSummary = () => new Promise(() => {});
  db.get = () => new Promise(() => {});
  try {
    const startMs = Date.now();
    const boundedReady = await f.call("/_ready", { headers: f.adminHeader() });
    const elapsedMs = Date.now() - startMs;
    assert.equal(boundedReady.status, 200);
    assert.ok(elapsedMs < 5_000, `/_ready stalled for ${elapsedMs}ms`);
    const boundedBody = await boundedReady.json();
    assert.equal(boundedBody.recovery, null);
  } finally {
    db.diagnosticsSummary = origDiag;
    db.get = origGet2;
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { SMTPServer } from "smtp-server";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import {
  createOperationOwnership,
  noExternalResult,
} from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";

/**
 * Dependency-fault matrix contract tests across SQLite single-node, PostgreSQL
 * single-node, and PostgreSQL multi-node (controlled real-protocol fixtures):
 * - Real OS SIGTERM & SIGKILL during active SMTP delivery (real SMTP server)
 *   with declared bounds and recorded timings/PIDs/exits.
 * - Real OS SIGKILL + response loss during active PDS/PLC external write,
 *   proving conflicting account stays pending while unrelated account continues,
 *   actionable recovery status within declared detection bound, and lease expiry
 *   + matching remote status never clearing admission without exact verified recovery.
 */

async function sharedProcessDatabaseConfiguration(t) {
  const base = await testDatabaseConfiguration();
  if (base.backend === "postgresql") return base;
  const dir = mkdtempSync(join(tmpdir(), "entryway-fault-matrix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { backend: "sqlite", path: join(dir, "authority.sqlite") };
}

function spawnNodeWorker(script, env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const waitMarker = (marker, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `Timed out waiting for ${marker}\nstdout=${stdout}\nstderr=${stderr}`,
            ),
          ),
        timeoutMs,
      );
      const check = () => {
        if (stdout.includes(marker)) {
          clearTimeout(timer);
          child.stdout.off("data", check);
          resolve();
        }
      };
      child.stdout.on("data", check);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Worker exited before ${marker} (code=${code}, signal=${signal})\nstdout=${stdout}\nstderr=${stderr}`,
          ),
        );
      });
      check();
    });
  const waitExit = (timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for exit\nstderr=${stderr}`)),
        timeoutMs,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr });
      });
    });
  return { child, waitMarker, waitExit };
}

test("real subprocess SIGTERM and SIGKILL during active SMTP delivery respect declared bounds and preserve outbox safety", async (t) => {
  const dbConfig = await sharedProcessDatabaseConfiguration(t);
  const db = await openDatabase(dbConfig);
  t.after(() => db.close());
  const outbox = createMailOutbox(db);

  // Start a real local SMTP server that holds DATA acceptance until released.
  const received = [];
  let holdData = true;
  let releaseData = null;
  const smtp = new SMTPServer({
    disabledCommands: ["AUTH", "STARTTLS"],
    onData(stream, _session, callback) {
      let body = "";
      stream.on("data", (chunk) => {
        body += chunk.toString();
      });
      stream.on("end", () => {
        received.push(body);
        if (!holdData) return callback();
        releaseData = () => callback();
      });
    },
  });
  await new Promise((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => smtp.close(resolve)));
  const smtpPort = smtp.server.address().port;

  // Declared fault bounds
  const bounds = {
    gracefulDrainMs: 5_000,
    killTakeoverMs: 6_000,
  };

  // Case 1: SIGTERM during active SMTP DATA waits for in-flight mail to commit cleanly.
  const gracefulId = randomUUID();
  const now1 = Date.now();
  await outbox.enqueue({
    id: gracefulId,
    recipient: "graceful-smtp@example.test",
    purpose: "sign-in",
    payload: {
      kind: "otp",
      code: "11223344",
      subject: "Graceful SMTP test",
      text: "Code 11223344",
      html: "<p>11223344</p>",
    },
    state: "queued",
    attemptCount: 0,
    nextAttemptAt: now1,
    createdAt: now1,
    expiresAt: now1 + 600_000,
  });

  const workerScript = `
    import { openDatabase } from "./dist/src/database/connection.js";
    import { createMailOutbox } from "./dist/src/database/drizzle/mail-outbox.js";
    import { createMailFeature } from "./dist/src/mail/create-mail.js";
    import { createSmtpMailTransport } from "./dist/src/mail/smtp.js";
    const dbConfig = JSON.parse(process.env.TEST_DB_CONFIG);
    const db = await openDatabase(dbConfig);
    const outbox = createMailOutbox(db);
    const mail = createMailFeature({
      outbox,
      workerId: process.env.WORKER_ID,
      leaseMs: Number(process.env.MAIL_LEASE_MS),
      transport: createSmtpMailTransport({
        mode: "private",
        host: "127.0.0.1",
        port: Number(process.env.SMTP_PORT),
        from: "Entryway <no-reply@example.test>",
      }),
    });
    let stopping = false;
    let inFlight;
    process.on("SIGTERM", async () => {
      stopping = true;
      await inFlight;
      await db.close();
      process.exit(0);
    });
    inFlight = (async () => {
      console.log("WORKER_STARTING");
      await mail.retryPending();
      console.log("WORKER_DONE");
    })();
    await inFlight;
    if (!stopping) {
      await db.close();
      process.exit(0);
    }
  `;

  const w1 = spawnNodeWorker(workerScript, {
    TEST_DB_CONFIG: JSON.stringify(dbConfig),
    WORKER_ID: "smtp-worker-graceful",
    MAIL_LEASE_MS: "2000",
    SMTP_PORT: String(smtpPort),
  });
  await w1.waitMarker("WORKER_STARTING");
  const waitHeld = async () => {
    const deadline = Date.now() + 5_000;
    while (!releaseData && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 25));
    assert.ok(releaseData, "SMTP server should hold DATA");
  };
  await waitHeld();
  const sigtermAt = Date.now();
  w1.child.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 150));
  releaseData();
  releaseData = null;
  const w1Exit = await w1.waitExit(bounds.gracefulDrainMs);
  const gracefulElapsedMs = Date.now() - sigtermAt;
  assert.equal(w1Exit.code, 0);
  assert.equal(w1Exit.signal, null);
  assert.ok(gracefulElapsedMs <= bounds.gracefulDrainMs);
  const afterGraceful = (await db.read("mail_outbox")).find(
    (row) => row.id === gracefulId,
  );
  assert.equal(afterGraceful.state, "delivered");
  assert.equal(afterGraceful.code, null);

  // Case 2: SIGKILL mid-SMTP DATA leaves row claimed until lease expiry; second process takes over safely.
  const killId = randomUUID();
  const now2 = Date.now();
  await outbox.enqueue({
    id: killId,
    recipient: "kill-smtp@example.test",
    purpose: "sign-in",
    payload: {
      kind: "otp",
      code: "55667788",
      subject: "Kill SMTP test",
      text: "Code 55667788",
      html: "<p>55667788</p>",
    },
    state: "queued",
    attemptCount: 0,
    nextAttemptAt: now2,
    createdAt: now2,
    expiresAt: now2 + 600_000,
  });
  const w2 = spawnNodeWorker(workerScript, {
    TEST_DB_CONFIG: JSON.stringify(dbConfig),
    WORKER_ID: "smtp-worker-killed",
    MAIL_LEASE_MS: "1500",
    SMTP_PORT: String(smtpPort),
  });
  await w2.waitMarker("WORKER_STARTING");
  await waitHeld();
  const killAt = Date.now();
  w2.child.kill("SIGKILL");
  const w2Exit = await w2.waitExit(bounds.killTakeoverMs);
  assert.equal(w2Exit.signal, "SIGKILL");
  releaseData();
  releaseData = null;
  holdData = false;

  await new Promise((r) => setTimeout(r, 1_700));
  const w3 = spawnNodeWorker(workerScript, {
    TEST_DB_CONFIG: JSON.stringify(dbConfig),
    WORKER_ID: "smtp-worker-survivor",
    MAIL_LEASE_MS: "2000",
    SMTP_PORT: String(smtpPort),
  });
  const w3Exit = await w3.waitExit(bounds.killTakeoverMs);
  const takeoverElapsedMs = Date.now() - killAt;
  assert.equal(w3Exit.code, 0);
  assert.ok(takeoverElapsedMs <= bounds.killTakeoverMs);
  const afterTakeover = (await db.read("mail_outbox")).find(
    (row) => row.id === killId,
  );
  assert.equal(afterTakeover.state, "delivered");
  assert.equal(afterTakeover.delivery_uncertain, true);
  assert.equal(afterTakeover.attempt_count, 2);
  assert.equal(afterTakeover.code, null);
});

test("real subprocess SIGKILL during PDS/PLC write holds conflicting account pending while unrelated account progresses and enforces exact recovery", async (t) => {
  const dbConfig = await sharedProcessDatabaseConfiguration(t);
  const db = await openDatabase(dbConfig);
  t.after(() => db.close());

  const committed = new Map();
  let holdReply = null;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      const payload = raw ? JSON.parse(raw) : {};
      const did = payload.did;
      committed.set(did, (committed.get(did) ?? 0) + 1);
      if (req.url === "/mutate-hold") {
        holdReply = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        };
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count: committed.get(did) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const targetOrigin = `http://127.0.0.1:${server.address().port}`;

  const bounds = {
    detectionBoundMs: 2_000,
    recoveryBoundMs: 5_000,
  };
  const affectedDid = "did:plc:affected123456789012345";
  const unrelatedDid = "did:plc:unrelated12345678901234";

  const dispatchScript = `
    import { openDatabase } from "./dist/src/database/connection.js";
    import { createOperationOwnership, noExternalResult } from "./dist/src/accounts/operation-ownership.js";
    import { createOperationOwnershipStore } from "./dist/src/database/drizzle/operation-ownership.js";
    const db = await openDatabase(JSON.parse(process.env.TEST_DB_CONFIG));
    const ownership = createOperationOwnership({
      store: createOperationOwnershipStore(db),
      workerId: "pds-dispatcher-1",
      leaseMs: 1200,
      heartbeatMs: 0,
    });
    await ownership.run(
      process.env.AFFECTED_DID,
      { kind: "status", request: { status: "deactivated" } },
      () =>
        ownership.dispatch(
          {
            step: "pds-status",
            target: process.env.TARGET_ORIGIN,
            method: "com.atproto.admin.updateAccountStatus",
            intent: { did: process.env.AFFECTED_DID, status: "deactivated" },
          },
          {
            ...noExternalResult,
            send: async () => {
              console.log("DISPATCH_SENT");
              await fetch(process.env.TARGET_ORIGIN + "/mutate-hold", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ did: process.env.AFFECTED_DID }),
              });
            },
            observe: async () => ({ state: "diverged" }),
          },
        ),
    );
  `;

  const dispatcher = spawnNodeWorker(dispatchScript, {
    TEST_DB_CONFIG: JSON.stringify(dbConfig),
    AFFECTED_DID: affectedDid,
    TARGET_ORIGIN: targetOrigin,
  });
  await dispatcher.waitMarker("DISPATCH_SENT");
  const commitDeadline = Date.now() + 5_000;
  while (!committed.get(affectedDid) && Date.now() < commitDeadline)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal(committed.get(affectedDid), 1);
  const faultAt = Date.now();
  dispatcher.child.kill("SIGKILL");
  const dispatcherExit = await dispatcher.waitExit(5_000);
  assert.equal(dispatcherExit.signal, "SIGKILL");
  holdReply?.();

  // Actionable status visible within declared detection bound.
  const survivor = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "pds-survivor-2",
    leaseMs: 1_200,
    heartbeatMs: 0,
  });
  const pending = await survivor.pendingExternal(affectedDid);
  const detectionElapsedMs = Date.now() - faultAt;
  assert.ok(pending);
  assert.equal(pending.state, "dispatched");
  assert.ok(detectionElapsedMs <= bounds.detectionBoundMs);

  // Unrelated account continues cleanly while affected account stays blocked.
  await survivor.run(
    unrelatedDid,
    { kind: "status", request: { status: "active" } },
    () =>
      survivor.dispatch(
        {
          step: "pds-status",
          target: targetOrigin,
          method: "com.atproto.admin.updateAccountStatus",
          intent: { did: unrelatedDid, status: "active" },
        },
        {
          ...noExternalResult,
          send: async () => {
            await fetch(`${targetOrigin}/mutate-ok`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ did: unrelatedDid }),
            });
          },
          observe: async () => ({ state: "applied" }),
        },
      ),
  );
  assert.equal(committed.get(unrelatedDid), 1);

  // Wait past real lease expiry: remote status matches, yet lease expiry alone NEVER clears admission!
  await new Promise((r) => setTimeout(r, 1_400));
  await assert.rejects(
    survivor.run(
      affectedDid,
      { kind: "status", request: { status: "active" } },
      async () => {},
    ),
    (err) => err.code === "OperationPending",
  );
  await assert.rejects(
    survivor.run(
      affectedDid,
      { kind: "status", request: { status: "deactivated" } },
      () =>
        survivor.dispatch(
          {
            step: "pds-status",
            target: targetOrigin,
            method: "com.atproto.admin.updateAccountStatus",
            intent: { did: affectedDid, status: "deactivated" },
          },
          {
            ...noExternalResult,
            send: async () => {},
            observe: async () => ({ state: "applied" }),
          },
        ),
    ),
    (err) => err.code === "OperationRecoveryRequired",
  );

  // Exact-attempt verified recovery restores completion without re-sending the mutation.
  const recoveryStart = Date.now();
  await survivor.approveRecovery({
    operationId: pending.operationId,
    externalAttemptId: pending.id,
    executionAttemptId: pending.executionAttemptId,
    target: pending.target,
    dispatcherIsolationReference: `pid:${dispatcher.child.pid}:signal:SIGKILL`,
    upstreamDrainReference: "fixture:upstream-reply-drained",
    action: "observe",
  });
  let resent = false;
  await survivor.run(
    affectedDid,
    { kind: "status", request: { status: "deactivated" } },
    () =>
      survivor.dispatch(
        {
          step: "pds-status",
          target: targetOrigin,
          method: "com.atproto.admin.updateAccountStatus",
          intent: { did: affectedDid, status: "deactivated" },
        },
        {
          ...noExternalResult,
          send: async () => {
            resent = true;
          },
          observe: async () => ({ state: "applied" }),
        },
      ),
  );
  const recoveryElapsedMs = Date.now() - recoveryStart;
  assert.equal(resent, false);
  assert.equal(committed.get(affectedDid), 1);
  assert.equal(await survivor.pendingExternal(affectedDid), null);
  assert.ok(recoveryElapsedMs <= bounds.recoveryBoundMs);
});

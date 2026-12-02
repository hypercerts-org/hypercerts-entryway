// Explicit synthetic provisioning probe; run only through the private sandbox controller.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { registryPdsFetch } from "../../dist/src/pds/registry-transport.mjs";
import { readSandboxConfig } from "./sandbox-hosts.mjs";
import {
  enrollPrivateRegistry,
  openSandboxDatabase,
  sandboxRegistry,
  sandboxUsesRegistry,
} from "./sandbox-registry.mjs";

const [mode, run] = process.argv.slice(2);
assert.ok(
  [
    "lost-response",
    "plc-outage",
    "restart-outage",
    "cache-miss-outage",
    "plc-outage-before-create",
  ].includes(mode),
);
assert.match(run ?? "", /^[a-z0-9-]+$/);
const prefix = `/app/artifacts/plc-recovery-${run}`;
const config = await readSandboxConfig();
const pds = config.pds.find((p) => p.id === "pds1");
assert.ok(pds);
const input = {
  email: `plc-${randomBytes(8).toString("hex")}@example.test`,
  handle: `plc-${randomBytes(5).toString("hex")}${config.handleDomains[0]}`,
  pdsId: pds.id,
};
const path = `/tmp/plc-recovery-${run}.sqlite`;
// The private authority enrolls the live sandbox hosts into its own registry
// (real stock check and health samples) before any product row is written;
// the fixture hosts are then no product host source.
const registry = sandboxUsesRegistry();
const productConfig = registry ? { ...config, pds: [] } : config;
let db = await openSandboxDatabase({ backend: "sqlite", path });
const compose = async (registryTransport) => {
  const { placement, registryVerifier } = registry
    ? await sandboxRegistry(db, config)
    : {};
  return createAccounts({
    db,
    config: productConfig,
    placement,
    registryVerifier,
    registryTransport,
  });
};
if (registry) await enrollPrivateRegistry(db, config);
// Registry calls reach the PDS at its public origin through the TLS gateway.
const pdsOrigin = registry ? new URL(pds.url).origin : pds.internalUrl;
const nativeFetch = globalThis.fetch;
const report = { mode, run, status: "running", calls: [], cleanup: "pending" };
let did,
  hideReply = true,
  originalOperation;
const waitFor = async (suffix) => {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      await readFile(`${prefix}-${suffix}`);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(200);
  }
  throw new Error(`Controller did not signal ${suffix}`);
};
const checkDocument = (doc) => {
  assert.equal(doc.id, did);
  assert.ok(doc.alsoKnownAs.includes(`at://${input.handle}`));
  assert.equal(
    doc.service.find((s) => s.type === "AtprotoPersonalDataServer")
      .serviceEndpoint,
    pds.url,
  );
};
// Fault injection sees PDS calls on the registry transport and global fetch;
// `send` performs the real request.
let intercepting = true;
const intercept = async (url, init, send) => {
  if (!intercepting) return send();
  const href = String(url);
  if (
    mode === "plc-outage-before-create" &&
    hideReply &&
    href === `${pdsOrigin}/xrpc/com.atproto.server.createAccount`
  ) {
    hideReply = false;
    did = JSON.parse(init.body).did;
    originalOperation = JSON.stringify((await accounts.get(did)).op);
    report.did = did;
    report.operationHash = createHash("sha256")
      .update(originalOperation)
      .digest("hex");
    report.fault = "PLC stopped before first PDS creation attempt";
    await writeFile(
      `${prefix}-ready.json`,
      JSON.stringify({ did, handle: input.handle }),
    );
    await waitFor("continue");
    const unavailable = await nativeFetch(`${config.plcUrl}/${did}`, {
      signal: AbortSignal.timeout(5000),
    });
    report.plcStatusDuringRecovery = unavailable.status;
    assert.equal(unavailable.ok, false);
    await unavailable.arrayBuffer();
  }
  const response = await send();
  if (href.startsWith(pdsOrigin)) {
    const method = new URL(href).pathname.split("/").at(-1);
    report.calls.push({ method, status: response.status });
    if (method === "com.atproto.server.createAccount" && hideReply) {
      assert.equal(
        response.status,
        200,
        "First real PDS creation must succeed before dropping its reply",
      );
      const body = JSON.parse(init.body);
      did = body.did;
      originalOperation = JSON.stringify((await accounts.get(did)).op);
      report.did = did;
      report.operationHash = createHash("sha256")
        .update(originalOperation)
        .digest("hex");
      const document = await nativeFetch(`${config.plcUrl}/${did}`).then((r) =>
        r.json(),
      );
      checkDocument(document);
      report.plcPublishedBeforeLostReply = true;
      await response.arrayBuffer();
      hideReply = false;
      if (mode !== "lost-response") {
        await writeFile(
          `${prefix}-ready.json`,
          JSON.stringify({ did, handle: input.handle }),
        );
        await waitFor("continue");
        const unavailable = await nativeFetch(`${config.plcUrl}/${did}`, {
          signal: AbortSignal.timeout(5000),
        });
        report.plcStatusDuringRecovery = unavailable.status;
        assert.equal(unavailable.ok, false, "PLC must actually be unavailable");
        await unavailable.arrayBuffer();
      }
      throw new DOMException(
        "Injected loss of the successful PDS create response",
        "TimeoutError",
      );
    }
    if (method === "com.atproto.repo.describeRepo" && response.ok) {
      const body = await response.clone().json();
      checkDocument(body.didDoc);
      report.recoveryDescriptionIncludedMatchingDidDocument = true;
    }
  }
  await response.clone().arrayBuffer();
  return response;
};
globalThis.fetch = (url, init) =>
  intercept(url, init, () => nativeFetch(url, init));
let accounts = await compose((url, options, verifier, maxBytes) =>
  intercept(url, options, () =>
    registryPdsFetch(url, options, verifier, maxBytes),
  ),
);
try {
  let creationError;
  try {
    await accounts.create(input);
  } catch (error) {
    creationError = error.name;
  }
  report.initialRecovery = {
    accountStatus: (await accounts.storage.listByEmail(input.email))[0]?.status,
    journalPhase: did && (await db.get("operations", `create:${did}`))?.phase,
    error: creationError ?? null,
  };
  assert.equal(report.initialRecovery.accountStatus, "provisioning");
  assert.equal(report.initialRecovery.journalPhase, "pds-pending");
  assert.ok(creationError);
  assert.equal(JSON.stringify((await accounts.get(did)).op), originalOperation);
  await assert.rejects(accounts.create(input), {
    code: "OperationRecoveryRequired",
  });
  await assert.rejects(accounts.setStatus(did, "deactivated"), {
    code: "OperationPending",
  });
  report.durablePendingBeforeRecovery = true;
  if (mode !== "lost-response") {
    await writeFile(
      `${prefix}-observed.json`,
      JSON.stringify(report.initialRecovery),
    );
    await waitFor("restored");
  }
  // This diagnostic received and consumed the real upstream response before
  // injecting response loss. The original callback has returned and cannot send
  // again; this is definitive response evidence, unlike a matching status read.
  intercepting = false;
  globalThis.fetch = nativeFetch;
  await db.close();
  db = await openSandboxDatabase({ backend: "sqlite", path });
  accounts = await compose();
  assert.equal(JSON.stringify((await accounts.get(did)).op), originalOperation);
  const attempt = await accounts.ownership.pendingExternal(did);
  assert.ok(attempt);
  await accounts.ownership.approveRecovery({
    operationId: attempt.operationId,
    externalAttemptId: attempt.id,
    executionAttemptId: attempt.executionAttemptId,
    target: attempt.target,
    action: "retry-if-safe",
    dispatcherIsolationReference: `probe:${run}:original-callback-returned`,
    upstreamDrainReference: `probe:${run}:original-response-consumed`,
  });
  const recovered = await accounts.create(input);
  assert.equal(recovered.did, did);
  assert.equal(recovered.status, "active");
  assert.equal((await db.get("operations", `create:${did}`)).phase, "complete");
  report.recoveredAfterDatabaseReopen = true;
  report.verifiedRecovery = {
    originalCallbackReturned: true,
    originalResponseConsumed: true,
    dispatcherContextClosed: true,
  };
  const published = await nativeFetch(`${config.plcUrl}/${did}`).then((r) =>
    r.json(),
  );
  checkDocument(published);
  const logResponse = await nativeFetch(`${config.plcUrl}/${did}/log/audit`);
  assert.equal(logResponse.status, 200);
  const log = await logResponse.json();
  report.plcOperationCount = log.length;
  assert.equal(
    log.length,
    1,
    "Recovery must not publish a second PLC operation",
  );
  assert.equal(
    report.calls.filter(
      (c) => c.method === "com.atproto.server.reserveSigningKey",
    ).length,
    1,
  );
  report.status = "passed";
} catch (error) {
  report.status = "failed";
  report.error = { name: error.name, message: error.message };
  process.exitCode = 1;
} finally {
  intercepting = false;
  globalThis.fetch = nativeFetch;
  try {
    if (did) await accounts.deleteAccount(did);
    report.cleanup =
      "synthetic PDS account deleted; public PLC genesis retained";
  } catch (error) {
    report.cleanup = `failed: ${error.name}`;
    report.status = "failed";
    process.exitCode = 1;
  }
  await db.close();
  await writeFile(`${prefix}-result.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

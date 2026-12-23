import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, constants, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";

const STATE_DIR = process.env.EXISTING_PDS_STATE_DIR || "/run/existing-pds";
const PHASE = process.env.EXISTING_PDS_PHASE || "";
const AUTHORITY_DB_PATH =
  process.env.EXISTING_PDS_DB_PATH ||
  "/entryway-data/existing-pds/account-authority.sqlite";
const SERVICE_CONFIG_PATH =
  process.env.SERVICE_CONFIG_PATH || "/config/config.json";
const HEALTH_WAIT_MS = 30_000;
const BASE32_APP_PASSWORD_RE =
  /^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/;
const STOCK_EMAIL_CODE_RE = /\b([A-Z2-7]{5}-[A-Z2-7]{5})\b/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writePrivateJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(filePath, 0o600);
}

async function readPrivateExport(filePath) {
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    assert.equal(stat.isFile(), true, `Expected regular file for ${filePath}`);
    assert.equal(stat.mode & 0o777, 0o600, `Expected mode 0600 on ${filePath}`);
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

function withAuthorityDb(fn) {
  const db = new DatabaseSync(AUTHORITY_DB_PATH, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

function adminAuthHeader(password) {
  const encoded = Buffer.from(`admin:${password}`).toString("base64");
  return `Basic ${encoded}`;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    ...options,
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: response.status, ok: response.ok, body, text };
}

async function xrpcCall(
  baseUrl,
  nsid,
  { method = "GET", token, body, params } = {},
) {
  const url = new URL(`/xrpc/${nsid}`, baseUrl);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
  }
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetchJson(url.href, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function adminXrpc(
  issuer,
  auth,
  nsid,
  { method = "POST", body, params } = {},
) {
  const url = new URL(`/xrpc/org.hypercerts.entryway.admin.${nsid}`, issuer);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, String(value));
    }
  }
  const headers = { authorization: auth };
  if (body !== undefined) headers["content-type"] = "application/json";
  return fetchJson(url.href, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function createStockAccount(pdsUrl, { handle, email, password }) {
  const res = await xrpcCall(pdsUrl, "com.atproto.server.createAccount", {
    method: "POST",
    body: { handle, email, password },
  });
  assert.equal(
    res.status,
    200,
    `createAccount failed on ${pdsUrl}: ${res.status}`,
  );
  assert.match(res.body.did, /^did:plc:/);
  return {
    did: res.body.did,
    handle: res.body.handle,
    email,
    password,
    accessJwt: res.body.accessJwt,
    refreshJwt: res.body.refreshJwt,
  };
}

async function confirmStockEmail(pdsUrl, account) {
  const since = Date.now();
  const reqRes = await xrpcCall(
    pdsUrl,
    "com.atproto.server.requestEmailConfirmation",
    { method: "POST", token: account.accessJwt },
  );
  assert.equal(
    reqRes.status,
    200,
    `requestEmailConfirmation failed: ${reqRes.status}`,
  );
  const { code } = await waitForMailpitCode({
    recipient: account.email,
    since,
    codePattern: STOCK_EMAIL_CODE_RE,
  });
  const confirmRes = await xrpcCall(pdsUrl, "com.atproto.server.confirmEmail", {
    method: "POST",
    token: account.accessJwt,
    body: { email: account.email, token: code },
  });
  assert.equal(
    confirmRes.status,
    200,
    `confirmEmail failed: ${confirmRes.status}`,
  );
  const session = await xrpcCall(pdsUrl, "com.atproto.server.getSession", {
    token: account.accessJwt,
  });
  assert.equal(session.status, 200);
  assert.equal(session.body.emailConfirmed, true);
}

async function seedAliceExtras(pdsUrl, alice, runTag) {
  const appPasswordName = "imported-cli-app";
  const appRes = await xrpcCall(
    pdsUrl,
    "com.atproto.server.createAppPassword",
    {
      method: "POST",
      token: alice.accessJwt,
      body: { name: appPasswordName, privileged: false },
    },
  );
  assert.equal(
    appRes.status,
    200,
    `createAppPassword failed: ${appRes.status}`,
  );
  assert.match(appRes.body.password, BASE32_APP_PASSWORD_RE);

  const blobText = `alice-existing-blob-${runTag}\n`;
  const blobUpload = await fetch(
    new URL("/xrpc/com.atproto.repo.uploadBlob", pdsUrl),
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${alice.accessJwt}`,
        "content-type": "text/plain",
      },
      body: blobText,
      signal: AbortSignal.timeout(15_000),
    },
  );
  assert.equal(
    blobUpload.status,
    200,
    `uploadBlob failed: ${blobUpload.status}`,
  );
  const blobPayload = await blobUpload.json();
  const blobRef = blobPayload.blob;
  const blobCid = blobRef?.ref?.$link;
  assert.ok(blobCid, "Expected uploaded blob CID");

  const recordText = `alice-pre-cutover-record-${runTag}`;
  const collection = "org.hypercerts.spike.note";
  const recordRes = await xrpcCall(pdsUrl, "com.atproto.repo.createRecord", {
    method: "POST",
    token: alice.accessJwt,
    body: {
      repo: alice.did,
      collection,
      validate: false,
      record: {
        $type: collection,
        text: recordText,
        attachment: blobRef,
        createdAt: new Date().toISOString(),
      },
    },
  });
  assert.equal(
    recordRes.status,
    200,
    `createRecord failed: ${recordRes.status}`,
  );
  const rkey = recordRes.body.uri.split("/").at(-1);
  assert.ok(rkey, "Expected record rkey");

  const readRecord = await xrpcCall(pdsUrl, "com.atproto.repo.getRecord", {
    params: { repo: alice.did, collection, rkey },
  });
  assert.equal(readRecord.status, 200);
  assert.equal(readRecord.body.value.text, recordText);

  const readBlob = await fetch(
    new URL(
      `/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(alice.did)}&cid=${encodeURIComponent(blobCid)}`,
      pdsUrl,
    ),
    { signal: AbortSignal.timeout(15_000) },
  );
  assert.equal(readBlob.status, 200);
  assert.equal(await readBlob.text(), blobText);

  return {
    appPasswordName,
    appPassword: appRes.body.password,
    blobCid,
    blobText,
    collection,
    rkey,
    recordUri: recordRes.body.uri,
    recordText,
  };
}

async function runSeedPds() {
  const hostsMeta = await readJson(join(STATE_DIR, "hosts-meta.json"));
  const runTag = randomBytes(4).toString("hex");
  const pw = () => `Pass-${randomBytes(12).toString("hex")}!`;

  const pds3Url = hostsMeta.pds3.url;
  const pds2Url = hostsMeta.pds2.url;

  const alice = await createStockAccount(pds3Url, {
    handle: `alice-${runTag}${hostsMeta.pds3.handleDomain}`,
    email: "alice@example.test",
    password: pw(),
  });
  await confirmStockEmail(pds3Url, alice);
  const aliceExtras = await seedAliceExtras(pds3Url, alice, runTag);

  const bob1 = await createStockAccount(pds3Url, {
    handle: `bob1-${runTag}${hostsMeta.pds3.handleDomain}`,
    email: "bob@example.test",
    password: pw(),
  });
  await confirmStockEmail(pds3Url, bob1);

  const carol = await createStockAccount(pds3Url, {
    handle: `carol-${runTag}${hostsMeta.pds3.handleDomain}`,
    email: "carol@example.test",
    password: pw(),
  });
  await confirmStockEmail(pds3Url, carol);
  const deactivateRes = await xrpcCall(
    pds3Url,
    "com.atproto.server.deactivateAccount",
    { method: "POST", token: carol.accessJwt, body: {} },
  );
  assert.equal(
    deactivateRes.status,
    200,
    `carol deactivate failed: ${deactivateRes.status}`,
  );

  const dave = await createStockAccount(pds3Url, {
    handle: `dave-${runTag}${hostsMeta.pds3.handleDomain}`,
    email: "dave-typo@example.test",
    password: pw(),
  });

  // Taken down on the PDS before the export, as a PDS operator would.
  const frank = await createStockAccount(pds3Url, {
    handle: `frank-${runTag}${hostsMeta.pds3.handleDomain}`,
    email: "frank@example.test",
    password: pw(),
  });
  await confirmStockEmail(pds3Url, frank);
  const takedown = await fetchJson(
    new URL("/xrpc/com.atproto.admin.updateSubjectStatus", pds3Url).href,
    {
      method: "POST",
      headers: {
        authorization: adminAuthHeader(hostsMeta.pds3.adminPassword),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        subject: { $type: "com.atproto.admin.defs#repoRef", did: frank.did },
        takedown: { applied: true, ref: "seeded-on-pds" },
      }),
    },
  );
  assert.equal(
    takedown.status,
    200,
    `takedown on pds3 failed: ${takedown.status}`,
  );

  const bob2 = await createStockAccount(pds2Url, {
    handle: `bob2-${runTag}${hostsMeta.pds2.handleDomain}`,
    email: "bob@example.test",
    password: pw(),
  });
  await confirmStockEmail(pds2Url, bob2);

  const eve = await createStockAccount(pds2Url, {
    handle: `eve-${runTag}${hostsMeta.pds2.handleDomain}`,
    email: "eve-unconfirmed@example.test",
    password: pw(),
  });

  await writePrivateJson(join(STATE_DIR, "seed-state.json"), {
    runTag,
    alice: { ...alice, ...aliceExtras },
    bob1,
    carol,
    dave,
    frank,
    bob2,
    eve,
  });
  console.log(
    "seed-pds: created 5 pds3 accounts and 2 pds2 accounts via public XRPC",
  );
}

async function runReadTrust() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const auth = adminAuthHeader(config.adminPassword);
  const res = await adminXrpc(config.issuer, auth, "getPublicTrust", {
    method: "GET",
  });
  assert.equal(res.status, 200, `getPublicTrust failed: ${res.status}`);
  assert.ok(
    typeof res.body.jwtPublicKeyHex === "string" &&
      res.body.jwtPublicKeyHex.length > 0,
  );
  assert.ok(
    typeof res.body.plcRotationKeyDid === "string" &&
      res.body.plcRotationKeyDid.startsWith("did:key:"),
  );
  await writePrivateJson(join(STATE_DIR, "trust.json"), {
    jwtPublicKeyHex: res.body.jwtPublicKeyHex,
    plcRotationKeyDid: res.body.plcRotationKeyDid,
  });
  console.log("read-trust: retrieved Entryway bootstrap trust keys");
}

async function verifyExportArtifact(hostId, expectedSummary) {
  const exportFile = await readPrivateExport(
    join(STATE_DIR, "exports", `${hostId}-export.json`),
  );
  const stdoutJson = await readJson(
    join(STATE_DIR, "exports", `${hostId}-export-stdout.json`),
  );
  assert.match(exportFile.manifestDigest, SHA256_HEX_RE);
  assert.equal(stdoutJson.manifestDigest, exportFile.manifestDigest);
  assert.deepEqual(exportFile.summary, expectedSummary);
  assert.deepEqual(stdoutJson.summary, expectedSummary);
  return exportFile;
}

async function onboardSingleExistingHost({
  issuer,
  auth,
  hostMeta,
  order,
  exportDigest,
  expectedAccountCount,
  trustUnconfirmedEmails,
}) {
  const staged = await adminXrpc(issuer, auth, "stagePdsHost", {
    body: {
      host: {
        hostId: hostMeta.hostId,
        serviceDid: hostMeta.serviceDid,
        publicUrl: hostMeta.url,
        internalUrl: hostMeta.url,
        order,
      },
      credentials: {
        outboundPassword: hostMeta.adminPassword,
        inboundToken: hostMeta.inboundToken,
      },
      expectedRevision: 0,
      idempotencyKey: `existing-stage-${hostMeta.hostId}`,
    },
  });
  assert.equal(
    staged.status,
    200,
    `stagePdsHost ${hostMeta.hostId} failed: ${staged.status} ${JSON.stringify(staged.body)}`,
  );

  const checked = await adminXrpc(issuer, auth, "checkPdsHost", {
    body: { hostId: hostMeta.hostId, expectedRevision: 1 },
  });
  assert.equal(
    checked.status,
    200,
    `checkPdsHost ${hostMeta.hostId} failed: ${checked.status} ${JSON.stringify(checked.body)}`,
  );
  assert.equal(checked.body.outbound?.last?.reason, "ok");
  assert.equal(checked.body.inbound, "unproven");

  const attested = await adminXrpc(issuer, auth, "attestPdsHost", {
    body: {
      hostId: hostMeta.hostId,
      revision: 1,
      receiptId: checked.body.outbound.last.receiptId,
      idempotencyKey: `existing-attest-${hostMeta.hostId}`,
      onboardingMode: "existing-stock",
      exportDigest,
      expectedAccountCount,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
      emptyStock: false,
      trustUnconfirmedEmails,
    },
  });
  assert.equal(
    attested.status,
    200,
    `attestPdsHost ${hostMeta.hostId} failed: ${attested.status} ${JSON.stringify(attested.body)}`,
  );

  const associated = await adminXrpc(issuer, auth, "associatePdsHost", {
    body: {
      hostId: hostMeta.hostId,
      revision: 1,
      attestationId: attested.body.attestationId,
      idempotencyKey: `existing-associate-${hostMeta.hostId}`,
    },
  });
  assert.equal(
    associated.status,
    200,
    `associatePdsHost ${hostMeta.hostId} failed: ${associated.status} ${JSON.stringify(associated.body)}`,
  );
  assert.equal(associated.body.association, "associated");
  assert.equal(associated.body.lifecycle, "disabled");
  assert.equal(associated.body.onboardingMode, "existing-stock");
  assert.equal(associated.body.importState, "pending");

  // The import cannot complete without a rotation key.
  const keyed = await adminXrpc(issuer, auth, "setPdsRotationKey", {
    body: { hostId: hostMeta.hostId, keyRef: "onboard" },
  });
  assert.equal(
    keyed.status,
    200,
    `setPdsRotationKey ${hostMeta.hostId} failed: ${keyed.status}`,
  );
  assert.equal(keyed.body.rotation.keyStored, true);
}

async function assertActivateBlockedPending(issuer, auth, commandKey) {
  const blocked = await adminXrpc(issuer, auth, "activateAuthority", {
    body: { expectedGeneration: 1, commandKey },
  });
  assert.equal(
    blocked.status,
    409,
    `Expected 409 AuthorityPhaseImportPending, got ${blocked.status}`,
  );
  assert.equal(blocked.body?.error, "AuthorityPhaseImportPending");
}

async function runOnboardStage() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const hostsMeta = await readJson(join(STATE_DIR, "hosts-meta.json"));
  const auth = adminAuthHeader(config.adminPassword);

  const pds3Export = await verifyExportArtifact("pds3", {
    total: 5,
    active: 4,
    deactivated: 1,
    takenDown: 1,
    confirmed: 4,
    unconfirmed: 1,
  });
  await verifyExportArtifact("pds2", {
    total: 2,
    active: 2,
    deactivated: 0,
    takenDown: 0,
    confirmed: 1,
    unconfirmed: 1,
  });

  await onboardSingleExistingHost({
    issuer: config.issuer,
    auth,
    hostMeta: hostsMeta.pds3,
    order: 1,
    exportDigest: pds3Export.manifestDigest,
    expectedAccountCount: 5,
    trustUnconfirmedEmails: false,
  });
  await assertActivateBlockedPending(
    config.issuer,
    auth,
    "existing-activate-before-import",
  );
  console.log(
    "onboard-stage: verified exports, onboarded pds3 & verified 409 activation gate",
  );
}

async function runAssertDryRun() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const auth = adminAuthHeader(config.adminPassword);
  const dryRun = await readJson(join(STATE_DIR, "exports/pds3-dry-run.json"));
  assert.equal(dryRun.hostId, "pds3");
  assert.equal(dryRun.dryRun, true);
  assert.equal(dryRun.verified, true);
  assert.equal(dryRun.importedCount, 0);
  assert.equal(dryRun.state, "open");

  const accountRows = withAuthorityDb(
    (db) => db.prepare("SELECT COUNT(*) AS count FROM accounts").get().count,
  );
  assert.equal(accountRows, 0, "Dry run must write 0 rows to accounts");

  const hostRes = await adminXrpc(config.issuer, auth, "getPdsHost", {
    method: "GET",
    params: { hostId: "pds3" },
  });
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.body.host.importState, "pending");
  await assertActivateBlockedPending(
    config.issuer,
    auth,
    "existing-activate-after-dry-run",
  );
  console.log(
    "assert-dry-run: verified 0 rows in accounts and importState=pending",
  );
}

async function runAssertPds3Import() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const auth = adminAuthHeader(config.adminPassword);
  const imported = await readJson(join(STATE_DIR, "exports/pds3-import.json"));
  assert.equal(imported.hostId, "pds3");
  assert.equal(imported.dryRun, false);
  assert.equal(imported.verified, true);
  assert.equal(imported.importedCount, 5);
  assert.equal(
    imported.batches,
    3,
    "--batch-size 2 sends 5 accounts in 3 batches",
  );
  assert.equal(imported.state, "completed");

  const statusRes = await adminXrpc(config.issuer, auth, "getPdsImport", {
    method: "GET",
    params: { hostId: "pds3" },
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.session?.state, "completed");
  assert.deepEqual(statusRes.body.counts, {
    imported: 5,
    confirmed: 4,
    unconfirmed: 1,
    bound: 4,
    unbound: 1,
  });

  const hostRes = await adminXrpc(config.issuer, auth, "getPdsHost", {
    method: "GET",
    params: { hostId: "pds3" },
  });
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.body.host.importState, "complete");
  console.log("assert-pds3-import: pds3 complete (bound=4, unbound=1)");
}

async function runAssertPds3Replay() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const auth = adminAuthHeader(config.adminPassword);
  const imported = await readJson(join(STATE_DIR, "exports/pds3-import.json"));
  const rerun = await readJson(join(STATE_DIR, "exports/pds3-rerun.json"));
  assert.equal(rerun.importId, imported.importId);
  assert.equal(rerun.alreadyCompleted, true);
  assert.equal(rerun.batches, 0);
  assert.equal(rerun.importedCount, 5);
  assert.equal(rerun.state, "completed");
  const statusRes = await adminXrpc(config.issuer, auth, "getPdsImport", {
    method: "GET",
    params: { hostId: "pds3" },
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.session?.id, imported.importId);
  assert.equal(statusRes.body.session?.state, "completed");
  assert.equal(statusRes.body.counts.imported, 5);
  console.log(
    "assert-pds3-replay: re-run sent no batches; session unchanged and completed",
  );
}

async function runActivate() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const auth = adminAuthHeader(config.adminPassword);

  const activated = await adminXrpc(config.issuer, auth, "activateAuthority", {
    body: { expectedGeneration: 1, commandKey: "existing-activate-final" },
  });
  assert.equal(
    activated.status,
    200,
    `activateAuthority failed: ${activated.status} ${JSON.stringify(activated.body)}`,
  );
  assert.deepEqual(activated.body, {
    phase: "registry-serving",
    generation: 2,
  });
  console.log(
    "activate: authority activated to registry-serving (generation 2)",
  );
}

async function runOnboardPds2() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const hostsMeta = await readJson(join(STATE_DIR, "hosts-meta.json"));
  const auth = adminAuthHeader(config.adminPassword);
  const pds2Export = await readPrivateExport(
    join(STATE_DIR, "exports", "pds2-export.json"),
  );

  await onboardSingleExistingHost({
    issuer: config.issuer,
    auth,
    hostMeta: hostsMeta.pds2,
    order: 2,
    exportDigest: pds2Export.manifestDigest,
    expectedAccountCount: 2,
    trustUnconfirmedEmails: true,
  });

  const hostRes = await adminXrpc(config.issuer, auth, "getPdsHost", {
    method: "GET",
    params: { hostId: "pds2" },
  });
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.body.host.importState, "pending");

  const enableBlocked = await adminXrpc(
    config.issuer,
    auth,
    "transitionPdsLifecycle",
    {
      body: {
        hostId: "pds2",
        command: "enable",
        revision: 1,
        expectedLifecycleVersion: hostRes.body.host.lifecycleVersion,
        commandKey: "existing-enable-pds2-pending",
      },
    },
  );
  assert.equal(
    enableBlocked.status,
    409,
    `Expected 409 PdsImportIncomplete, got ${enableBlocked.status} ${JSON.stringify(enableBlocked.body)}`,
  );
  assert.equal(enableBlocked.body?.error, "PdsImportIncomplete");
  console.log(
    "onboard-pds2: onboarded pds2 in registry-serving & verified 409 PdsImportIncomplete gate",
  );
}

async function assertPds2Imported(issuer, auth) {
  const imported = await readJson(join(STATE_DIR, "exports/pds2-import.json"));
  assert.equal(imported.hostId, "pds2");
  assert.equal(imported.dryRun, false);
  assert.equal(imported.verified, true);
  assert.equal(imported.importedCount, 2);
  assert.equal(imported.state, "completed");

  const statusRes = await adminXrpc(issuer, auth, "getPdsImport", {
    method: "GET",
    params: { hostId: "pds2" },
  });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.session?.state, "completed");
  assert.deepEqual(statusRes.body.counts, {
    imported: 2,
    confirmed: 1,
    unconfirmed: 1,
    bound: 2,
    unbound: 0,
  });

  const hostRes = await adminXrpc(issuer, auth, "getPdsHost", {
    method: "GET",
    params: { hostId: "pds2" },
  });
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.body.host.importState, "complete");
}

async function enableHealthyHosts(issuer, auth) {
  for (const hostId of ["pds3", "pds2"]) {
    const deadline = Date.now() + HEALTH_WAIT_MS;
    let detail;
    while (Date.now() < deadline) {
      const res = await adminXrpc(issuer, auth, "getPdsHost", {
        method: "GET",
        params: { hostId },
      });
      if (
        res.status === 200 &&
        res.body.health?.state === "healthy" &&
        res.body.health?.fresh
      ) {
        detail = res.body;
        break;
      }
      await delay(250);
    }
    assert.ok(detail, `Host ${hostId} did not become healthy`);
    const enabled = await adminXrpc(issuer, auth, "transitionPdsLifecycle", {
      body: {
        hostId,
        command: "enable",
        revision: 1,
        expectedLifecycleVersion: detail.host.lifecycleVersion,
        commandKey: `existing-enable-${hostId}`,
      },
    });
    assert.equal(
      enabled.status,
      200,
      `enable ${hostId} failed: ${enabled.status}`,
    );
    assert.equal(enabled.body.lifecycle, "enabled");
  }
  const metadata = await fetchJson(
    new URL("/.well-known/oauth-authorization-server", issuer).href,
  );
  assert.equal(metadata.status, 200);
  assert.ok(Array.isArray(metadata.body.protected_resources));
  const protectedResources = new Set(metadata.body.protected_resources);
  assert.ok(protectedResources.has("https://pds3.atmosbox.test"));
  assert.ok(protectedResources.has("https://cluster2.atmosbox.test"));
}

async function enterOtp(page, email) {
  const since = Date.now();
  await page.getByLabel("Email address", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Send sign-in code" }).click();
  await page.getByRole("heading", { name: "Check your email" }).waitFor();
  const { code } = await waitForMailpitCode({ recipient: email, since });
  await page
    .getByLabel("Sign-in code", { exact: true })
    .evaluate((input, value) => {
      input.value = value;
    }, code);
}

async function completeOAuthAndWrite({
  browser,
  config,
  email,
  expectedDid,
  expectedPdsUrl,
  writeText,
  multiChooserDids,
}) {
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    const loginUrl = new URL("/client/login", config.clientUrl);
    loginUrl.searchParams.set("identifier", config.issuer);
    loginUrl.searchParams.set("client", "primary");
    await page.goto(loginUrl.href);
    await enterOtp(page, email);
    await page.getByRole("button", { name: "Verify code" }).click();

    if (multiChooserDids) {
      await page.getByRole("heading", { name: "Choose an account" }).waitFor();
      const forms = page.locator('form[action="/auth/select"]');
      assert.equal(await forms.count(), multiChooserDids.length);
      for (const did of multiChooserDids) {
        const option = forms.filter({
          has: page.locator(`input[name="did"][value="${did}"]`),
        });
        assert.equal(await option.count(), 1);
      }
      await forms
        .filter({
          has: page.locator(`input[name="did"][value="${expectedDid}"]`),
        })
        .getByRole("button")
        .click();
    }

    const consent = page.locator('form[action="/auth/consent"]').filter({
      has: page.locator(`input[name="did"][value="${expectedDid}"]`),
    });
    await consent.waitFor({ timeout: 20_000 });
    await consent.getByRole("button", { name: "Allow access" }).click();
    await page.getByTestId("signed-in-did").waitFor({ timeout: 20_000 });
    assert.equal(
      await page.getByTestId("signed-in-did").textContent(),
      expectedDid,
    );

    const sessionRes = await page.request.get(
      `${config.clientUrl}/client/session?client=primary`,
    );
    assert.equal(sessionRes.ok(), true);
    const sessionData = await sessionRes.json();
    assert.equal(sessionData.did, expectedDid);
    assert.equal(new URL(sessionData.tokenInfo.aud).origin, expectedPdsUrl);

    const writeRes = await page.request.post(
      `${config.clientUrl}/client/write`,
      {
        headers: {
          origin: config.clientUrl,
          "x-csrf-token": sessionData.csrf,
        },
        data: { client: "primary", text: writeText },
      },
    );
    assert.equal(
      writeRes.ok(),
      true,
      `OAuth write failed: ${writeRes.status()}`,
    );
    const written = await writeRes.json();
    assert.ok(written.uri.startsWith(`at://${expectedDid}/`));
    const [, , , collection, rkey] = written.uri.split("/");
    const verifyRecord = await xrpcCall(
      expectedPdsUrl,
      "com.atproto.repo.getRecord",
      {
        params: { repo: expectedDid, collection, rkey },
      },
    );
    assert.equal(
      verifyRecord.status,
      200,
      `getRecord failed: ${JSON.stringify(verifyRecord.body)}`,
    );
    assert.equal(verifyRecord.body.value.text, writeText);
  } finally {
    await context.close();
  }
}

function readLegacyPasswordRow(did) {
  return withAuthorityDb((db) => {
    const row = db
      .prepare(
        "SELECT value FROM key_value_state WHERE namespace = 'legacy:passwords' AND key = ?",
      )
      .get(did);
    return row ? JSON.parse(row.value) : null;
  });
}

function readLegacyAppRows(did) {
  return withAuthorityDb((db) =>
    db
      .prepare(
        "SELECT value FROM key_value_state WHERE namespace = 'legacy:apps'",
      )
      .all()
      .map((row) => JSON.parse(row.value))
      .filter((entry) => entry.did === did),
  );
}

function countAccountBindings(did) {
  return withAuthorityDb(
    (db) =>
      db
        .prepare("SELECT COUNT(*) AS count FROM account_bindings WHERE did = ?")
        .get(did).count,
  );
}

function countSignedCustodyHistory(did) {
  return withAuthorityDb(
    (db) =>
      db
        .prepare(
          "SELECT COUNT(*) AS count FROM custody_history WHERE did = ? AND kind = 'signed'",
        )
        .get(did).count,
  );
}

async function verifyAlice({ browser, config, hostsMeta, seed }) {
  const { alice, runTag } = seed;
  const pds3Url = hostsMeta.pds3.url;

  const prePassword = readLegacyPasswordRow(alice.did);
  assert.equal(prePassword?.format, "atproto-scrypt-v1");
  const preApps = readLegacyAppRows(alice.did);
  assert.equal(preApps.length, 1);
  assert.equal(preApps[0].format, "atproto-app-scrypt-v1");

  const mainSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: alice.handle, password: alice.password },
    },
  );
  assert.equal(
    mainSession.status,
    200,
    `alice createSession failed: ${mainSession.status}`,
  );
  assert.equal(mainSession.body.did, alice.did);
  assert.equal(mainSession.body.handle, alice.handle);

  const getSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.getSession",
    {
      token: mainSession.body.accessJwt,
    },
  );
  assert.equal(getSession.status, 200);
  assert.equal(getSession.body.did, alice.did);

  const rec = await xrpcCall(pds3Url, "com.atproto.repo.getRecord", {
    params: { repo: alice.did, collection: alice.collection, rkey: alice.rkey },
  });
  assert.equal(rec.status, 200);
  assert.equal(rec.body.value.text, alice.recordText);
  const blobRes = await fetch(
    new URL(
      `/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(alice.did)}&cid=${encodeURIComponent(alice.blobCid)}`,
      pds3Url,
    ),
    { signal: AbortSignal.timeout(15_000) },
  );
  assert.equal(blobRes.status, 200);
  assert.equal(await blobRes.text(), alice.blobText);

  const rehashed = readLegacyPasswordRow(alice.did);
  assert.equal(
    rehashed?.format,
    undefined,
    "Expected legacy format removed after rehash",
  );
  assert.ok(rehashed?.upgradedAt, "Expected upgradedAt after rehash");
  assert.ok(typeof rehashed?.hash === "string" && rehashed.hash.length > 0);

  const repeatLogin = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: alice.did, password: alice.password },
    },
  );
  assert.equal(repeatLogin.status, 200);

  const appsList = await xrpcCall(
    config.issuer,
    "com.atproto.server.listAppPasswords",
    {
      token: mainSession.body.accessJwt,
    },
  );
  assert.equal(appsList.status, 200);
  assert.ok(
    appsList.body.passwords.some((item) => item.name === alice.appPasswordName),
  );

  const appSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: alice.handle, password: alice.appPassword },
    },
  );
  assert.equal(
    appSession.status,
    200,
    `app password login failed: ${appSession.status}`,
  );
  const appClaims = JSON.parse(
    Buffer.from(appSession.body.accessJwt.split(".")[1], "base64url").toString(
      "utf8",
    ),
  );
  assert.equal(appClaims.scope, "com.atproto.appPass");

  const revoked = await xrpcCall(
    config.issuer,
    "com.atproto.server.revokeAppPassword",
    {
      method: "POST",
      token: mainSession.body.accessJwt,
      body: { name: alice.appPasswordName },
    },
  );
  assert.equal(revoked.status, 200);
  const rejectedApp = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: alice.handle, password: alice.appPassword },
    },
  );
  assert.equal(rejectedApp.status, 401);

  await completeOAuthAndWrite({
    browser,
    config,
    email: alice.email,
    expectedDid: alice.did,
    expectedPdsUrl: pds3Url,
    writeText: `alice-post-cutover-${runTag}`,
  });

  const logBefore = await fetchJson(
    new URL(`/${alice.did}/log`, config.plcUrl).href,
  );
  assert.equal(logBefore.status, 200);

  const badHandleUpdate = await xrpcCall(
    config.issuer,
    "com.atproto.identity.updateHandle",
    {
      method: "POST",
      token: mainSession.body.accessJwt,
      body: { handle: `ar${runTag}.entryway.atmosbox.test` },
    },
  );
  assert.equal(
    badHandleUpdate.status,
    409,
    `updateHandle: ${JSON.stringify(badHandleUpdate.body)}`,
  );
  assert.equal(badHandleUpdate.body?.error, "AuthorityNotDelegated");

  const badPlcSign = await xrpcCall(
    config.issuer,
    "com.atproto.identity.signPlcOperation",
    {
      method: "POST",
      token: mainSession.body.accessJwt,
      body: { alsoKnownAs: [`at://${alice.handle}`] },
    },
  );
  assert.equal(badPlcSign.status, 400);
  assert.equal(badPlcSign.body?.error, "InvalidPlcOperation");

  const logAfter = await fetchJson(
    new URL(`/${alice.did}/log`, config.plcUrl).href,
  );
  assert.equal(logAfter.status, 200);
  assert.equal(logAfter.body.length, logBefore.body.length);
  assert.equal(countSignedCustodyHistory(alice.did), 0);

  const resolved = await xrpcCall(
    config.issuer,
    "com.atproto.identity.resolveHandle",
    {
      params: { handle: alice.handle },
    },
  );
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.did, alice.did);
  const pdsRepo = await xrpcCall(pds3Url, "com.atproto.repo.describeRepo", {
    params: { repo: alice.did },
  });
  assert.equal(pdsRepo.status, 200);
  assert.equal(pdsRepo.body.handle, alice.handle);
  const plcDoc = await fetchJson(new URL(`/${alice.did}`, config.plcUrl).href);
  assert.equal(plcDoc.status, 200);
  assert.ok(plcDoc.body.alsoKnownAs.includes(`at://${alice.handle}`));
  console.log(
    "verify: alice password rehash, app password, OAuth write & PLC custody guard passed",
  );
}

async function verifyBobAccountConsole({ browser, config, seed }) {
  const { bob1, bob2 } = seed;
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    await page.goto(new URL("/login", config.issuer).href);
    await enterOtp(page, bob1.email);
    await page.getByRole("button", { name: "Verify code" }).click();

    await page.getByRole("heading", { name: "Choose an account" }).waitFor();
    const choices = page.locator('form[action="/auth/select"]');
    assert.equal(await choices.count(), 2);
    await choices
      .filter({ has: page.locator(`input[name="did"][value="${bob1.did}"]`) })
      .getByRole("button")
      .click();

    await page.waitForURL((url) => url.pathname === "/account");
    assert.equal(await page.getByTestId("account-did").textContent(), bob1.did);
    assert.equal(
      await page.getByTestId("account-handle").textContent(),
      bob1.handle,
    );
    assert.equal(
      (await page.locator("main").textContent()).includes(bob2.did),
      false,
    );

    await page.goto(new URL("/account", config.issuer).href);
    const switcher = page.locator('form[action="/account/select"]');
    assert.equal(await switcher.count(), 2);
    await switcher
      .filter({ has: page.locator(`input[name="did"][value="${bob2.did}"]`) })
      .getByRole("button")
      .click();

    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("did"), bob2.did);
    await enterOtp(page, bob2.email);
    await page.getByRole("button", { name: "Verify code" }).click();

    await page.getByRole("heading", { name: "Choose an account" }).waitFor();
    const narrowChoices = page.locator('form[action="/auth/select"]');
    assert.equal(await narrowChoices.count(), 1);
    await narrowChoices
      .filter({ has: page.locator(`input[name="did"][value="${bob2.did}"]`) })
      .getByRole("button")
      .click();

    await page.waitForURL((url) => url.pathname === "/account");
    assert.equal(new URL(page.url()).searchParams.get("did"), bob2.did);
    assert.equal(await page.getByTestId("account-did").textContent(), bob2.did);
    assert.equal(
      await page.getByTestId("account-handle").textContent(),
      bob2.handle,
    );
    assert.equal(
      (await page.locator("main").textContent()).includes(bob1.did),
      false,
    );

    await page.goto(
      new URL(`/account?did=${encodeURIComponent(bob1.did)}`, config.issuer)
        .href,
    );
    assert.equal(await page.getByTestId("account-did").textContent(), bob1.did);
  } finally {
    await context.close();
  }
}

async function verifyBob({ browser, config, hostsMeta, seed }) {
  const { bob1, bob2, runTag } = seed;
  await completeOAuthAndWrite({
    browser,
    config,
    email: bob1.email,
    expectedDid: bob1.did,
    expectedPdsUrl: hostsMeta.pds3.url,
    writeText: `bob1-oauth-${runTag}`,
    multiChooserDids: [bob1.did, bob2.did],
  });
  await completeOAuthAndWrite({
    browser,
    config,
    email: bob2.email,
    expectedDid: bob2.did,
    expectedPdsUrl: hostsMeta.pds2.url,
    writeText: `bob2-oauth-${runTag}`,
    multiChooserDids: [bob1.did, bob2.did],
  });
  await verifyBobAccountConsole({ browser, config, seed });
  console.log(
    "verify: bob-1 & bob-2 multi-DID OAuth chooser, writes & /account DID isolation passed",
  );
}

async function verifyCarol({ browser, config, hostsMeta, seed }) {
  const { carol } = seed;
  const pds3Url = hostsMeta.pds3.url;

  const sessionRes = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: carol.handle, password: carol.password },
    },
  );
  assert.equal(sessionRes.status, 200);
  assert.equal(sessionRes.body.did, carol.did);
  assert.equal(sessionRes.body.active, false);
  assert.equal(sessionRes.body.status, "deactivated");

  const deniedWrite = await xrpcCall(pds3Url, "com.atproto.repo.createRecord", {
    method: "POST",
    token: sessionRes.body.accessJwt,
    body: {
      repo: carol.did,
      collection: "org.hypercerts.spike.note",
      validate: false,
      record: {
        $type: "org.hypercerts.spike.note",
        text: "must-fail-deactivated",
        createdAt: new Date().toISOString(),
      },
    },
  });
  assert.equal(
    deniedWrite.ok,
    false,
    "Deactivated account must not write to PDS",
  );

  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    await page.goto(new URL("/login", config.issuer).href);
    await enterOtp(page, carol.email);
    await page.getByRole("button", { name: "Verify code" }).click();
    // A verified deactivated account gets a notice whose link reaches settings.
    await page
      .getByText(
        "This account is deactivated. Open account settings to reactivate it.",
      )
      .waitFor();
    await page.getByRole("link", { name: "Open account settings" }).click();
    await page.waitForURL((url) => url.pathname === "/account");
    assert.equal(
      await page.getByTestId("account-did").textContent(),
      carol.did,
    );

    await page
      .locator('nav[aria-label="Account navigation"]')
      .getByRole("link", { name: "Account", exact: true })
      .click();
    await page
      .locator("summary", { hasText: "Account status and deletion" })
      .click();
    await page.getByText("Status: deactivated", { exact: true }).waitFor();

    const oauthLogin = new URL("/client/login", config.clientUrl);
    oauthLogin.searchParams.set("identifier", config.issuer);
    oauthLogin.searchParams.set("client", "primary");
    await page.goto(oauthLogin.href);
    // OAuth authorization requires its own fresh email proof.
    await enterOtp(page, carol.email);
    await page.getByRole("button", { name: "Verify code" }).click();
    await page
      .getByText(
        "This account is deactivated. Open account settings to reactivate it.",
      )
      .waitFor();
  } finally {
    await context.close();
  }
  console.log(
    "verify: carol deactivated createSession, write refusal & browser status passed",
  );
}

async function verifyDave({ browser, config, hostsMeta, seed }) {
  const { dave, runTag } = seed;
  const sessionRes = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: dave.handle, password: dave.password },
    },
  );
  assert.equal(sessionRes.status, 200);
  assert.equal(sessionRes.body.did, dave.did);
  assert.equal(sessionRes.body.emailConfirmed, false);

  const verifiedEmail = "dave-verified@example.test";
  const repairContext = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await repairContext.newPage();
    await page.goto(new URL("/login", config.issuer).href);
    await enterOtp(page, dave.email);
    const verifyPromise = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/auth/verify",
    );
    await page.getByRole("button", { name: "Verify code" }).click();
    const verifyRes = await verifyPromise;
    assert.equal(
      verifyRes.status(),
      409,
      `Expected 409 for unconfirmed account, got ${verifyRes.status()}`,
    );
    await page
      .getByRole("heading", { name: "Account requires repair" })
      .waitFor();
    assert.equal(countAccountBindings(dave.did), 0);

    // A main-password session token, which apps give to their PDS, cannot
    // change an unconfirmed email; the refusal names the page that can.
    const formUrl = new URL("/recover/email", config.issuer).href;
    for (const { method, body } of [
      { method: "requestEmailUpdate", body: undefined },
      { method: "updateEmail", body: { email: verifiedEmail } },
    ]) {
      const refused = await xrpcCall(
        config.issuer,
        `com.atproto.server.${method}`,
        { method: "POST", token: sessionRes.body.accessJwt, body },
      );
      assert.equal(refused.status, 400, `${method}: ${refused.status}`);
      assert.equal(refused.body.error, "InvalidRequest");
      assert.ok(
        refused.body.message.includes(formUrl),
        `${method} message: ${refused.body.message}`,
      );
    }
    const unchanged = await xrpcCall(
      config.issuer,
      "com.atproto.server.getSession",
      { token: sessionRes.body.accessJwt },
    );
    assert.equal(unchanged.body.email, dave.email);

    // The repair page leads to the form that does accept the main password.
    await page.getByRole("link", { name: "Set your account email" }).click();
    await page.getByLabel("Handle or DID").fill(dave.handle);
    await page.getByLabel("Main password").fill(`${dave.password}-wrong`);
    await page.getByLabel("Email address to use").fill(verifiedEmail);
    await page.getByRole("button", { name: "Send code" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(
      await page.getByLabel("Handle or DID").inputValue(),
      dave.handle,
    );

    const codeSince = Date.now();
    await page.getByLabel("Main password").fill(dave.password);
    await page.getByRole("button", { name: "Send code" }).click();
    await page.getByRole("heading", { name: "Check your email" }).waitFor();
    const { code } = await waitForMailpitCode({
      recipient: verifiedEmail,
      since: codeSince,
    });
    assert.ok(code, "Expected the set-email code in Mailpit");
    await page.getByLabel("Verification code").fill(code);
    await page.getByRole("button", { name: "Set email" }).click();
    await page.getByRole("heading", { name: "Account email set" }).waitFor();
  } finally {
    await repairContext.close();
  }

  // An email authority change revokes DID credentials; sign in again.
  const staleSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.getSession",
    { token: sessionRes.body.accessJwt },
  );
  assert.equal(staleSession.status, 401);
  const reSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: dave.handle, password: dave.password },
    },
  );
  assert.equal(
    reSession.status,
    200,
    `dave re-login: ${JSON.stringify(reSession.body)}`,
  );
  const updatedSession = await xrpcCall(
    config.issuer,
    "com.atproto.server.getSession",
    { token: reSession.body.accessJwt },
  );
  assert.equal(
    updatedSession.status,
    200,
    `dave getSession: ${JSON.stringify(updatedSession.body)}`,
  );
  assert.equal(updatedSession.body.email, verifiedEmail);
  assert.equal(updatedSession.body.emailConfirmed, true);
  assert.equal(countAccountBindings(dave.did), 1);

  await completeOAuthAndWrite({
    browser,
    config,
    email: verifiedEmail,
    expectedDid: dave.did,
    expectedPdsUrl: hostsMeta.pds3.url,
    writeText: `dave-repaired-${runTag}`,
  });
  console.log(
    "verify: dave 409 repair gate, refused token email change, main-password email form & OTP unlock passed",
  );
}

async function verifyEve({ browser, config, hostsMeta, seed }) {
  const { eve, runTag } = seed;
  assert.equal(
    countAccountBindings(eve.did),
    1,
    "Expected eve bound immediately when trustUnconfirmedEmails=true",
  );
  await completeOAuthAndWrite({
    browser,
    config,
    email: eve.email,
    expectedDid: eve.did,
    expectedPdsUrl: hostsMeta.pds2.url,
    writeText: `eve-trusted-unconfirmed-${runTag}`,
  });
  console.log(
    "verify: eve trustUnconfirmedEmails=true immediate Email OTP & OAuth write passed",
  );
}

async function verifyNewSignupPlacement({ browser, config }) {
  const suffix = randomBytes(6).toString("hex");
  const email = `newcomer-${suffix}@example.test`;
  // The handle field takes the label only: the server appends Entryway's
  // configured handle domain, and hosted labels are limited to 18 characters.
  const handle = `newcomer-${suffix.slice(0, 4)}`;
  const context = await browser.newContext({ ignoreHTTPSErrors: false });
  try {
    const page = await context.newPage();
    await page.goto(new URL("/login", config.issuer).href);
    await enterOtp(page, email);
    await page.getByRole("button", { name: "Verify code" }).click();
    await page.getByRole("heading", { name: "Create your account" }).waitFor();
    await page.getByLabel("Handle", { exact: true }).fill(handle);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: "Home" }).waitFor();
    const did = await page.getByTestId("account-did").textContent();
    assert.match(did, /^did:plc:/);
    const placed = withAuthorityDb(
      (db) =>
        db.prepare("SELECT pds_id FROM accounts WHERE did = ?").get(did)
          ?.pds_id,
    );
    // pds3 is configured first (order 1, pds2 is order 2), so the registry
    // default places a browser signup there.
    assert.equal(placed, "pds3", "new account is placed on the default host");
  } finally {
    await context.close();
  }
  console.log("verify: new signup after enabling hosts placed on default pds3");
}

function decodeJwtPayload(token) {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
}

// Frank was taken down on pds3 before the export. Entryway must keep that, give
// a taken-down user only the PLC, deactivation and export methods, and pass a
// reversal and a new takedown on to the PDS.
async function verifyFrank({ config, hostsMeta, seed }) {
  const { frank } = seed;
  const pds3Url = hostsMeta.pds3.url;
  const auth = adminAuthHeader(config.adminPassword);
  const createSession = (extra = {}) =>
    xrpcCall(config.issuer, "com.atproto.server.createSession", {
      method: "POST",
      body: { identifier: frank.handle, password: frank.password, ...extra },
    });
  const setTakedown = (takedown) =>
    fetchJson(
      new URL("/xrpc/com.atproto.admin.updateSubjectStatus", config.issuer)
        .href,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          subject: { $type: "com.atproto.admin.defs#repoRef", did: frank.did },
          takedown,
        }),
      },
    );
  const repoStatus = async () => {
    const res = await xrpcCall(pds3Url, "com.atproto.sync.getRepoStatus", {
      params: { did: frank.did },
    });
    assert.equal(res.status, 200);
    return res.body;
  };

  // 1. The import kept the takedown: no ordinary session, a takendown one on request.
  const refused = await createSession();
  assert.equal(refused.status, 401);
  assert.equal(refused.body?.error, "AccountTakedown");
  const takendown = await createSession({ allowTakendown: true });
  assert.equal(takendown.status, 200, JSON.stringify(takendown.body));
  assert.equal(
    decodeJwtPayload(takendown.body.accessJwt).scope,
    "com.atproto.takendown",
  );
  assert.equal(takendown.body.active, false);
  assert.equal(takendown.body.status, "takendown");

  // 2. The stock PDS 0.7.1 refuses a takendown token the service token for
  // createAccount (a privileged method), so a move to another PDS needs the
  // takedown reversed first. That is the PDS's own rule, asserted here as its
  // current behavior. The repository export stays open.
  const serviceAuth = (lxm) =>
    xrpcCall(pds3Url, "com.atproto.server.getServiceAuth", {
      token: takendown.body.accessJwt,
      params: { aud: hostsMeta.pds2.serviceDid, lxm },
    });
  const migrationToken = await serviceAuth("com.atproto.server.createAccount");
  assert.equal(migrationToken.status, 400, JSON.stringify(migrationToken.body));
  assert.equal(migrationToken.body?.error, "InvalidRequest");
  assert.equal((await serviceAuth("com.atproto.repo.createRecord")).ok, false);
  const repo = await fetch(
    new URL(
      `/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(frank.did)}`,
      pds3Url,
    ),
    {
      headers: { authorization: `Bearer ${takendown.body.accessJwt}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  assert.equal(repo.status, 200);
  await repo.arrayBuffer();

  // 3. It opens nothing else.
  for (const baseUrl of [pds3Url, config.issuer]) {
    const update = await xrpcCall(
      baseUrl,
      "com.atproto.identity.updateHandle",
      {
        method: "POST",
        token: takendown.body.accessJwt,
        body: { handle: `fr${seed.runTag}.entryway.atmosbox.test` },
      },
    );
    assert.ok(
      update.status >= 400,
      `updateHandle on ${baseUrl}: ${update.status}`,
    );
  }

  // 4. Reversing at Entryway reaches the PDS.
  const reversed = await setTakedown({ applied: false });
  assert.equal(reversed.status, 200, JSON.stringify(reversed.body));
  const active = await repoStatus();
  assert.equal(active.active, true);
  assert.equal(active.status, undefined);
  const normal = await createSession();
  assert.equal(normal.status, 200, JSON.stringify(normal.body));
  assert.equal(
    decodeJwtPayload(normal.body.accessJwt).scope,
    "com.atproto.access",
  );

  // 5. A new takedown at Entryway reaches the PDS too.
  const again = await setTakedown({ applied: true, ref: "live-journey" });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const taken = await repoStatus();
  assert.equal(taken.active, false);
  assert.equal(taken.status, "takendown");
  assert.equal((await createSession()).status, 401);
  console.log(
    "verify: frank takedown kept by the import, limited sessions, reversal and new takedown reached pds3",
  );
}

// Both hosts were given a rotation key before their import completed. Waits
// until no account of either is pending. pds2's key is the PDS's own, so
// Entryway adds its keys to both accounts and deletes the key. pds3's key fits
// no account, so it is kept and every account is blocked, which is why alice
// keeps being refused (see verifyAlice).
async function waitForKeyRotations({ config }) {
  const auth = adminAuthHeader(config.adminPassword);
  const deadline = Date.now() + 120_000;
  const rotations = {};
  for (const hostId of ["pds2", "pds3"]) {
    for (;;) {
      const status = await adminXrpc(config.issuer, auth, "getPdsKeyRotation", {
        method: "GET",
        params: { hostId },
      });
      assert.equal(status.status, 200);
      const rotation = status.body.rotation;
      assert.ok(rotation, `${hostId} has a key rotation`);
      if (rotation.counts.pending === 0) {
        rotations[hostId] = rotation;
        break;
      }
      assert.ok(
        Date.now() < deadline,
        `${hostId} key rotation still has pending accounts: ${JSON.stringify({ counts: rotation.counts, exceptions: rotation.exceptions })}`,
      );
      await delay(2_000);
    }
  }
  assert.equal(rotations.pds2.state, "complete");
  assert.equal(
    rotations.pds2.keyStored,
    false,
    "the key is deleted on completion",
  );
  assert.deepEqual(rotations.pds2.counts, {
    pending: 0,
    verified: 2,
    excluded: 0,
    blocked: 0,
  });
  assert.equal(rotations.pds3.state, "open");
  assert.equal(
    rotations.pds3.keyStored,
    true,
    "a key that fits no account is kept",
  );
  const { counts, exceptions } = rotations.pds3;
  assert.equal(counts.verified + counts.excluded, 0);
  assert.ok(counts.blocked > 0);
  assert.equal(exceptions.length, counts.blocked);
  for (const exception of exceptions) {
    assert.equal(exception.state, "blocked");
    assert.equal(exception.reason, "rotation-key-not-listed");
  }
}

// Entryway can sign for a rotated pds2 account.
async function verifyPds2KeyRotation({ config, seed }) {
  assert.ok(config.plcRecoveryKeyDid && config.plcRotationKeyDid);
  for (const account of [seed.bob2, seed.eve]) {
    const log = await fetchJson(
      new URL(`/${account.did}/log`, config.plcUrl).href,
    );
    assert.equal(log.status, 200);
    const original = log.body[0].rotationKeys;
    assert.deepEqual(log.body.at(-1).rotationKeys, [
      ...original,
      config.plcRecoveryKeyDid,
      config.plcRotationKeyDid,
    ]);
  }

  // Entryway can now sign for a rotated account.
  const session = await xrpcCall(
    config.issuer,
    "com.atproto.server.createSession",
    {
      method: "POST",
      body: { identifier: seed.bob2.handle, password: seed.bob2.password },
    },
  );
  assert.equal(session.status, 200, `createSession: ${session.status}`);
  const renamed = `br${seed.runTag}.entryway.atmosbox.test`;
  const update = await xrpcCall(
    config.issuer,
    "com.atproto.identity.updateHandle",
    {
      method: "POST",
      token: session.body.accessJwt,
      body: { handle: renamed },
    },
  );
  assert.equal(
    update.status,
    200,
    `updateHandle: ${JSON.stringify(update.body)}`,
  );
  const doc = await fetchJson(new URL(`/${seed.bob2.did}`, config.plcUrl).href);
  assert.ok(doc.body.alsoKnownAs.includes(`at://${renamed}`));
  console.log(
    "verify: pds2 PLC key rotation completed and handle change signed",
  );
}

async function runVerify() {
  const config = await readJson(SERVICE_CONFIG_PATH);
  const hostsMeta = await readJson(join(STATE_DIR, "hosts-meta.json"));
  const seed = await readJson(join(STATE_DIR, "seed-state.json"));
  const auth = adminAuthHeader(config.adminPassword);

  await assertPds2Imported(config.issuer, auth);
  await enableHealthyHosts(config.issuer, auth);
  await waitForKeyRotations({ config });

  const browser = await chromium.launch({ headless: true });
  try {
    await verifyAlice({ browser, config, hostsMeta, seed });
    await verifyBob({ browser, config, hostsMeta, seed });
    await verifyCarol({ browser, config, hostsMeta, seed });
    await verifyDave({ browser, config, hostsMeta, seed });
    await verifyFrank({ config, hostsMeta, seed });
    await verifyEve({ browser, config, hostsMeta, seed });
    await verifyPds2KeyRotation({ config, seed });
    await verifyNewSignupPlacement({ browser, config });
  } finally {
    await browser.close();
  }
  console.log("verify: all existing-stock PDS E2E journeys passed");
}

const PHASES = {
  "seed-pds": runSeedPds,
  "read-trust": runReadTrust,
  "onboard-stage": runOnboardStage,
  "assert-dry-run": runAssertDryRun,
  "assert-pds3-import": runAssertPds3Import,
  "assert-pds3-replay": runAssertPds3Replay,
  activate: runActivate,
  "onboard-pds2": runOnboardPds2,
  verify: runVerify,
};

const handler = PHASES[PHASE];
if (!handler) {
  throw new Error(`Unsupported EXISTING_PDS_PHASE: ${PHASE}`);
}
await handler();

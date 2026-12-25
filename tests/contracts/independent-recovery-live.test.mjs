import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { waitForMailpitCode } from "../support/helpers/mailpit.mjs";
import {
  managedSourceForDid,
  outwardSandbox,
} from "../support/helpers/outward-sandbox.mjs";
import { assertSpacesInventoryEqual } from "../support/helpers/outgoing-moover.mjs";
import {
  createIndependentPeer,
  exportOutwardSpaces,
  externalSpacePixel,
  importOutwardSpaces,
  seedOutwardSpaces,
  writeSpaceBlobRecord,
} from "../support/helpers/outgoing-source.mjs";
import { readSandboxConfig } from "../support/sandbox-hosts.mjs";
import {
  RECOVERY_DATA_LIMITS,
  assertDidKey,
  buildOperatorOfflineRecoveryOperation,
  buildRecoverySpaceBackupManifest,
  buildSupersedingOperation,
  buildUserRecoveryOperation,
  sanitizeRecoveryReport,
  signCompetingOperation,
  verifyRecoveredDidState,
} from "../support/helpers/independent-recovery.mjs";

const LIVE = process.env.INDEPENDENT_RECOVERY_LIVE === "1";
const PHASE = process.env.INDEPENDENT_RECOVERY_PHASE ?? "";
const TIMEOUT_MS = 120_000;

function readPrivateText(filePath) {
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Expected regular file at ${filePath}`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function writePrivateText(filePath, content, mode = 0o600) {
  const fd = openSync(
    filePath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_TRUNC |
      fsConstants.O_NOFOLLOW,
    mode,
  );
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error(`Expected regular file at ${filePath}`);
    }
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
}

async function loadLiveContext() {
  const accessPath = process.env.INDEPENDENT_RECOVERY_ACCESS_PATH;
  const project = process.env.INDEPENDENT_RECOVERY_PROJECT;
  const stateDir = process.env.INDEPENDENT_RECOVERY_STATE_DIR;
  assert.ok(accessPath, "INDEPENDENT_RECOVERY_ACCESS_PATH is required");
  assert.ok(project, "INDEPENDENT_RECOVERY_PROJECT is required");
  assert.ok(stateDir, "INDEPENDENT_RECOVERY_STATE_DIR is required");

  const config = await readSandboxConfig();
  const access = JSON.parse(readPrivateText(accessPath));
  const sandbox = outwardSandbox(access, config, {
    project,
    mailpitUrl: process.env.MAILPIT_URL ?? access.mailpitUrl,
  });
  const offlineRecoveryDid = assertDidKey(
    process.env.PLC_RECOVERY_KEY_DID ?? config.plcRecoveryKeyDid,
    "PLC_RECOVERY_KEY_DID",
  );
  const entrywayHotDid = assertDidKey(
    config.plcRotationKeyDid,
    "plcRotationKeyDid",
  );
  assert.notEqual(
    offlineRecoveryDid,
    entrywayHotDid,
    "Operator offline key and Entryway hot key must be distinct",
  );

  const client = new plc.Client(access.plcUrl);
  return {
    config,
    access,
    sandbox,
    stateDir,
    statePath: join(stateDir, "phase-state.json"),
    offlineKeyPath: join(stateDir, "offline-recovery.hex"),
    offlineRecoveryDid,
    entrywayHotDid,
    pds3Origin: sandbox.independentDestination.origin,
    client,
  };
}

async function xrpcRequest(
  origin,
  path,
  { method = "POST", body, token } = {},
) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function createInviteIfRequired(config, entrywayUrl) {
  if (!config.inviteCodeRequired) return {};
  const response = await fetch(
    new URL("/xrpc/com.atproto.server.createInviteCode", entrywayUrl),
    {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`admin:${config.adminPassword}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ useCount: 1 }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  assert.equal(response.status, 200, "createInviteCode status");
  const { code } = await response.json();
  return { inviteCode: code };
}

async function signupViaEntryway(ctx, label, { recoveryKey } = {}) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const tag = `${label}${suffix}`;
  const email = `${tag}@example.com`;
  const handle = `${tag}${ctx.config.handleDomains[0]}`;
  const password = `Recovery-${randomUUID()}!`;
  const since = Date.now();

  const codeReq = await xrpcRequest(
    ctx.access.entrywayUrl,
    "/xrpc/org.hypercerts.entryway.signup.requestCode",
    {
      body: { email },
    },
  );
  assert.equal(codeReq.status, 200, `signup code request for ${label}`);

  const { code } = await waitForMailpitCode({
    recipient: email,
    since,
    baseUrl: ctx.access.mailpitUrl,
  });
  const invite = await createInviteIfRequired(
    ctx.config,
    ctx.access.entrywayUrl,
  );
  const created = await xrpcRequest(
    ctx.access.entrywayUrl,
    "/xrpc/com.atproto.server.createAccount",
    {
      body: {
        email,
        handle,
        password,
        verificationCode: code,
        ...(recoveryKey ? { recoveryKey } : {}),
        ...invite,
      },
    },
  );
  assert.equal(
    created.status,
    200,
    `createAccount for ${label} failed: ${created.data?.error ?? created.status}`,
  );
  return {
    did: created.data.did,
    handle,
    email,
    password,
    accessJwt: created.data.accessJwt,
  };
}

async function exportKeyHex(keypair) {
  return Buffer.from(await keypair.export()).toString("hex");
}

async function importKeyHex(hex) {
  return Secp256k1Keypair.import(Buffer.from(hex.trim(), "hex"));
}

async function loadDrillOfflineSigner(ctx) {
  const hex = readPrivateText(ctx.offlineKeyPath).trim();
  assert.ok(/^[0-9a-f]{64}$/i.test(hex), "drill offline key hex format");
  const signer = await importKeyHex(hex);
  assert.equal(
    signer.did(),
    ctx.offlineRecoveryDid,
    "drill offline signer did:key must match PLC_RECOVERY_KEY_DID",
  );
  return signer;
}

async function assertPlcSendRejected(client, did, operation, description) {
  await assert.rejects(
    () => client.sendOperation(did, operation),
    (error) => {
      assert.ok(
        error instanceof plc.PlcClientError,
        `${description}: expected PlcClientError from PLC`,
      );
      assert.ok(
        error.status >= 400 && error.status < 500,
        `${description}: expected 4xx from PLC, got ${error.status}`,
      );
      return true;
    },
    description,
  );
}

async function assertEntrywaySignRefused(ctx, account) {
  const session = await xrpcRequest(
    ctx.access.entrywayUrl,
    "/xrpc/com.atproto.server.createSession",
    {
      body: { identifier: account.handle, password: account.password },
    },
  );
  const token =
    session.status === 200 ? session.data.accessJwt : account.accessJwt;
  const refused = await xrpcRequest(
    ctx.access.entrywayUrl,
    "/xrpc/com.atproto.identity.signPlcOperation",
    {
      body: { token: "not-consumed-without-authority" },
      token,
    },
  );
  assert.equal(
    refused.status,
    400,
    `Entryway signPlcOperation should refuse with 400 after key loss, got ${refused.status}`,
  );
  assert.equal(refused.data.error, "InvalidPlcOperation");
  return { httpStatus: refused.status, errorCode: refused.data.error };
}

function encodeSpaceBackup(exported) {
  return {
    publicBlobCids: exported.publicBlobCids,
    spaces: exported.spaces.map((s) => ({
      ...s,
      metaBytes: s.metaBytes ? s.metaBytes.toString("base64") : null,
      repoBytes: s.repoBytes ? s.repoBytes.toString("base64") : null,
      blobs: s.blobs.map((b) => ({ ...b, bytes: b.bytes.toString("base64") })),
    })),
  };
}

function decodeSpaceBackup(raw) {
  const spaces = raw.spaces.map((s) => ({
    ...s,
    metaBytes: s.metaBytes ? Buffer.from(s.metaBytes, "base64") : null,
    repoBytes: s.repoBytes ? Buffer.from(s.repoBytes, "base64") : null,
    blobs: s.blobs.map((b) => ({
      ...b,
      bytes: Buffer.from(b.bytes, "base64"),
    })),
  }));
  return {
    authoritySpaces: spaces.filter((s) => s.isAuthority),
    memberSpaces: spaces.filter((s) => !s.isAuthority),
    spaces,
    publicBlobCids: raw.publicBlobCids ?? [],
  };
}

async function setupAccountDWithSpaces(ctx) {
  const userKeyD = await Secp256k1Keypair.create({ exportable: true });
  const accountD = await signupViaEntryway(ctx, "recovd", {
    recoveryKey: userKeyD.did(),
  });
  const genesisOpD = await ctx.client.getLastOp(accountD.did);
  const sourceD = managedSourceForDid(
    ctx.sandbox.managed,
    await ctx.client.getDocument(accountD.did),
    accountD.did,
  );
  const loginD = await xrpcRequest(
    sourceD.origin,
    "/xrpc/com.atproto.server.createSession",
    { body: { identifier: accountD.did, password: accountD.password } },
  );
  assert.equal(loginD.status, 200, "source PDS login for Account D");
  const tokenD = loginD.data.accessJwt;
  const peer = await createIndependentPeer(ctx.pds3Origin, "recpeer");
  const seeded = await seedOutwardSpaces({
    source: sourceD.origin,
    did: accountD.did,
    sourceToken: tokenD,
    peerOrigin: peer.origin,
    peerDid: peer.did,
    peerToken: peer.accessJwt,
    label: "recovd",
  });
  const backup = await exportOutwardSpaces({
    origin: sourceD.origin,
    did: accountD.did,
    token: tokenD,
  });
  assert.equal(backup.authoritySpaces.length, 1);
  assert.equal(backup.memberSpaces.length, 1);
  const backupPath = join(ctx.stateDir, "account-d-space-backup.json");
  writePrivateText(backupPath, JSON.stringify(encodeSpaceBackup(backup)));
  const unexported = await writeSpaceBlobRecord({
    origin: sourceD.origin,
    did: accountD.did,
    token: tokenD,
    space: seeded.authoritySpace,
    bytes: externalSpacePixel,
    text: "Unexported post-backup space write",
  });
  const manifest = buildRecoverySpaceBackupManifest({
    authoritySpaces: backup.authoritySpaces.map((s) => ({
      space: s.space,
      metaBytes: s.metaBytes,
      repoBytes: s.repoBytes,
      recordCount: s.records.length,
      blobCids: s.blobs.map((b) => b.cid),
    })),
    memberSpaces: backup.memberSpaces.map((s) => ({
      space: s.space,
      repoBytes: s.repoBytes,
      recordCount: s.records.length,
      blobCids: s.blobs.map((b) => b.cid),
    })),
  });
  return {
    accountD: {
      ...accountD,
      userKeyDid: userKeyD.did(),
      userKeyHex: await exportKeyHex(userKeyD),
      sourceVerificationKeys: Object.values(genesisOpD.verificationMethods),
      genesisCid: String(await cidForCbor(genesisOpD)),
      backupPath,
      authoritySpace: seeded.authoritySpace,
      unexportedRecordCid: unexported.cid,
      unexportedBlobCid: unexported.blobCid,
      backupManifest: manifest,
    },
    receipt: {
      did: accountD.did,
      method: "registration-genesis-recovery-key-with-spaces",
      headCid: String(await cidForCbor(genesisOpD)),
      rotationKeys: genesisOpD.rotationKeys,
      spaceBackupManifest: manifest,
    },
  };
}

async function recoverAccountDWithSpaces(ctx, accountD) {
  const userKeyD = await importKeyHex(accountD.userKeyHex);
  const prevOpD = await ctx.client.getLastOp(accountD.did);
  const bootstrapKey = await Secp256k1Keypair.create();
  const bootstrapOp = await buildUserRecoveryOperation({
    prevOp: prevOpD,
    signer: userKeyD,
    destinationEndpoint: ctx.pds3Origin,
    destinationSigningKey: bootstrapKey.did(),
    destinationRotationKeys: [userKeyD.did()],
    retiredKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
  });
  await ctx.client.sendOperation(accountD.did, bootstrapOp.operation);
  const described = await xrpcRequest(
    ctx.pds3Origin,
    "/xrpc/com.atproto.server.describeServer",
    { method: "GET" },
  );
  const domain = described.data.availableUserDomains?.[0] ?? ".pds3.test";
  const serviceJwt = await createServiceJwt({
    iss: accountD.did,
    aud: described.data.did,
    lxm: "com.atproto.server.createAccount",
    keypair: bootstrapKey,
  });
  const suffix = randomUUID().replaceAll("-", "").slice(0, 8);
  const created = await xrpcRequest(
    ctx.pds3Origin,
    "/xrpc/com.atproto.server.createAccount",
    {
      token: serviceJwt,
      body: {
        did: accountD.did,
        email: `recovd-${suffix}@example.test`,
        handle: `recovd${suffix}${domain}`,
        password: `RecovD-${randomUUID()}!`,
      },
    },
  );
  assert.equal(
    created.status,
    200,
    `pds3 createAccount D: ${created.data?.error}`,
  );
  const pds3Token = created.data.accessJwt;
  const recommended = await xrpcRequest(
    ctx.pds3Origin,
    "/xrpc/com.atproto.identity.getRecommendedDidCredentials",
    { method: "GET", token: pds3Token },
  );
  assert.equal(recommended.status, 200, "pds3 recommended credentials D");
  const destinationKemKey = assertDidKey(
    recommended.data.verificationMethods?.atproto_kem,
    "destinationKemKey",
  );
  const finalRotationKeys = [userKeyD.did(), ...recommended.data.rotationKeys];
  const finalOp = await buildUserRecoveryOperation({
    prevOp: bootstrapOp.operation,
    signer: userKeyD,
    destinationEndpoint: ctx.pds3Origin,
    destinationSigningKey: recommended.data.verificationMethods.atproto,
    destinationKemKey,
    destinationRotationKeys: finalRotationKeys,
    handle: `recovd${suffix}${domain}`,
    retiredKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
  });
  const submitted = await xrpcRequest(
    ctx.pds3Origin,
    "/xrpc/com.atproto.identity.submitPlcOperation",
    { token: pds3Token, body: { operation: finalOp.operation } },
  );
  assert.equal(
    submitted.status,
    200,
    `pds3 submitPlcOperation D: ${submitted.data?.error ?? submitted.status}`,
  );
  const backup = decodeSpaceBackup(
    JSON.parse(readPrivateText(accountD.backupPath)),
  );
  await importOutwardSpaces({
    targetOrigin: ctx.pds3Origin,
    targetToken: pds3Token,
    exported: backup,
  });
  const activated = await xrpcRequest(
    ctx.pds3Origin,
    "/xrpc/com.atproto.server.activateAccount",
    { token: pds3Token },
  );
  assert.equal(
    activated.status,
    200,
    `pds3 activateAccount D: ${activated.data?.error ?? activated.status}`,
  );
  const restored = await exportOutwardSpaces({
    origin: ctx.pds3Origin,
    did: accountD.did,
    token: pds3Token,
  });
  assertSpacesInventoryEqual(restored, backup);
  const authRecords = restored.authoritySpaces[0].records.map((r) => r.cid);
  assert.ok(!authRecords.includes(accountD.unexportedRecordCid));
  const authBlobs = restored.authoritySpaces[0].blobs.map((b) => b.cid);
  assert.ok(!authBlobs.includes(accountD.unexportedBlobCid));
  const verifiedD = verifyRecoveredDidState({
    did: accountD.did,
    documentData: await ctx.client.getDocumentData(accountD.did),
    didDocument: await ctx.client.getDocument(accountD.did),
    expectedEndpoint: ctx.pds3Origin,
    expectedSigningKey: recommended.data.verificationMethods.atproto,
    expectedKemKey: destinationKemKey,
    expectedRotationKeys: finalRotationKeys,
    forbiddenRotationKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
    forbiddenVerificationKeys: accountD.sourceVerificationKeys,
  });
  return { recoveredCid: finalOp.cid, verifiedD, destinationKemKey };
}

test(
  "Phase 1 (Scenario 1): recovery-key addition via public XRPC and genesis recoveryKey at registration",
  {
    skip: !LIVE || PHASE !== "setup",
    timeout: TIMEOUT_MS,
  },
  async () => {
    const ctx = await loadLiveContext();

    // Verify independent destination pds3 is live before creating accounts.
    const describePds3 = await xrpcRequest(
      ctx.pds3Origin,
      "/xrpc/com.atproto.server.describeServer",
      { method: "GET" },
    );
    assert.equal(describePds3.status, 200, "pds3 describeServer");
    assert.equal(describePds3.data.did, ctx.sandbox.independentDestination.did);

    // Account A: created without recoveryKey, then adds user key via public XRPC.
    const accountA = await signupViaEntryway(ctx, "recova");
    const initialOpA = await ctx.client.getLastOp(accountA.did);
    assert.deepEqual(initialOpA.rotationKeys, [
      ctx.offlineRecoveryDid,
      ctx.entrywayHotDid,
    ]);
    const initialDocA = await ctx.client.getDocument(accountA.did);
    const sourceA = managedSourceForDid(
      ctx.sandbox.managed,
      initialDocA,
      accountA.did,
    );

    const loginA = await xrpcRequest(
      sourceA.origin,
      "/xrpc/com.atproto.server.createSession",
      {
        body: { identifier: accountA.did, password: accountA.password },
      },
    );
    assert.equal(loginA.status, 200, `source PDS login for Account A`);
    const pdsSessionA = loginA.data.accessJwt;

    const sincePlc = Date.now();
    const requested = await xrpcRequest(
      sourceA.origin,
      "/xrpc/com.atproto.identity.requestPlcOperationSignature",
      { token: pdsSessionA },
    );
    assert.equal(requested.status, 200, "requestPlcOperationSignature");
    const { code: plcCode } = await waitForMailpitCode({
      recipient: accountA.email,
      since: sincePlc,
      baseUrl: ctx.access.mailpitUrl,
    });

    const userKeyA = await Secp256k1Keypair.create({ exportable: true });
    const signedA = await xrpcRequest(
      sourceA.origin,
      "/xrpc/com.atproto.identity.signPlcOperation",
      {
        body: {
          token: plcCode,
          rotationKeys: [userKeyA.did(), ...initialOpA.rotationKeys],
        },
        token: pdsSessionA,
      },
    );
    assert.equal(
      signedA.status,
      200,
      `signPlcOperation failed: ${signedA.data?.error ?? signedA.status}`,
    );
    await plc.assureValidSig(initialOpA.rotationKeys, signedA.data.operation);

    const submittedA = await xrpcRequest(
      sourceA.origin,
      "/xrpc/com.atproto.identity.submitPlcOperation",
      {
        body: signedA.data,
        token: pdsSessionA,
      },
    );
    assert.equal(
      submittedA.status,
      200,
      `submitPlcOperation failed: ${submittedA.data?.error ?? submittedA.status}`,
    );

    const updatedOpA = await ctx.client.getLastOp(accountA.did);
    const updatedCidA = String(await cidForCbor(updatedOpA));
    assert.equal(updatedCidA, String(await cidForCbor(signedA.data.operation)));
    assert.deepEqual(updatedOpA.rotationKeys, [
      userKeyA.did(),
      ctx.offlineRecoveryDid,
      ctx.entrywayHotDid,
    ]);
    const auditLogA = await ctx.client.getAuditableLog(accountA.did);
    assert.equal(auditLogA.at(-1)?.cid, updatedCidA);
    assert.equal(auditLogA.at(-1)?.operation.rotationKeys[0], userKeyA.did());

    // Account B: created with recoveryKey at registration (createAccount).
    const userKeyB = await Secp256k1Keypair.create({ exportable: true });
    const accountB = await signupViaEntryway(ctx, "recovb", {
      recoveryKey: userKeyB.did(),
    });
    const genesisOpB = await ctx.client.getLastOp(accountB.did);
    const genesisCidB = String(await cidForCbor(genesisOpB));
    assert.deepEqual(genesisOpB.rotationKeys, [
      userKeyB.did(),
      ctx.offlineRecoveryDid,
      ctx.entrywayHotDid,
    ]);

    // Account C: created without user recovery key ([offline, hot]).
    const accountC = await signupViaEntryway(ctx, "recovc");
    const genesisOpC = await ctx.client.getLastOp(accountC.did);
    const genesisCidC = String(await cidForCbor(genesisOpC));
    assert.deepEqual(genesisOpC.rotationKeys, [
      ctx.offlineRecoveryDid,
      ctx.entrywayHotDid,
    ]);

    // Account D: user recovery key with authority + member Spaces and backup.
    const { accountD, receipt: receiptD } = await setupAccountDWithSpaces(ctx);

    const phaseState = {
      pds3Origin: ctx.pds3Origin,
      plcUrl: ctx.access.plcUrl,
      offlineRecoveryDid: ctx.offlineRecoveryDid,
      entrywayHotDid: ctx.entrywayHotDid,
      accountA: {
        ...accountA,
        userKeyDid: userKeyA.did(),
        userKeyHex: await exportKeyHex(userKeyA),
        sourceVerificationKeys: Object.values(updatedOpA.verificationMethods),
        addedUserKeyCid: updatedCidA,
      },
      accountB: {
        ...accountB,
        userKeyDid: userKeyB.did(),
        userKeyHex: await exportKeyHex(userKeyB),
        sourceVerificationKeys: Object.values(genesisOpB.verificationMethods),
        genesisCid: genesisCidB,
      },
      accountC: {
        ...accountC,
        sourceVerificationKeys: Object.values(genesisOpC.verificationMethods),
        genesisCid: genesisCidC,
      },
      accountD,
      receipts: {
        scenario1: {
          status: "PASS",
          accountA: {
            did: accountA.did,
            method: "public-xrpc-add-recovery-key",
            headCid: updatedCidA,
            rotationKeys: updatedOpA.rotationKeys,
          },
          accountB: {
            did: accountB.did,
            method: "registration-genesis-recovery-key",
            headCid: genesisCidB,
            rotationKeys: genesisOpB.rotationKeys,
          },
          accountC: {
            did: accountC.did,
            method: "registration-no-user-recovery-key",
            headCid: genesisCidC,
            rotationKeys: genesisOpC.rotationKeys,
          },
          accountD: receiptD,
        },
      },
    };
    writePrivateText(ctx.statePath, JSON.stringify(phaseState, null, 2));
  },
);

test(
  "Phase 2 (Scenarios 2a & 4a): independent user recovery and operator offline recovery while Entryway is stopped",
  {
    skip: !LIVE || PHASE !== "entryway-stopped",
    timeout: TIMEOUT_MS,
  },
  async () => {
    const ctx = await loadLiveContext();
    const state = JSON.parse(readPrivateText(ctx.statePath));

    // Confirm Entryway is unavailable while stopped (ingress returns 502/503 or connection error).
    let entrywayUnavailable = false;
    try {
      const health = await fetch(new URL("/_health", ctx.access.entrywayUrl), {
        signal: AbortSignal.timeout(5_000),
      });
      entrywayUnavailable = !health.ok;
    } catch {
      entrywayUnavailable = true;
    }
    assert.equal(
      entrywayUnavailable,
      true,
      "Expected Entryway to be unavailable while stopped in Phase 2",
    );

    // Scenario 2a: Account A independent user-key recovery pointing to pds3.
    const userKeyA = await importKeyHex(state.accountA.userKeyHex);
    const prevOpA = await ctx.client.getLastOp(state.accountA.did);
    const destSigningKeyA = await Secp256k1Keypair.create();

    const recoveryA = await buildUserRecoveryOperation({
      prevOp: prevOpA,
      signer: userKeyA,
      destinationEndpoint: ctx.pds3Origin,
      destinationSigningKey: destSigningKeyA.did(),
      destinationRotationKeys: [userKeyA.did()],
      retiredKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
    });
    await ctx.client.sendOperation(state.accountA.did, recoveryA.operation);

    const headOpA = await ctx.client.getLastOp(state.accountA.did);
    assert.equal(String(await cidForCbor(headOpA)), recoveryA.cid);
    const docDataA = await ctx.client.getDocumentData(state.accountA.did);
    const didDocA = await ctx.client.getDocument(state.accountA.did);
    const verifiedA = verifyRecoveredDidState({
      did: state.accountA.did,
      documentData: docDataA,
      didDocument: didDocA,
      expectedEndpoint: ctx.pds3Origin,
      expectedSigningKey: destSigningKeyA.did(),
      expectedKemKey: undefined,
      expectedRotationKeys: [userKeyA.did()],
      forbiddenRotationKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
      forbiddenVerificationKeys: state.accountA.sourceVerificationKeys,
    });

    // Scenario 4a: Account C operator offline recovery control while Entryway is stopped.
    const offlineSigner = await loadDrillOfflineSigner(ctx);
    const prevOpC = await ctx.client.getLastOp(state.accountC.did);
    const destSigningKeyC = await Secp256k1Keypair.create();
    const replacementHotKeyC = await Secp256k1Keypair.create();

    const recoveryC = await buildOperatorOfflineRecoveryOperation({
      prevOp: prevOpC,
      offlineSigner,
      destinationEndpoint: ctx.pds3Origin,
      destinationSigningKey: destSigningKeyC.did(),
      destinationRotationKeys: [
        ctx.offlineRecoveryDid,
        replacementHotKeyC.did(),
      ],
      retiredHotKey: ctx.entrywayHotDid,
    });
    assert.equal(recoveryC.signerIndex, 0);
    assert.equal(recoveryC.hasHigherPriorityUserKey, false);

    await ctx.client.sendOperation(state.accountC.did, recoveryC.operation);

    const headOpC = await ctx.client.getLastOp(state.accountC.did);
    assert.equal(String(await cidForCbor(headOpC)), recoveryC.cid);
    const docDataC = await ctx.client.getDocumentData(state.accountC.did);
    const didDocC = await ctx.client.getDocument(state.accountC.did);
    const verifiedC = verifyRecoveredDidState({
      did: state.accountC.did,
      documentData: docDataC,
      didDocument: didDocC,
      expectedEndpoint: ctx.pds3Origin,
      expectedSigningKey: destSigningKeyC.did(),
      expectedKemKey: undefined,
      expectedRotationKeys: [ctx.offlineRecoveryDid, replacementHotKeyC.did()],
      forbiddenRotationKeys: [ctx.entrywayHotDid],
      forbiddenVerificationKeys: state.accountC.sourceVerificationKeys,
    });

    // Scenario 5a: Account D independent recovery with Space backup & #atproto_kem.
    const recoveredD = await recoverAccountDWithSpaces(ctx, state.accountD);
    state.accountD.recoveredCid = recoveredD.recoveredCid;
    state.receipts.scenario5 = {
      status: "IN_PROGRESS_AWAITING_RESTART_CHECK",
      entrywayUnavailableConfirmed: true,
      did: state.accountD.did,
      recoveredCid: recoveredD.recoveredCid,
      endpoint: recoveredD.verifiedD.endpoint,
      rotationKeys: recoveredD.verifiedD.rotationKeys,
      verificationMethodIds: recoveredD.verifiedD.verificationMethodIds,
      destinationKemKey: recoveredD.destinationKemKey,
      exportedSpacesRestored: true,
      unexportedPostBackupSpaceWriteAbsent: true,
      spaceBackupManifest: state.accountD.backupManifest,
      dataLimits: RECOVERY_DATA_LIMITS,
    };

    state.accountA.recoveredCid = recoveryA.cid;
    state.accountC.recoveredCid = recoveryC.cid;
    state.receipts.scenario2 = {
      status: "IN_PROGRESS_AWAITING_RESTART_CHECK",
      entrywayUnavailableConfirmed: true,
      did: state.accountA.did,
      recoveredCid: recoveryA.cid,
      endpoint: verifiedA.endpoint,
      rotationKeys: verifiedA.rotationKeys,
      verificationMethodIds: verifiedA.verificationMethodIds,
      formerManagedKeysRemoved: true,
    };
    state.receipts.scenario4 = {
      status: "IN_PROGRESS_AWAITING_RESTART_CHECK",
      entrywayUnavailableConfirmed: true,
      did: state.accountC.did,
      recoveredCid: recoveryC.cid,
      endpoint: verifiedC.endpoint,
      rotationKeys: verifiedC.rotationKeys,
      verificationMethodIds: verifiedC.verificationMethodIds,
      operatorOfflineKeyIndex: recoveryC.signerIndex,
      hasUserRecoveryKey: false,
      resistsRefusingOperator: false,
      dataLimits: RECOVERY_DATA_LIMITS,
    };
    writePrivateText(ctx.statePath, JSON.stringify(state, null, 2));
  },
);

test(
  "Phase 3 (Scenarios 2b, 3 & 4b): post-restart hot-key rejection and Entryway-refusing superseding recovery",
  {
    skip: !LIVE || PHASE !== "after-restart",
    timeout: TIMEOUT_MS,
  },
  async () => {
    const ctx = await loadLiveContext();
    const state = JSON.parse(readPrivateText(ctx.statePath));
    const hotSigner = await importKeyHex(ctx.config.plcRotationKeyHex);
    assert.equal(hotSigner.did(), ctx.entrywayHotDid);
    const offlineSigner = await loadDrillOfflineSigner(ctx);

    // Confirm Entryway is running and healthy again.
    const health = await fetch(new URL("/_health", ctx.access.entrywayUrl), {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(health.status, 200, "Entryway must be healthy after restart");

    // Scenario 2b: Entryway's hot key is rejected by Entryway AND by PLC for Account A.
    const entrywayRefusalA = await assertEntrywaySignRefused(
      ctx,
      state.accountA,
    );
    const currentOpA = await ctx.client.getLastOp(state.accountA.did);
    const staleHotOpA = await signCompetingOperation({
      baseOp: currentOpA,
      signer: hotSigner,
      handle: "stale-hot-a.entryway.atmosbox.test",
    });
    await assertPlcSendRejected(
      ctx.client,
      state.accountA.did,
      staleHotOpA.operation,
      "PLC must reject Entryway hot key on Account A after user recovery",
    );
    assert.equal(
      String(await cidForCbor(await ctx.client.getLastOp(state.accountA.did))),
      state.accountA.recoveredCid,
    );
    state.receipts.scenario2 = {
      ...state.receipts.scenario2,
      status: "PASS",
      postRestartEntrywaySignRefusal: entrywayRefusalA,
      postRestartPlcHotKeyRejected: true,
    };

    // Scenario 3: Entryway running and refusing cooperation; Entryway hot key
    // publishes a competing op on Account B, and user key supersedes/nullifies it.
    const baseOpB = await ctx.client.getLastOp(state.accountB.did);
    assert.equal(String(await cidForCbor(baseOpB)), state.accountB.genesisCid);

    const competingHotB = await signCompetingOperation({
      baseOp: baseOpB,
      signer: hotSigner,
      destinationRotationKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
      handle: "refused-lockout.entryway.atmosbox.test",
    });
    await ctx.client.sendOperation(state.accountB.did, competingHotB.operation);

    const afterHotOpB = await ctx.client.getLastOp(state.accountB.did);
    assert.equal(String(await cidForCbor(afterHotOpB)), competingHotB.cid);
    assert.ok(
      !afterHotOpB.rotationKeys.includes(state.accountB.userKeyDid),
      "Competing hot-key op attempted to strip user key",
    );

    const userKeyB = await importKeyHex(state.accountB.userKeyHex);
    const destSigningKeyB = await Secp256k1Keypair.create();
    const supersedingB = await buildSupersedingOperation({
      baseOp: baseOpB,
      disputedOp: competingHotB.operation,
      signer: userKeyB,
      destinationEndpoint: ctx.pds3Origin,
      destinationSigningKey: destSigningKeyB.did(),
      destinationRotationKeys: [userKeyB.did()],
      retiredKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
    });
    await ctx.client.sendOperation(state.accountB.did, supersedingB.operation);

    const auditLogB = await ctx.client.getAuditableLog(state.accountB.did);
    const nullifiedHotEntry = auditLogB.find(
      (entry) => entry.cid === competingHotB.cid,
    );
    const activeSupersedingEntry = auditLogB.find(
      (entry) => entry.cid === supersedingB.cid,
    );
    assert.equal(
      nullifiedHotEntry?.nullified,
      true,
      "Competing Entryway hot-key op must be nullified in PLC audit log",
    );
    assert.equal(
      activeSupersedingEntry?.nullified,
      false,
      "User-signed superseding op must be active in PLC audit log",
    );

    const finalOpB = await ctx.client.getLastOp(state.accountB.did);
    assert.equal(String(await cidForCbor(finalOpB)), supersedingB.cid);
    const docDataB = await ctx.client.getDocumentData(state.accountB.did);
    const didDocB = await ctx.client.getDocument(state.accountB.did);
    const verifiedB = verifyRecoveredDidState({
      did: state.accountB.did,
      documentData: docDataB,
      didDocument: didDocB,
      expectedEndpoint: ctx.pds3Origin,
      expectedSigningKey: destSigningKeyB.did(),
      expectedKemKey: undefined,
      expectedRotationKeys: [userKeyB.did()],
      forbiddenRotationKeys: [ctx.offlineRecoveryDid, ctx.entrywayHotDid],
      forbiddenVerificationKeys: state.accountB.sourceVerificationKeys,
    });

    // Entryway hot key and lower-priority operator offline key are both rejected by PLC.
    const entrywayRefusalB = await assertEntrywaySignRefused(
      ctx,
      state.accountB,
    );
    const staleHotOpB = await signCompetingOperation({
      baseOp: finalOpB,
      signer: hotSigner,
      handle: "stale-hot-b.entryway.atmosbox.test",
    });
    await assertPlcSendRejected(
      ctx.client,
      state.accountB.did,
      staleHotOpB.operation,
      "PLC must reject Entryway hot key on Account B after superseding op",
    );
    const lowerPriorityOfflineForkB = await signCompetingOperation({
      baseOp: baseOpB,
      signer: offlineSigner,
      destinationRotationKeys: [ctx.offlineRecoveryDid],
    });
    await assertPlcSendRejected(
      ctx.client,
      state.accountB.did,
      lowerPriorityOfflineForkB.operation,
      "PLC must reject operator offline key attempting to override user key at index 0",
    );

    state.receipts.scenario3 = {
      status: "PASS",
      did: state.accountB.did,
      genesisCid: state.accountB.genesisCid,
      competingHotKeyOpCid: competingHotB.cid,
      competingHotKeyOpNullified: true,
      supersedingUserOpCid: supersedingB.cid,
      endpoint: verifiedB.endpoint,
      rotationKeys: verifiedB.rotationKeys,
      verificationMethodIds: verifiedB.verificationMethodIds,
      entrywaySignRefusal: entrywayRefusalB,
      plcHotKeyRejected: true,
      operatorOfflineOverrideRejected: true,
    };

    // Scenario 4b: Verify Entryway's hot key is rejected for Account C after restart.
    const entrywayRefusalC = await assertEntrywaySignRefused(
      ctx,
      state.accountC,
    );
    const currentOpC = await ctx.client.getLastOp(state.accountC.did);
    const staleHotOpC = await signCompetingOperation({
      baseOp: currentOpC,
      signer: hotSigner,
      handle: "stale-hot-c.entryway.atmosbox.test",
    });
    await assertPlcSendRejected(
      ctx.client,
      state.accountC.did,
      staleHotOpC.operation,
      "PLC must reject Entryway hot key on Account C after operator offline recovery",
    );
    state.receipts.scenario4 = {
      ...state.receipts.scenario4,
      status: "PASS",
      postRestartEntrywaySignRefusal: entrywayRefusalC,
      postRestartPlcHotKeyRejected: true,
    };

    // Scenario 5b: Verify Entryway hot-key refusal on Account D after restart.
    const entrywayRefusalD = await assertEntrywaySignRefused(
      ctx,
      state.accountD,
    );
    const currentOpD = await ctx.client.getLastOp(state.accountD.did);
    const staleHotOpD = await signCompetingOperation({
      baseOp: currentOpD,
      signer: hotSigner,
      handle: "stale-hot-d.entryway.atmosbox.test",
    });
    await assertPlcSendRejected(
      ctx.client,
      state.accountD.did,
      staleHotOpD.operation,
      "PLC must reject Entryway hot key on Account D after Space recovery",
    );
    state.receipts.scenario5 = {
      ...state.receipts.scenario5,
      status: "PASS",
      postRestartEntrywaySignRefusal: entrywayRefusalD,
      postRestartPlcHotKeyRejected: true,
    };

    const reportPath = process.env.INDEPENDENT_RECOVERY_REPORT_PATH;
    if (reportPath) {
      const sanitized = sanitizeRecoveryReport({
        schemaVersion: 1,
        completedAt: new Date().toISOString(),
        plcUrl: state.plcUrl,
        pds3Origin: state.pds3Origin,
        offlineRecoveryDid: state.offlineRecoveryDid,
        entrywayHotDid: state.entrywayHotDid,
        scenarios: state.receipts,
      });
      writePrivateText(
        reportPath,
        `${JSON.stringify(sanitized, null, 2)}\n`,
        0o644,
      );
    }
  },
);

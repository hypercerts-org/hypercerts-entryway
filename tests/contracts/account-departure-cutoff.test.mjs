import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import test from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import * as plc from "@did-plc/lib";
import { asc, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { createProtocolChallenges } from "../../dist/src/accounts/challenges.mjs";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createSecurityPrimitives } from "../../dist/src/accounts/security-primitives.mjs";
import { mountXrpc } from "../../dist/src/compose-protocol.mjs";
import { createAccountAuthority } from "../../dist/src/database/drizzle/account-authority.mjs";
import { revokeDepartedAccountAuthority } from "../../dist/src/database/drizzle/account-departure-cutoff.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createDeletion } from "../../dist/src/features/account-deletion/delete-account.mjs";
import { createAccountRecovery } from "../../dist/src/features/account-recovery/recover-account.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createStatusChange } from "../../dist/src/features/account-settings/change-status.mjs";
import { createAdminMessage } from "../../dist/src/mail/admin-message.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { createPlcOperations } from "../../dist/src/plc/operations.js";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import {
  browserSession,
  openTestDatabase,
  verifiedUser,
} from "../support/database-fixture.mjs";
import {
  insertPlacedAccount,
  placementClaimVerifier,
  registryAccountResources,
  seedRegistry,
} from "../support/registry-fixture.mjs";

const source = {
  id: "source",
  did: "did:web:source.example",
  url: "https://source.example/",
};
const email = "shared@example.test";
const backup = "backup@example.test";
const pendingEmail = "pending@example.test";
const password = "test account password";
const userId = "shared-user";
const sessionId = "shared-session";
const deviceId = "shared-device";
const clientId = "fixture-client";

async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, [source]);
  const placement = seeded.placement();
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "departure-cutoff-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ports = { db, placement, ownership, storage };
  const insert = async (label, address) => {
    const did = `did:plc:${label.repeat(24)}`;
    await insertPlacedAccount(ports, {
      did,
      handle: `${label}.example.test`,
      pdsId: source.id,
      email: address,
      emailVerified: true,
      status: "active",
    });
    return await storage.getByDid(did);
  };
  const [departing, sibling] = [
    await insert("a", email),
    await insert("b", email),
  ];
  const config = {
    issuer: "https://entryway.example.test",
    serviceDid: "did:web:entryway.example.test",
    jwtJwk: {
      ...generateKeyPairSync("ec", {
        namedCurve: "secp256k1",
      }).privateKey.export({ format: "jwk" }),
      alg: "ES256K",
    },
    betterAuthSecret: randomBytes(32).toString("hex"),
  };
  const accounts = {
    ...registryAccountResources(placement),
    storage,
    get: (did) => storage.getByDid(did),
    save: (row) => storage.saveAccount(row),
    plcClient: {
      async getDocument(did) {
        return { id: did };
      },
    },
  };
  const authority = createAccountAuthority({ db, accounts });
  const legacy = await createLegacy({ db, config, accounts });
  const stores = createOAuthStores(db, accounts);
  const proofMail = [];
  const protocolMail = [];
  const proofs = createSecurityPrimitives({
    db,
    config,
    accounts,
    legacy,
    mail: {
      async queueProof(message) {
        proofMail.push(message);
        return { async deliver() {} };
      },
    },
    authority,
    ownership,
  });
  const protocol = await createProtocolChallenges({
    db,
    config,
    accounts,
    plcMail: {
      async queueOtp(message) {
        protocolMail.push(message);
        return { async deliver() {} };
      },
    },
  });
  const recovery = createAccountRecovery({
    proofs,
    authority,
    accounts,
    legacy,
    changeEmailAuthority: () =>
      assert.fail("departed proof reached email mutation"),
  });
  const markDeparted = async (did) => {
    // Test only. Leave JSON stale: all refusal checks must use indexed status.
    assert.equal(
      await db.update(
        "accounts",
        { status: "departed" },
        eq(db.tables.accounts.did, did),
      ),
      1,
    );
  };
  const cutOff = (did) =>
    db.transact(async () => {
      await markDeparted(did);
      return await revokeDepartedAccountAuthority(db, did);
    });
  await db.transact(async () => {
    await verifiedUser(db, userId, email);
    await browserSession(
      db,
      sessionId,
      userId,
      Date.now(),
      Date.now() + 60_000,
    );
    await db.set("account:reconfirm", sessionId, { userId, at: Date.now() });
    for (const { did } of [departing, sibling])
      await authority.bindVerifiedIdentity({ did, email, userId });
    for (const type of ["sign-in", "email-verification", "forget-password"])
      await db.insert("verification", {
        id: type,
        identifier: `${type}-otp-${email}`,
        value: "fixture-state",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
    await stores.createDevice(deviceId, { lastSeenAt: new Date() });
  });
  return {
    db,
    config,
    seeded,
    ownership,
    storage,
    insert,
    accounts,
    authority,
    legacy,
    stores,
    proofs,
    protocol,
    recovery,
    proofMail,
    protocolMail,
    departing,
    sibling,
    markDeparted,
    cutOff,
  };
}

async function seedAuthority(f, row, backupAddress, destination) {
  const { did } = row;
  const {
    db,
    authority,
    legacy,
    proofs,
    protocol,
    protocolMail,
    stores,
    proofMail,
  } = f;
  await db.set("security:versions", did, 3);
  await db.set("security:revoked-at", did, 1);
  await db.set("security:deletion-authorizations", did, {
    operationId: `del-op/${did}`,
  });
  await authority.addBackupEmail(did, backupAddress);
  await authority.reservePendingEmail({
    did,
    email: destination,
    recovery: true,
    backupEmail: backupAddress,
    expiresAt: Date.now() + 60_000,
  });
  await legacy.setPassword(did, password);
  const app = await legacy.createAppPassword(did, { name: "Fixture app" });
  const secondApp = await legacy.createAppPassword(did, {
    name: "Second fixture app",
  });
  const mainSession = await legacy.createSession({ identifier: did, password });
  const appSession = await legacy.createSession({
    identifier: did,
    password: app.password,
  });
  await stores.upsertDeviceAccount(deviceId, did);
  await stores.setAuthorizedClient(did, clientId, {
    authorizedScopes: ["atproto"],
  });
  await stores.setAuthorizedClient(did, `${clientId}-2`, {
    authorizedScopes: ["atproto"],
  });
  await db.set("oauth:grant-generations", did, `initial/${did}`);
  await createApprovedOAuthToken(
    stores,
    `token/${did}`,
    { did, clientId, code: `token-code/${did}` },
    `refresh/${did}`,
  );
  await stores.rotateToken(
    `token/${did}`,
    `rotated/${did}`,
    `rotated-refresh/${did}`,
    {},
  );
  await stores.createRequest(`request/${did}`, { clientId });
  await stores.updateRequest(`request/${did}`, { did, code: `code/${did}` });
  await db.set("auth-flows", `flow/${did}`, {
    authDid: did,
    deviceId,
    authUserId: userId,
    authEmail: email,
  });
  for (const [purpose, address] of [
    ["password-reset", row.email],
    ["recovery-backup", backupAddress],
    ["recovery-new-email", destination],
  ])
    await proofs.issue(purpose, row, address);
  const tokens = Object.fromEntries(
    proofMail.splice(0).map(({ purpose, token }) => [purpose, token]),
  );
  const subject = `${did}:${row.email}`;
  await protocol.sendCode("plc-operation", subject, row.email, "email", did);
  return {
    app,
    secondApp,
    mainSession,
    appSession,
    tokens,
    subject,
    plcCode: protocolMail.pop().otp,
  };
}

async function bindAuthorizationFlow({ db, stores }, id, selection) {
  const flow = {
    id,
    clientId,
    deviceId,
    requestRecordId: `request/${id}`,
    requestOwner: `owner/${id}`,
    ...selection,
  };
  await db.transact(async () => {
    await stores.createRequest(flow.requestRecordId, {
      clientId,
      entryDevice: deviceId,
      entryOwner: flow.requestOwner,
    });
    await db.set("auth-flows", id, flow);
    await stores.setAuthorizationFlow(flow);
  });
  return flow;
}

async function assertProofsRefused(f, issued, did) {
  const invalid = { error: "InvalidToken" };
  await assert.rejects(
    f.recovery.resetPassword({
      token: issued.tokens["password-reset"],
      password,
    }),
    invalid,
  );
  await assert.rejects(
    f.recovery.completeRecovery({
      token: issued.tokens["recovery-backup"],
      newEmail: pendingEmail,
    }),
    invalid,
  );
  await assert.rejects(
    f.recovery.completeRecoveryEmail({
      token: issued.tokens["recovery-new-email"],
    }),
    invalid,
  );
  assert.equal(
    await f.protocol.consumeCode(
      "plc-operation",
      issued.subject,
      issued.plcCode,
    ),
    false,
  );
  assert.equal(await f.stores.consumeRequestCode(`code/${did}`), null);
}

const tableOrder = {
  accounts: ["did"],
  account_bindings: ["did"],
  account_departures: ["did", "hosting_generation"],
  backup_emails: ["email"],
  email_claims: ["email", "did"],
  handle_claims: ["handle"],
  key_value_state: ["namespace", "key"],
  session: ["id"],
  user: ["id"],
  verification: ["id"],
};

async function snapshot(db) {
  const tables = {};
  for (const [table, order] of Object.entries(tableOrder))
    tables[table] = await db.read(table, {
      orderBy: order.map((column) => asc(db.tables[table][column])),
    });
  return tables;
}

test("DID cutoff commits only local selected authority and preserves shared state", async (t) => {
  const f = await fixture(t);
  const { db, stores, departing, sibling } = f;
  const departingAuthority = await seedAuthority(
    f,
    departing,
    backup,
    pendingEmail,
  );
  const siblingAuthority = await seedAuthority(
    f,
    sibling,
    "sibling-backup@example.test",
    "sibling-pending@example.test",
  );
  await f.protocol.sendCode("signup", email, email);
  await bindAuthorizationFlow(f, "remembered", {
    consentDid: departing.did,
    accountHint: departing.did,
  });
  const siblingConsent = await bindAuthorizationFlow(f, "sibling-consent", {
    consentDid: sibling.did,
  });
  // Hints and the shared user are not a selected account.
  await db.set("auth-flows", "unselected", {
    authEmail: email,
    authUserId: userId,
    accountHint: departing.did,
  });
  await stores.createRequest("unselected", {
    clientId,
    parameters: { login_hint: departing.did },
  });
  const before = await snapshot(db);
  const { did } = departing;
  assert.equal(await f.cutOff(did), 4);
  const after = await snapshot(db);
  assert.deepEqual(
    after.accounts,
    before.accounts.map((row) =>
      row.did === did ? { ...row, status: "departed" } : row,
    ),
  );
  assert.deepEqual(
    after.account_bindings,
    before.account_bindings.filter((row) => row.did !== did),
  );
  assert.deepEqual(
    after.backup_emails,
    before.backup_emails.filter((row) => row.did !== did),
  );
  assert.deepEqual(
    after.email_claims,
    before.email_claims.filter(
      (row) => row.did !== did || row.purpose !== "pending",
    ),
  );
  for (const table of [
    "handle_claims",
    "account_departures",
    "session",
    "user",
    "verification",
  ])
    assert.deepEqual(after[table], before[table]);
  assert.deepEqual(after.account_departures, []);
  const sessions = [
    departingAuthority.mainSession,
    departingAuthority.appSession,
  ];
  const retiredFamilyIds = new Set(
    sessions.map(({ refreshJwt }) => decodeJwt(refreshJwt).sid),
  );
  const retiredKeys = new Map([
    ["oauth:token-successors", `token/${did}`],
    ["oauth:device-accounts", `${deviceId}/${did}`],
    ["oauth:requests", `request/${did}`],
    ["oauth:grants", did],
    ["oauth:grant-generations", did],
    ["legacy:passwords", did],
    ["security:deletion-authorizations", did],
    ["security:pending-email", did],
    ["security:versions", did],
  ]);
  const changed = before.key_value_state.filter(({ namespace, key, value }) => {
    const data = JSON.parse(value);
    switch (namespace) {
      case "legacy:apps":
      case "security:challenges":
      case "entryway:challenges":
        return data.did === did;
      case "oauth:tokens":
        return data.data.did === did;
      case "auth-flows":
        return data.authDid === did || data.consentDid === did;
      case "legacy:sessions":
        return retiredFamilyIds.has(key);
      default:
        return retiredKeys.get(namespace) === key;
    }
  });
  const changedKeys = new Set(
    changed.map(({ namespace, key }) => `${namespace}\0${key}`),
  );
  const unchanged = (rows) =>
    rows.filter(
      ({ namespace, key }) => !changedKeys.has(`${namespace}\0${key}`),
    );
  assert.deepEqual(
    unchanged(after.key_value_state),
    unchanged(before.key_value_state),
  );
  const retained = after.key_value_state.filter(({ namespace, key }) =>
    changedKeys.has(`${namespace}\0${key}`),
  );
  assert.deepEqual(
    retained
      .map(({ namespace }) => namespace)
      .sort((a, b) => Number(a > b) - Number(a < b)),
    [
      "legacy:sessions",
      "legacy:sessions",
      "oauth:grant-generations",
      "security:versions",
    ],
  );
  assert.notEqual(
    await db.get("oauth:grant-generations", did),
    `initial/${did}`,
  );
  assert.equal(await db.get("security:versions", did), 4);
  for (const id of retiredFamilyIds) {
    const row = await db.get("legacy:sessions", id);
    assert.ok(row.revokedAt);
    assert.equal(row.revocationReason, "account-revoked");
  }
  for (const { refreshJwt, accessJwt } of sessions) {
    await assert.rejects(f.legacy.refreshSession(refreshJwt), {
      error: "ExpiredToken",
    });
    await assert.rejects(f.legacy.verifyAccess(accessJwt), {
      error: "ExpiredToken",
    });
  }
  await assert.rejects(f.legacy.createSession({ identifier: did, password }), {
    error: "AuthenticationRequired",
  });
  await assert.rejects(
    f.legacy.createSession({
      identifier: did,
      password: departingAuthority.app.password,
    }),
    { error: "AuthenticationRequired" },
  );
  assert.equal(await f.legacy.verifyPassword(did, password), false);
  assert.equal(await db.get("security:deletion-authorizations", did), null);
  assert.deepEqual(
    await db.get("security:deletion-authorizations", sibling.did),
    { operationId: `del-op/${sibling.did}` },
  );
  const browserActor = (targetDid) => ({
    did: targetDid,
    kind: "better-auth",
    userId,
    sessionId,
    authenticatedAt: new Date(),
  });
  await assert.rejects(f.proofs.principal(browserActor(did)), {
    error: "AccountNotFound",
  });
  assert.equal(
    (await f.proofs.principal(browserActor(sibling.did))).did,
    sibling.did,
  );
  await assertProofsRefused(f, departingAuthority, did);
  assert.equal(
    (await f.legacy.refreshSession(siblingAuthority.mainSession.refreshJwt))
      .did,
    sibling.did,
  );
  assert.ok(await stores.getDeviceAccount(deviceId, sibling.did));
  await stores.assertAuthorizationFlow(siblingConsent);
  assert.ok(await stores.readToken(`rotated/${sibling.did}`));
  assert.match(
    (await stores.consumeRequestCode(`code/${sibling.did}`)).requestId,
    /^request\//,
  );
  assert.equal(
    await f.protocol.consumeCode(
      "plc-operation",
      siblingAuthority.subject,
      siblingAuthority.plcCode,
    ),
    true,
  );
});

test("outer rollback restores the complete local authority after the cutoff savepoint", async (t) => {
  const f = await fixture(t);
  const { db, departing } = f;
  const issued = await seedAuthority(f, departing, backup, pendingEmail);
  const consent = await bindAuthorizationFlow(f, "remembered", {
    consentDid: departing.did,
  });
  const before = await snapshot(db);
  const rollback = new Error("fixture abort after cutoff");
  await assert.rejects(
    db.transact(async () => {
      assert.equal(await f.cutOff(departing.did), 4);
      assert.equal(await f.authority.identity(departing.did), undefined);
      assert.equal(await db.get("legacy:passwords", departing.did), null);
      assert.equal(await db.get("auth-flows", consent.id), null);
      assert.equal(
        await db.get("oauth:tokens", `rotated/${departing.did}`),
        null,
      );
      assert.equal(
        await db.get("entryway:challenges", `plc-operation:${issued.subject}`),
        null,
      );
      throw rollback;
    }),
    (error) => error === rollback,
  );
  assert.deepEqual(await snapshot(db), before);
  await f.stores.assertAuthorizationFlow(consent);
  assert.equal(
    (await f.legacy.refreshSession(issued.mainSession.refreshJwt)).did,
    departing.did,
  );
});

test("normal deactivation is not departure and an existing sibling retains its claim", async (t) => {
  const f = await fixture(t);
  const { db, departing, sibling, storage, authority, legacy, stores } = f;
  const issued = await seedAuthority(f, departing, backup, pendingEmail);
  await storage.saveAccount({ ...departing, status: "deactivated" });
  const before = await snapshot(db);
  await assert.rejects(revokeDepartedAccountAuthority(db, departing.did), {
    code: "IdentityConflict",
  });
  assert.deepEqual(await snapshot(db), before);
  assert.equal(await authority.identity(departing.did), userId);
  assert.equal(
    await authority.backupOwner(backup).then(({ did }) => did),
    departing.did,
  );
  assert.equal(
    (await legacy.refreshSession(issued.mainSession.refreshJwt)).status,
    "deactivated",
  );
  assert.equal(
    (await stores.getDeviceAccount(deviceId, departing.did)).account
      .deactivated,
    true,
  );
  assert.equal(
    (await f.proofs.consume(issued.tokens["password-reset"], "password-reset"))
      .did,
    departing.did,
  );
  assert.equal(
    await f.protocol.consumeCode(
      "plc-operation",
      issued.subject,
      issued.plcCode,
    ),
    true,
  );
  assert.ok(await stores.consumeRequestCode(`code/${departing.did}`));
  const consent = await bindAuthorizationFlow(f, "deactivated-consent", {
    consentDid: departing.did,
  });
  await stores.assertAuthorizationFlow(consent);
  // Ordinary deactivation's existing cleanup is distinct from departure.
  await f.proofs.revokeAccount(departing.did);
  assert.deepEqual(await db.get("auth-flows", consent.id), consent);
  assert.equal(await authority.identity(departing.did), userId);
  assert.equal((await authority.backupOwner(backup)).did, departing.did);
  assert.equal(await legacy.hasPassword(departing.did), true);
  assert.equal(
    (await legacy.listAppPasswords(departing.did)).passwords.length,
    2,
  );
  assert.equal(await stores.getDeviceAccount(deviceId, departing.did), null);
  assert.equal(await authority.hasLiveSession(sessionId, userId), false);
  assert.deepEqual(await db.read("verification"), []);
  await legacy.setPassword(departing.did, password);
  await storage.saveAccount({ ...departing, status: "active" });
  assert.equal(
    (await legacy.createSession({ identifier: departing.did, password }))
      .active,
    true,
  );

  await f.cutOff(departing.did);
  assert.equal(
    await storage.bindVerifiedIdentity({ did: sibling.did, email, userId }),
    userId,
  );
  const newcomer = await f.insert("c", "newcomer@example.test");
  for (const [address, purpose] of [
    [email, "primary"],
    [email, "pending"],
    [backup, "primary"],
  ])
    await assert.rejects(
      storage.reserveEmail(address, newcomer.did, purpose, userId),
      { code: "EmailNotAvailable" },
    );
  await assert.rejects(storage.saveAccount({ ...newcomer, email }), {
    code: "EmailNotAvailable",
  });
  assert.equal(await storage.getHandleClaim(departing.handle), departing.did);
  assert.equal(await authority.backupOwner(backup), undefined);
  assert.deepEqual(await storage.getEmailClaim(backup), {
    did: departing.did,
    purpose: "backup",
  });
});

test("ordinary local revocation refuses missing targets without mutating authority", async (t) => {
  const f = await fixture(t);
  const { db, departing, sibling, authority, stores } = f;
  for (const { did } of [departing, sibling]) {
    await stores.upsertDeviceAccount(deviceId, did);
    await db.set("security:versions", did, 3);
  }
  const before = await snapshot(db);
  for (const did of ["", undefined, departing.handle]) {
    await assert.rejects(authority.revokeLocal(did), {
      error: "AccountNotFound",
    });
    assert.deepEqual(await snapshot(db), before);
  }
  await authority.revokeLocal(departing.did, { preserveBrowserSessions: true });
  assert.equal(await stores.getDeviceAccount(deviceId, departing.did), null);
  assert.ok(await stores.getDeviceAccount(deviceId, sibling.did));
  assert.ok(await stores.readDevice(deviceId));
  assert.equal(await authority.version(departing.did), 4);
  assert.equal(await authority.version(sibling.did), 3);
});

test("late explicit consent bind is refused but hint-only and sibling binds still work", async (t) => {
  const f = await fixture(t);
  const { stores, departing, sibling } = f;
  const hint = await bindAuthorizationFlow(f, "hint-only", {
    accountHint: departing.did,
  });
  await f.cutOff(departing.did);
  const before = await stores.readRequest(hint.requestRecordId);
  await assert.rejects(
    stores.setAuthorizationFlow(
      { ...hint, id: "late-consent", consentDid: departing.did },
      hint.id,
    ),
    { error: "invalid_request" },
  );
  assert.deepEqual(await stores.readRequest(hint.requestRecordId), before);
  await stores.assertAuthorizationFlow(hint);

  const hintOnly = { ...hint, id: "next-hint" };
  await stores.setAuthorizationFlow(hintOnly, hint.id);
  await stores.assertAuthorizationFlow(hintOnly);
  const siblingConsent = {
    ...hintOnly,
    id: "next-sibling-consent",
    consentDid: sibling.did,
  };
  await stores.setAuthorizationFlow(siblingConsent, hintOnly.id);
  await stores.assertAuthorizationFlow(siblingConsent);
});

test("persisted departed status fences even intact DID proofs and authority writers", async (t) => {
  const f = await fixture(t);
  const {
    db,
    departing,
    sibling,
    storage,
    authority,
    legacy,
    stores,
    proofs,
    protocol,
  } = f;
  const { did } = departing;
  const issued = await seedAuthority(f, departing, backup, pendingEmail);
  await stores.upsertDeviceAccount(deviceId, sibling.did);
  const verifiedAccess = await legacy.verifyAccess(
    issued.mainSession.accessJwt,
  );
  const prepared = await legacy.arrivalSessions.prepare({
    did,
    pdsId: source.id,
  });
  await stores.createRequest("late-code", {
    clientId,
    entryOwner: "attempt",
    entryDevice: deviceId,
  });
  assert.equal((await authority.pendingEmail(did)).email, pendingEmail);
  const limitsBefore = await db.list("security:limits");
  await f.markDeparted(did); // No cutoff; proofs remain current and unconsumed.
  assert.equal(await authority.pendingEmail(did), null);
  assert.equal(
    (await db.get("security:pending-email", did)).email,
    pendingEmail,
  );
  assert.deepEqual(await storage.getEmailClaim(pendingEmail), {
    did,
    purpose: "pending",
  });
  // Expired pending email on a departed DID also returns null without mutating.
  await db.set("security:pending-email", did, {
    ...(await db.get("security:pending-email", did)),
    expiresAt: Date.now() - 10_000,
  });
  assert.equal(await authority.pendingEmail(did), null);
  assert.ok(await db.get("security:pending-email", did));
  assert.deepEqual(await storage.getEmailClaim(pendingEmail), {
    did,
    purpose: "pending",
  });
  await assertProofsRefused(f, issued, did);
  assert.deepEqual(await db.list("security:limits"), limitsBefore);
  const forbidden = { error: "AccountNotFound" };
  await assert.rejects(
    authority.addBackupEmail(did, "late@example.test"),
    forbidden,
  );
  await assert.rejects(authority.removeBackupEmail(did, backup), forbidden);
  await assert.rejects(
    authority.reservePendingEmail({ did, email: "late@example.test" }),
    forbidden,
  );
  await assert.rejects(
    authority.commitEmailChange({
      did,
      email: "late-commit@example.test",
      previousEmail: email,
      recovery: false,
      verified: true,
    }),
    forbidden,
  );
  await assert.rejects(authority.confirmEmail({ did, email }), forbidden);
  await assert.rejects(authority.revokeLocal(did), forbidden);
  await assert.rejects(authority.clearDeletedAccountRecovery(did), forbidden);
  const departingActor = {
    did,
    kind: "better-auth",
    userId,
    sessionId,
    authenticatedAt: new Date(),
  };
  await assert.rejects(proofs.principal(departingActor), forbidden);
  await assert.rejects(
    proofs.completeReconfirm(departingActor, issued.tokens["password-reset"]),
    forbidden,
  );
  await assert.rejects(
    storage.reserveExternalMigration({
      workflowId: "wf-foreign-departed",
      did: "did:plc:eeeeeeeeeeeeeeeeeeeeeeee",
      handle: "foreign.example.test",
      userId,
      sessionId,
      targetPdsId: source.id,
      targetPdsUrl: source.url,
      targetPdsRevision: (await f.seeded.registry.readHost(source.id))
        .activeRevision,
      sourcePds: "https://external.example.test",
    }),
    { code: "EmailNotAvailable" },
  );
  await assert.rejects(storage.bindVerifiedIdentity({ did, email, userId }), {
    code: "AccountNotFound",
  });
  await assert.rejects(storage.rebindVerifiedIdentity({ did, email, userId }), {
    code: "AccountNotFound",
  });
  await assert.rejects(storage.bindAccountToVerifiedEmailUser({ did, email }), {
    code: "AccountNotFound",
  });
  await assert.rejects(storage.bindPlacedAccount(did, userId), {
    code: "IdentityConflict",
  });
  await assert.rejects(legacy.setPassword(did, password), {
    error: "AccountUnavailable",
  });
  await assert.rejects(legacy.verifyAccess(issued.mainSession.accessJwt), {
    error: "AccountUnavailable",
  });
  await assert.rejects(legacy.assertAccessCurrent(verifiedAccess), {
    error: "AccountUnavailable",
  });
  await assert.rejects(legacy.createSession({ identifier: did, password }), {
    error: "AccountUnavailable",
  });
  await assert.rejects(
    legacy.createSession({
      identifier: did,
      password: issued.app.password,
    }),
    { error: "AccountUnavailable" },
  );
  assert.equal(await legacy.verifyPassword(did, password), false);
  await assert.rejects(legacy.createAccountSession(did), {
    error: "AccountUnavailable",
  });
  await assert.rejects(legacy.refreshSession(issued.mainSession.refreshJwt), {
    error: "AccountUnavailable",
  });
  await assert.rejects(legacy.arrivalSessions.persist(prepared), {
    error: "AccountUnavailable",
  });
  assert.equal(await db.get("legacy:sessions", prepared.familyId), null);
  assert.equal(
    await db.get("legacy:refresh", prepared.family.currentJti),
    null,
  );
  assert.equal(
    await stores.findTokenByRefreshToken(`rotated-refresh/${did}`),
    null,
  );
  assert.equal(await stores.findTokenByCode(`token-code/${did}`), null);
  assert.deepEqual(await stores.listAccountTokens(did), []);
  assert.equal(await stores.getDeviceAccount(deviceId, did), null);
  assert.deepEqual(
    (await stores.listDeviceAccounts({ deviceId })).map(
      ({ account }) => account.did,
    ),
    [sibling.did],
  );
  await assert.rejects(stores.getAccount(did), { error: "invalid_request" });
  await assert.rejects(stores.upsertDeviceAccount(deviceId, did), {
    error: "invalid_request",
  });
  await assert.rejects(stores.setAuthorizedClient(did, "late-client", {}), {
    error: "invalid_request",
  });
  await assert.rejects(
    stores.createRequest("late-selected", { did, clientId }),
    { error: "invalid_request" },
  );
  await assert.rejects(
    stores.updateRequest("late-code", { did, code: "late" }),
    { error: "invalid_request" },
  );
  await assert.rejects(
    stores.setAuthorizationFlow({
      id: "late-flow",
      authDid: did,
      clientId,
      deviceId,
      requestRecordId: "late-code",
      requestOwner: "attempt",
    }),
    { error: "invalid_request" },
  );
  await assert.rejects(
    stores.rotateToken(`rotated/${did}`, "late-token", "late-refresh", {}),
    { error: "invalid_grant" },
  );
  assert.equal(await stores.readToken(`rotated/${did}`), null);
  assert.deepEqual(await proofs.issue("password-reset", departing, email), {});
  assert.equal(f.proofMail.length, 0);
  await assert.rejects(
    protocol.sendCode("plc-operation", issued.subject, email, "email", did),
    { error: "InvalidToken" },
  );
  assert.equal(f.protocolMail.length, 0);
  assert.equal(await db.get("oauth:tokens", "late-token"), null);
  assert.equal((await db.get("oauth:requests", "late-code")).code, undefined);
  assert.equal(await db.get("security:versions", did), 3);
  assert.equal(
    (await db.get("entryway:challenges", `plc-operation:${issued.subject}`))
      .attempts,
    0,
  );
  for (const token of Object.values(issued.tokens)) {
    const row = await db.get("security:challenges", token.split(".")[0]);
    assert.equal(row.attempts, 0);
    assert.equal(row.consumedAt, undefined);
  }
});

for (const withCutoff of [false, true]) {
  test(`consumed OAuth code cannot issue after ${withCutoff ? "cutoff" : "indexed departure alone"}`, async (t) => {
    const { db, stores, departing, cutOff, markDeparted } = await fixture(t);
    const { did } = departing;
    await stores.createRequest("exchange", { clientId });
    await stores.updateRequest("exchange", { did, code: "exchange-code" });
    await stores.runExchange(async () => {
      assert.equal(
        (await stores.consumeRequestCode("exchange-code")).requestId,
        "exchange",
      );
      if (withCutoff) await cutOff(did);
      else await markDeparted(did);
      await assert.rejects(
        stores.createToken(
          "late-token",
          { did, clientId, code: "exchange-code" },
          "late-refresh",
        ),
        { error: "invalid_grant" },
      );
    });
    assert.equal(await db.get("oauth:tokens", "late-token"), null);
    assert.equal(await db.get("oauth:requests", "exchange"), null);
  });
}

test("a legacy app password whose first read won cannot persist after the cutoff", async (t) => {
  const f = await fixture(t);
  const { accounts, departing, legacy } = f;
  const read = accounts.get;
  const captured = Promise.withResolvers();
  const resume = Promise.withResolvers();
  accounts.get = async (did) => {
    const row = await read(did);
    if (did === departing.did) {
      accounts.get = read;
      captured.resolve();
      await resume.promise;
    }
    return row;
  };
  const issuance = legacy.createAppPassword(departing.did, {
    name: "Late app",
  });
  const refused = assert.rejects(issuance, { error: "AccountUnavailable" });
  try {
    await captured.promise;
    await f.cutOff(departing.did);
  } finally {
    resume.resolve();
  }
  await refused;
  assert.deepEqual(await legacy.listAppPasswords(departing.did), {
    passwords: [],
  });
});

test("revokeDepartedAccountAuthority validates DIDs, is repeatable, and runs under withOperationFence", async (t) => {
  const f = await fixture(t);
  const { db, ownership, stores, departing, sibling } = f;
  await seedAuthority(f, departing, backup, pendingEmail);
  await stores.createDevice("second-device", { lastSeenAt: new Date() });
  await stores.upsertDeviceAccount("second-device", departing.did);
  await stores.upsertDeviceAccount("second-device", sibling.did);
  const before = await snapshot(db);
  for (const invalidDid of ["", undefined, null, 123, departing.handle]) {
    await assert.rejects(revokeDepartedAccountAuthority(db, invalidDid), {
      code: "IdentityConflict",
    });
    assert.deepEqual(await snapshot(db), before);
  }
  const proofVersion = await ownership.accountStep(
    departing.did,
    { kind: "departure-cutoff-test", request: {} },
    () =>
      db.transact(async () => {
        await f.markDeparted(departing.did);
        return await revokeDepartedAccountAuthority(db, departing.did);
      }),
  );
  assert.equal(proofVersion, 4);
  assert.equal(
    await db.get("security:deletion-authorizations", departing.did),
    null,
  );
  assert.equal(
    await stores.getDeviceAccount("second-device", departing.did),
    null,
  );
  assert.ok(await stores.getDeviceAccount("second-device", sibling.did));
  assert.equal(await revokeDepartedAccountAuthority(db, departing.did), 5);
});

test("service-auth JWT, DPoP, and remote-PDS/mail/invite/recovery handlers refuse departed accounts without side effects", async (t) => {
  const f = await fixture(t);
  const { db, config, seeded, ownership, storage, accounts, legacy, stores } =
    f;
  const signer = await Secp256k1Keypair.create();
  const { did: signerDid, op } = await plc.createOp({
    signingKey: signer.did(),
    rotationKeys: [signer.did()],
    handle: "departed-xrpc.example.test",
    pds: "https://new-pds.example.test",
    signer,
  });
  await insertPlacedAccount(
    { db, placement: seeded.placement(), ownership, storage },
    {
      did: signerDid,
      handle: "departed-xrpc.example.test",
      pdsId: source.id,
      email: "solo-departed@example.test",
      emailVerified: true,
      status: "active",
    },
  );
  await f.authority.addBackupEmail(signerDid, "solo-backup@example.test");
  await f.markDeparted(signerDid);
  const departedRow = await storage.getByDid(signerDid);
  assert.equal(departedRow.status, "departed");

  // 1. Service-auth JWT and DPoP defense-in-depth refusal in protocol-authentication
  const sideEffects = [];
  const xrpcAccounts = {
    ...accounts,
    plcClient: {
      async getDocument(id) {
        assert.equal(id, signerDid);
        return plc.formatDidDoc({ did: signerDid, ...op });
      },
    },
    async setStatus(did, status) {
      sideEffects.push({ kind: "setStatus", did, status });
    },
    async deleteAccount(did) {
      sideEffects.push({ kind: "deleteAccount", did });
    },
    serialized: (did, operation, intent) =>
      ownership.accountStep(did, intent, operation),
  };
  const routes = new Map();
  const app = Object.fromEntries(
    ["get", "post", "all"].map((method) => [
      method,
      (path, ...handlers) => routes.set(`${method}:${path}`, handlers.at(-1)),
    ]),
  );
  const xrpcConfig = { ...config, adminPassword: "fixture-admin-password" };
  let readTokenOverride = null;
  await mountXrpc({
    app,
    db,
    config: xrpcConfig,
    accounts: xrpcAccounts,
    legacy,
    security: {
      async requestAccountDelete() {
        sideEffects.push({ kind: "requestAccountDelete" });
      },
      async deleteAccount() {
        sideEffects.push({ kind: "security.deleteAccount" });
      },
    },
    oauth: {
      provider: {
        nextDpopNonce: () => "nonce-1",
        async authenticateRequest() {
          return {
            sub: signerDid,
            jti: "dpop-jti-1",
            aud: source.did,
            scope: "atproto",
            iat: Math.floor(Date.now() / 1000),
          };
        },
      },
      stores: {
        async readToken(jti) {
          return readTokenOverride
            ? readTokenOverride(jti)
            : stores.readToken(jti);
        },
      },
    },
    protocolOperations: {
      async submitPlcOperation(a, body) {
        sideEffects.push({ kind: "submitPlcOperation", did: a.did, body });
      },
      ...(await createAdminMessage({
        mail: {
          async sendAdmin(message) {
            sideEffects.push({ kind: "sendEmail", message });
          },
        },
        db: {
          transact: (run) => run(),
          async set(namespace, _key, value) {
            sideEffects.push({ kind: "record", namespace, value });
          },
        },
        config: xrpcConfig,
        accounts: xrpcAccounts,
      })),
      async checkAccountStatus(a) {
        sideEffects.push({ kind: "checkAccountStatus", did: a.did });
        return {};
      },
    },
  });
  const invoke = (
    name,
    { method = "post", body, query = {}, authorization } = {},
  ) =>
    new Promise((resolve, reject) => {
      const path = `/xrpc/com.atproto.${name}`;
      const req = {
        method: method.toUpperCase(),
        originalUrl: path,
        headers: authorization ? { authorization } : {},
        body,
        query,
      };
      const res = {
        set() {
          return this;
        },
        json: resolve,
      };
      req.res = res;
      const handler = routes.get(`${method}:${path}`);
      if (!handler) throw new Error(`Missing mounted route ${name}`);
      Promise.resolve(handler(req, res, reject)).catch(reject);
    });
  const serviceJwt = (name) =>
    createServiceJwt({
      iss: signerDid,
      aud: xrpcConfig.serviceDid,
      lxm: `com.atproto.${name}`,
      keypair: signer,
    });
  for (const [name, method, body] of [
    ["server.activateAccount", "post", {}],
    ["server.deactivateAccount", "post", {}],
    ["identity.submitPlcOperation", "post", { operation: {} }],
    [
      "admin.sendEmail",
      "post",
      {
        recipientDid: signerDid,
        content: "hi",
        senderDid: signerDid,
      },
    ],
    ["server.checkAccountStatus", "get", undefined],
  ]) {
    await assert.rejects(
      invoke(name, {
        method,
        body,
        authorization: `Bearer ${await serviceJwt(name)}`,
      }),
      { status: 401, error: "AccountNotFound" },
    );
  }
  // DPoP defense-in-depth: even if readToken returns a stored token, departed is refused with 403.
  readTokenOverride = () => ({ data: { did: signerDid } });
  await assert.rejects(
    invoke("server.checkAccountStatus", {
      method: "get",
      authorization: "DPoP dpop-token-1",
    }),
    { status: 403, error: "AccountUnavailable" },
  );
  // Admin sendEmail also refuses departed recipient without sending mail.
  const basicAdmin = `Basic ${Buffer.from(`admin:${xrpcConfig.adminPassword}`).toString("base64")}`;
  await assert.rejects(
    invoke("admin.sendEmail", {
      body: {
        recipientDid: signerDid,
        content: "hi",
        senderDid: "did:web:admin.example.test",
      },
      authorization: basicAdmin,
    }),
    { status: 404, error: "AccountNotFound" },
  );
  // resolveHandle refuses departed handle.
  await assert.rejects(
    invoke("identity.resolveHandle", {
      method: "get",
      query: { handle: departedRow.handle },
    }),
    { status: 400, error: "HandleNotFound" },
  );
  assert.deepEqual(sideEffects, []);

  // 2. change-status and delete-account refuse departed before writing journal or calling PDS
  const journalCalls = [];
  const pdsAdminCalls = [];
  const setStatus = createStatusChange({
    db,
    get: (did) => storage.getByDid(did),
    save: () => assert.fail("save must not run for departed"),
    journal: async (op) => journalCalls.push(op),
    serialized: (_did, fn) => fn(),
    assertNoMigration: async () => {},
    admin: async (...args) => pdsAdminCalls.push(args),
  });
  await assert.rejects(setStatus(signerDid, "active"), {
    status: 404,
    error: "AccountNotFound",
  });
  await assert.rejects(setStatus(signerDid, "deactivated"), {
    status: 404,
    error: "AccountNotFound",
  });
  const { deleteAccount } = createDeletion({
    db,
    get: (did) => storage.getByDid(did),
    save: () => assert.fail("save must not run for departed"),
    journal: async (op) => journalCalls.push(op),
    serialized: (_did, fn) => fn(),
    ownership,
    assertNoMigration: async () => {},
    admin: async (...args) => pdsAdminCalls.push(args),
  });
  await assert.rejects(deleteAccount(signerDid), {
    status: 404,
    error: "AccountNotFound",
  });
  assert.deepEqual(journalCalls, []);
  assert.deepEqual(pdsAdminCalls, []);

  // 3. signPlcOperation & submitPlcOperation refuse departed without touching PDS or custody
  const plcSideEffects = [];
  const plcOps = createPlcOperations({
    db,
    custody: {
      async recordSigned() {
        plcSideEffects.push("recordSigned");
      },
    },
    config: xrpcConfig,
    accounts: {
      ...accounts,
      ownership,
      placement: seeded.placement(),
      registryVerifier: seeded.verifier,
      serialized: (did, operation, intent) =>
        ownership.accountStep(did, intent, operation),
      plcClient: {
        async getLastOp() {
          return {
            type: "plc_operation",
            rotationKeys: [signer.did()],
            verificationMethods: { atproto: signer.did() },
            alsoKnownAs: [`at://${departedRow.handle}`],
            services: {
              atproto_pds: {
                type: "AtprotoPersonalDataServer",
                endpoint: source.url,
              },
            },
            prev: null,
          };
        },
      },
      plcSigner: {
        async signPublicUpdate(_current, _replacement, authorize) {
          await authorize({}, "bafy-fixture");
          plcSideEffects.push("signed");
          return {};
        },
      },
      pdsFor() {
        plcSideEffects.push("pdsFor");
        throw new Error("pdsFor must not run for departed");
      },
      async observeCustody() {
        plcSideEffects.push("observeCustody");
      },
    },
    sendCode: async () => {
      plcSideEffects.push("sendCode");
      return {};
    },
    consumeCode: async () => {
      plcSideEffects.push("consumeCode");
      return true;
    },
  });
  await assert.rejects(
    plcOps.signPlcOperation(departedRow, { token: "123456" }),
    { error: "InvalidToken" },
  );
  await assert.rejects(
    plcOps.submitPlcOperation(departedRow, {
      operation: { type: "plc_operation" },
    }),
    { status: 404, code: "AccountNotFound" },
  );
  assert.deepEqual(plcSideEffects, []);

  // 4. createInviteCode refuses departed accounts without writing an invite
  const invites = await createInvites({ db, config: xrpcConfig, accounts });
  await assert.rejects(
    invites.createInviteCode({ useCount: 1, forAccount: signerDid }),
    { error: "AccountNotFound" },
  );
  assert.deepEqual(await db.list("entryway:invites"), []);

  // 5. recover-account takes early-exit rate-limited path for departed without sending mail
  const mailBefore = f.proofMail.length;
  assert.deepEqual(
    await f.recovery.requestPasswordReset({
      email: "solo-departed@example.test",
    }),
    {},
  );
  assert.deepEqual(
    await f.recovery.requestRecovery({ email: "solo-backup@example.test" }),
    {},
  );
  assert.equal(f.proofMail.length, mailBefore);
  const limitKeys = (await db.list("security:limits")).map(({ key }) => key);
  assert.ok(
    limitKeys.some((key) =>
      key.startsWith("request/solo-departed@example.test/"),
    ),
  );
  assert.ok(
    limitKeys.some((key) =>
      key.startsWith("request/solo-backup@example.test/"),
    ),
  );
});

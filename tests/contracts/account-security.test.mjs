import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import { Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import {
  query,
  failureTrigger,
  removeFailureTrigger,
  hasFailure,
} from "../support/database-fixture.mjs";
import { createSecurityPrimitives } from "../../dist/src/accounts/security-primitives.mjs";
import {
  createOperationOwnership,
  requestDigest,
} from "../../dist/src/accounts/operation-ownership.js";
import { createConnectedAppsActions } from "../../dist/src/features/connected-apps/actions.mjs";
import { createAccountAccess } from "../../dist/src/accounts/account-access.mjs";
import {
  SHARED_PASSWORD_ACTOR,
  fleetAdmin,
} from "../../dist/src/accounts/admin-audit.js";
import { createArrivalStorage } from "../../dist/src/database/drizzle/migration-arrival.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createAccountAuthority } from "../../dist/src/database/drizzle/account-authority.mjs";
import { createProtocolChallenges } from "../../dist/src/accounts/challenges.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, scrypt } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createServiceJwt } from "@atproto/xrpc-server";
import { eq } from "drizzle-orm";
import express from "express";
import { exportJWK, generateKeyPair } from "jose";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  insertPlacedAccount,
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  ATPROTO_APP_SCRYPT_FORMAT,
  ATPROTO_SCRYPT_FORMAT,
  expectedAtprotoAppSalt,
} from "../../dist/src/authentication/password-crypto.mjs";
import { createOAuth } from "../../dist/src/features/oauth-authorization/provider.mjs";
import {
  createLegacy,
  LEGACY_SCOPES,
} from "../../dist/src/oauth/legacy-credentials.mjs";
import { createAccountSecurity } from "../../dist/src/compose-account-security.mjs";
import { createAccountTakedown } from "../../dist/src/features/account-takedown/set-takedown.js";
import { createProtocolRouting } from "../../dist/src/http/protocol-authentication.mjs";
import { mountAccountSettingsXrpc } from "../../dist/src/features/account-settings/xrpc-routes.mjs";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { MailTransportError } from "../../dist/src/mail/port.js";
import { createOtpMessage } from "../../dist/src/mail/templates.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import { createAccountMigration } from "../../dist/src/features/pds-migration/move-between-pds.mjs";
import { installProtocolConformance } from "../support/protocol-differences.mjs";

// The HTTP test below mounts the real security operations behind these three
// methods, so their answers must conform to the reference lexicons. The mount
// also holds a stand-in for checkAccountStatus, which is not checked.
const appPasswordRefusal = {
  "InsufficientScope 403":
    "an app-password session is refused with 403 InsufficientScope; a stock server answers 400 InvalidToken",
};
const conformance = await installProtocolConformance(
  express,
  [
    "com.atproto.server.requestEmailUpdate",
    "com.atproto.server.updateEmail",
    "com.atproto.server.confirmEmail",
  ],
  {
    differences: {
      "com.atproto.server.requestEmailUpdate": appPasswordRefusal,
      "com.atproto.server.updateEmail": appPasswordRefusal,
    },
  },
);
after(() => {
  conformance.restore();
  assert.deepEqual(conformance.unexplained(), []);
  assert.deepEqual(conformance.unused(), []);
});

async function fixture(
  t,
  { initialLogin = true, independent = false, thirdHost = false } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-account-security-"));
  const path = join(directory, "account-authority.sqlite");
  const { privateKey } = await generateKeyPair("ES256K", { extractable: true });
  const config = {
    issuer: "https://entryway.atmosbox.test",
    serviceDid: "did:web:entryway.atmosbox.test",
    clientUrl: "https://client.atmosbox.test",
    jwtJwk: { ...(await exportJWK(privateKey)), alg: "ES256K" },
    dpopSecret: randomBytes(32).toString("hex"),
    betterAuthSecret: randomBytes(32).toString("hex"),
    handleDomains: [".entryway.atmosbox.test"],
  };
  const hosts = [
    {
      id: "pds1",
      did: "did:web:pds1.entryway.atmosbox.test",
      // Canonical origin form: registry staging stores the normalized URL
      // and placed rows carry it back.
      url: "https://pds1.entryway.atmosbox.test/",
    },
    {
      id: "pds2",
      did: "did:web:pds2.entryway.atmosbox.test",
      url: "https://pds2.entryway.atmosbox.test/",
    },
  ];
  if (thirdHost)
    hosts.push({
      id: "pds3",
      did: "did:web:pds3.example.test",
      url: "https://pds3.example.test/",
    });
  // Seeding the registry requires a registry-bootstrap authority, so the
  // fixture opens the database the way the product does in that phase.
  const open = async () => openDatabase(await testDatabaseConfiguration(path));
  let db = await open();
  // Registered before anything can throw, so the database never leaks.
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // The host list is seeded into the real registry; the storage guard is the
  // same placement claim verifier the product composition builds.
  const seeded = await seedRegistry(db, hosts);
  let placement = seeded.placement(db);
  let ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "account-security-fixture",
  });
  // Local account authority is real SQLite; external PDS deletion is the only
  // mocked boundary. Better Auth, password hashing, and token stores are real.
  let storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const accounts = {
    get placement() {
      return placement;
    },
    associatedPds: () => placement.associatedResources(),
    async reserveExternalMigration(input) {
      const request = {
        workflowId: input.workflowId,
        targetPdsUrl: input.targetPdsUrl,
      };
      return ownership.run(
        input.did,
        { kind: "external-migration", request },
        () =>
          db.transact(async () => {
            const saved = await placement.reserve(
              ownership.currentClaim,
              "external-migration",
              requestDigest(request),
              ["external-target-key"],
              input.targetPdsId,
            );
            await storage.reserveExternalMigration({
              ...input,
              targetPdsRevision: saved.revision,
            });
            await ownership.checkpoint("owner-confirmed", {
              workflowId: input.workflowId,
            });
          }),
      );
    },
    async resourceFor(row) {
      const resource = await placement.resolveCurrent(
        row.pdsId,
        row.pdsRevision,
      );
      return resource?.url === row.pdsUrl ? resource : undefined;
    },
    get storage() {
      return storage;
    },
    plcClient: {
      async getDocument(did) {
        return { id: did };
      },
    },
    async get(identifier) {
      return (
        (await storage.getByDid(identifier)) ??
        (await storage.getByHandle(identifier))
      );
    },
    async list() {
      return await storage.listAccounts();
    },
    async save(row) {
      if (await storage.getByDid(row.did)) await storage.saveAccount(row);
      else
        await insertPlacedAccount({ db, placement, ownership, storage }, row);
    },
    async deleteAccount(did) {
      await accounts.save({ ...(await accounts.get(did)), status: "deleted" });
    },
  };
  const alice = {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    email: "alice@example.com",
    handle: "alice.entryway.atmosbox.test",
    status: "active",
    pdsId: "pds1",
    pdsUrl: hosts[0].url,
    pdsRevision: (await seeded.registry.readHost(hosts[0].id)).activeRevision,
  };
  const bob = {
    ...alice,
    did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    email: "bob@example.com",
    handle: "bob.entryway.atmosbox.test",
  };
  await accounts.save(alice);
  await accounts.save(bob);
  const f = {
    accounts,
    config,
    hosts,
    seeded,
    alice,
    bob,
    failMail: false,
    sends: 0,
    get placement() {
      return placement;
    },
  };
  if (independent && db.backend === "postgresql") {
    const configuration = await testDatabaseConfiguration(path);
    f.contenderName = `entryway-credential-${randomUUID()}`;
    const url = new URL(configuration.url);
    url.searchParams.set("application_name", f.contenderName);
    f.secondDb = await openDatabase({ ...configuration, url: String(url) });
    t.after(() => f.secondDb.close());
    f.secondPlacement = seeded.placement(f.secondDb);
    f.secondOwnership = createOperationOwnership({
      store: createOperationOwnershipStore(f.secondDb),
      workerId: f.contenderName,
    });
  } else {
    f.secondDb = db;
    f.secondPlacement = placement;
    f.secondOwnership = ownership;
  }
  const messages = new Map();
  async function boot() {
    const read = db.get.bind(db);
    db.get = async (namespace, key) => {
      if (namespace !== "outbox") return read(namespace, key);
      await f.mail.retryPending();
      return messages.get(key) ?? null;
    };
    f.db = db;
    const accountAccess = createAccountAccess(storage);
    f.mail = createMailFeature({
      outbox: createMailOutbox(db),
      transport: {
        deliver: async (message) => {
          f.sends++;
          if (f.failMail) throw new MailTransportError("permanent");
          const otp = /^(\d{8})$/m.exec(message.text)?.[1];
          const token = /confirmation token is ([A-Za-z0-9_-]+\.\d{8})/.exec(
            message.text,
          )?.[1];
          messages.set(message.recipient, {
            email: message.recipient,
            type: message.purpose,
            otp,
            token,
          });
        },
      },
    });
    f.oauth = await createOAuth({
      app: express(),
      db,
      config,
      accounts,
      accountAccess,
      mail: f.mail,
    });
    f.legacy = await createLegacy({ db, config, accounts });
    f.security = await createAccountSecurity({
      db,
      config,
      accounts,
      accountAccess,
      oauth: f.oauth,
      legacy: f.legacy,
      mail: f.mail,
    });
  }
  f.signIn = async (email) => {
    await f.oauth.sendSignInCode(email);
    const response = await f.oauth.verifySignInCode({
      email,
      otp: (await db.get("outbox", email)).otp,
    });
    assert.equal(response.status, 200);
    const identity = response.principal;
    // This fixture explicitly establishes existing-account ownership; production sign-in only reads it.
    const [existing] = await storage.listByEmail(email);
    if (existing)
      await createAccountAuthority({ db, accounts }).bindVerifiedIdentity({
        did: existing.did,
        email: existing.email,
        userId: identity.userId,
      });
    await f.security.assertLoginEmail(identity);
    const cookies = [];
    response.commitCookies({ append: (_name, value) => cookies.push(value) });
    const cookie = cookies.map((value) => value.split(";")[0]).join("; ");
    const session = await f.oauth.requireSession({ headers: { cookie } });
    const [row] = await storage.listByEmail(email);
    return {
      cookie,
      user: { id: identity.userId, email: identity.email },
      actor: {
        did: row?.did,
        kind: "better-auth",
        userId: identity.userId,
        sessionId: session.sessionId,
        authenticatedAt: session.authenticatedAt,
      },
    };
  };
  f.token = async (email) => (await db.get("outbox", email)).token;
  // Registry-admitted row writer; the bindings track reopen().
  f.insertPlaced = (row) =>
    insertPlacedAccount({ db, placement, ownership, storage }, row);
  f.reopen = async () => {
    await db.close();
    db = await open();
    placement = seeded.placement(db);
    ownership = createOperationOwnership({
      store: createOperationOwnershipStore(db),
      workerId: "account-security-fixture",
    });
    storage = createAccountStorage(
      db,
      placementClaimVerifier(placement, ownership),
    );
    await boot();
  };
  await boot();
  if (initialLogin) {
    f.login = await f.signIn(alice.email);
    f.actor = f.login.actor;
  }
  return f;
}

/** The owner's moves with the real one-time codes. The source answers with
 * `source.blobs`, and every other request to a PDS fails. */
async function ownerMoves(t, f) {
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(f.db),
  });
  f.accounts.ownership = ownership;
  f.accounts.serialized = (did, perform, intent) =>
    ownership.accountStep(did, intent, perform);
  const migration = await createAccountMigration({
    db: f.db,
    config: f.config,
    accounts: f.accounts,
    security: f.security,
    custody: createCustodyInventoryStorage(f.db),
    transfers: createActiveDidTransferStore(f.db),
    placement: f.placement,
    registryVerifier: f.seeded.verifier,
    registryTransport: (url, options) => fetch(url, options),
  });
  const originalFetch = globalThis.fetch;
  const calls = [];
  const source = { blobs: 0 };
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const { pathname } = new URL(String(url));
    if (pathname.endsWith("/com.atproto.server.checkAccountStatus"))
      return Response.json({ expectedBlobs: source.blobs });
    if (pathname.endsWith("/com.atproto.space.listSpaces"))
      return Response.json({ error: "MethodNotImplemented" }, { status: 501 });
    throw new Error("destination unavailable");
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  return { migration, calls, source };
}

test("a browser-authorized managed move excludes a later move to another destination", async (t) => {
  const f = await fixture(t, { thirdHost: true });
  const { migration, calls } = await ownerMoves(t, f);

  await migration.requestMigration(f.actor, { pdsId: "pds2" });
  const firstToken = await f.token(f.alice.email);
  const [firstChallengeId] = firstToken.split(".");
  await assert.rejects(
    migration.importAccount(f.actor, {
      did: f.alice.did,
      pdsId: "pds2",
      token: firstToken,
    }),
    /destination unavailable/,
  );
  const winner = await f.db.get(
    "migration:operations",
    `migrate:${f.alice.did}`,
  );
  assert.equal(winner.phase, "authorized");
  assert.equal(winner.targetPdsId, "pds2");
  const firstChallenge = await f.db.get(
    "security:challenges",
    firstChallengeId,
  );
  assert.equal(winner.id, firstChallenge.data.operationId);
  assert.ok(firstChallenge.consumedAt);
  const callsAfterWinner = [...calls];
  // The source is asked for its blobs before the code is mailed and before it is
  // used, and not again while a move is saved.
  assert.equal(callsAfterWinner.length, 5);
  for (const url of callsAfterWinner.slice(0, 4))
    assert.match(
      url,
      /^https:\/\/pds1\.entryway\.atmosbox\.test\/xrpc\/com\.atproto\.(server\.checkAccountStatus|space\.listSpaces\?limit=100)$/,
    );
  assert.match(
    callsAfterWinner[4],
    /^https:\/\/pds2\.entryway\.atmosbox\.test\//,
  );

  await migration.requestMigration(f.actor, { pdsId: "pds3" });
  const secondToken = await f.token(f.alice.email);
  const [secondChallengeId] = secondToken.split(".");
  const secondChallenge = await f.db.get(
    "security:challenges",
    secondChallengeId,
  );
  assert.notEqual(secondChallenge.data.operationId, winner.id);
  await assert.rejects(
    migration.importAccount(f.actor, {
      did: f.alice.did,
      pdsId: "pds3",
      token: secondToken,
    }),
    { code: "OperationPending" },
  );
  assert.equal(
    (await f.db.get("security:challenges", secondChallengeId)).consumedAt,
    undefined,
  );
  assert.deepEqual(calls, callsAfterWinner);
  assert.deepEqual(
    await f.db.get("migration:operations", `migrate:${f.alice.did}`),
    winner,
  );
  assert.deepEqual(
    (await f.db.list("migration:history")).map(({ value }) => value),
    [winner],
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), [
    { did: f.alice.did, operation_id: winner.id, transfer_kind: "managed" },
  ]);
});

test("an owner's move that its blobs stop leaves the code unused, and the same code works later", async (t) => {
  const f = await fixture(t);
  const { migration, calls, source } = await ownerMoves(t, f);
  await migration.requestMigration(f.actor, { pdsId: "pds2" });
  const token = await f.token(f.alice.email);
  const challenge = () => f.db.get("security:challenges", token.split(".")[0]);
  const issued = await challenge();
  const move = () =>
    migration.importAccount(f.actor, {
      did: f.alice.did,
      pdsId: "pds2",
      token,
    });
  source.blobs = 1001;
  await assert.rejects(move(), { error: "MigrationLimitExceeded" });
  assert.deepEqual(await challenge(), issued);
  assert.deepEqual(await f.db.list("migration:history"), []);
  assert.ok(
    calls.every((url) => /\.(checkAccountStatus|listSpaces)(\?|$)/.test(url)),
  );

  source.blobs = 0;
  await assert.rejects(move(), /destination unavailable/);
  assert.ok((await challenge()).consumedAt);
  assert.equal((await f.db.list("migration:history")).length, 1);
});

test("wrong codes cannot repeat the look at an account's blobs without end", async (t) => {
  const f = await fixture(t);
  const { migration, calls } = await ownerMoves(t, f);
  const attempt = () =>
    migration.importAccount(f.actor, {
      did: f.alice.did,
      pdsId: "pds2",
      token: "unknown.00000000",
    });
  // The budget is counted in windows of ten minutes of the clock.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let count = 0; count < 10; count += 1)
    await assert.rejects(attempt(), { error: "InvalidToken" });
  assert.equal(calls.length, 20);
  const limited = { status: 429, error: "RateLimitExceeded" };
  await assert.rejects(attempt(), limited);
  await assert.rejects(
    migration.requestMigration(f.actor, { pdsId: "pds2" }),
    limited,
  );
  assert.equal(calls.length, 20);
});

async function bindSiblingToSharedEmail(f, sharedUserId) {
  const sibling = { ...f.bob, email: f.alice.email };
  await f.db.transact(async () => {
    await f.accounts.storage.releaseEmail(f.bob.email, sibling.did, "primary");
    await f.accounts.storage.saveAccount(sibling);
    await f.accounts.storage.reserveEmail(
      f.alice.email,
      sibling.did,
      "primary",
      sharedUserId,
    );
    await f.accounts.storage.bindVerifiedIdentity({
      did: sibling.did,
      email: f.alice.email,
      userId: sharedUserId,
    });
  });
  return sibling;
}

async function waitForCredentialBarrier(barrier, operation, label) {
  let timer;
  try {
    await Promise.race([
      barrier,
      operation.then(
        () => {
          throw new Error(`${label}: operation completed before the barrier`);
        },
        (error) => {
          throw error;
        },
      ),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label}: barrier timed out`)),
          15_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test(
  "browser app password creation rechecks the selected binding after a mailbox change",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t);
    await bindSiblingToSharedEmail(f, f.login.user.id);
    const ownership = createOperationOwnership({
      store: createOperationOwnershipStore(f.db),
    });
    let enteredResolve, resumeResolve;
    const entered = new Promise((resolve) => {
      enteredResolve = resolve;
    });
    const resume = new Promise((resolve) => {
      resumeResolve = resolve;
    });
    let pause = true;
    f.accounts.serialized = async (did, run, intent) => {
      if (pause) {
        enteredResolve();
        await resume;
      }
      return ownership.accountStep(did, intent, run);
    };
    const accountAccess = createAccountAccess(f.accounts.storage);
    const actions = createConnectedAppsActions({
      db: f.db,
      accounts: f.accounts,
      accountAccess,
      security: f.security,
      legacy: f.legacy,
      console: { needed() {} },
    });
    const session = await f.oauth.requireSession({
      headers: { cookie: f.login.cookie },
    });
    const response = {
      set() {},
      status() {
        return this;
      },
      type() {
        return this;
      },
      send() {},
    };
    const issue = (did, principal, identity, name) =>
      actions["app-password-create"]({
        req: { body: {} },
        res: response,
        account: { did },
        principal,
        session: identity,
        value: () => name,
      });
    const pendingIssue = issue(f.alice.did, f.actor, session, "stale-name");
    const rejectedIssue = assert.rejects(pendingIssue, {
      code: "AccountMismatch",
    });
    // The assertion may reject before the barrier is reached; observe it now
    // and assert it after releasing the paused operation.
    void rejectedIssue.catch(() => {});
    // Release the paused request even if the mailbox change or barrier fails.
    try {
      await waitForCredentialBarrier(
        entered,
        pendingIssue,
        "issuance admission",
      );
      await f.security.requestEmailUpdate(f.actor);
      await f.security.updateEmail(f.actor, {
        email: "replacement@example.com",
        token: await f.token(f.alice.email),
      });
      await f.security.confirmEmail(f.actor, {
        email: "replacement@example.com",
        token: await f.token("replacement@example.com"),
      });
    } finally {
      pause = false;
      resumeResolve();
      await Promise.allSettled([pendingIssue, rejectedIssue]);
    }
    await rejectedIssue;
    assert.deepEqual(
      (await f.legacy.listAppPasswords(f.alice.did)).passwords,
      [],
    );
    assert.deepEqual(
      (await f.legacy.listAppPasswords(f.bob.did)).passwords,
      [],
    );
    const newLogin = await f.signIn("replacement@example.com");
    const newSession = await f.oauth.requireSession({
      headers: { cookie: newLogin.cookie },
    });
    await issue(f.alice.did, newLogin.actor, newSession, "new-owner");
    const siblingLogin = await f.signIn(f.alice.email);
    const siblingSession = await f.oauth.requireSession({
      headers: { cookie: siblingLogin.cookie },
    });
    await issue(f.bob.did, siblingLogin.actor, siblingSession, "sibling-owner");
    assert.equal(
      (await f.legacy.listAppPasswords(f.bob.did)).passwords[0].name,
      "sibling-owner",
    );
    assert.equal(
      (await f.legacy.listAppPasswords(f.alice.did)).passwords[0].name,
      "new-owner",
    );
  },
);

test(
  "a concurrent binding change waits outside the browser credential transaction and commits after it",
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t, { independent: true });
    await bindSiblingToSharedEmail(f, f.login.user.id);
    const ownership = createOperationOwnership({
      store: createOperationOwnershipStore(f.db),
    });
    f.accounts.serialized = (did, run, intent) =>
      ownership.accountStep(did, intent, run);
    const access = createAccountAccess(f.accounts.storage);
    let checkedResolve, releaseResolve;
    const checked = new Promise((resolve) => {
      checkedResolve = resolve;
    });
    const release = new Promise((resolve) => {
      releaseResolve = resolve;
    });
    let holderPid;
    const gatedAccess = {
      async requireBoundAccount(identity, did) {
        const account = await access.requireBoundAccount(identity, did);
        if (f.db.backend === "postgresql")
          holderPid = (
            await query(f.db, "SELECT pg_backend_pid() AS pid", [], "get")
          ).pid;
        checkedResolve();
        await release;
        return account;
      },
    };
    const actions = createConnectedAppsActions({
      db: f.db,
      accounts: f.accounts,
      accountAccess: gatedAccess,
      security: f.security,
      legacy: f.legacy,
      console: { needed() {} },
    });
    const session = await f.oauth.requireSession({
      headers: { cookie: f.login.cookie },
    });
    const res = {
      set() {},
      status() {
        return this;
      },
      type() {
        return this;
      },
      send() {},
    };
    const issuing = actions["app-password-create"]({
      req: { body: {} },
      res,
      account: f.alice,
      principal: f.actor,
      session,
      value: () => "during-change",
    });
    try {
      await waitForCredentialBarrier(
        checked,
        issuing,
        "issuance ownership check",
      );
    } catch (error) {
      releaseResolve();
      await Promise.allSettled([issuing]);
      throw error;
    }
    const otherStorage = createAccountStorage(
      f.secondDb,
      placementClaimVerifier(f.secondPlacement, f.secondOwnership),
    );
    const otherAccounts = {
      storage: otherStorage,
      get: (did) => otherStorage.getByDid(did),
    };
    const authority = createAccountAuthority({
      db: f.secondDb,
      accounts: otherAccounts,
    });
    let committed = false;
    const changing = authority
      .commitEmailChange({
        did: f.alice.did,
        email: "after-change@example.com",
        previousEmail: f.alice.email,
        recovery: false,
        verified: true,
      })
      .then(() => {
        committed = true;
      });
    // Attach rejection handlers before checking the contender so either writer
    // can be drained safely if the ordering assertion fails.
    const writers = Promise.allSettled([issuing, changing]);
    try {
      if (f.db.backend === "postgresql") {
        const deadline = Date.now() + 5_000;
        let contender;
        while (Date.now() < deadline) {
          contender = await query(
            f.db,
            "SELECT pid FROM pg_stat_activity WHERE application_name=? AND wait_event='advisory' AND ? = ANY(pg_blocking_pids(pid))",
            [f.contenderName, holderPid],
            "get",
          );
          if (contender) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(
          contender,
          "independent writer must wait on the issuance transaction",
        );
        assert.notEqual(contender.pid, holderPid);
      } else {
        // The single-node SQLite adapter queues the second operation on its own gate.
        await nextTurn();
        assert.equal(
          committed,
          false,
          "local writer waits for the issuance transaction",
        );
      }
    } finally {
      releaseResolve();
      await writers;
    }
    await issuing;
    await changing;
    assert.equal(
      (await f.accounts.get(f.alice.did)).email,
      "after-change@example.com",
    );
    assert.equal(
      (await f.legacy.listAppPasswords(f.alice.did)).passwords[0].name,
      "during-change",
    );
    assert.deepEqual(
      (await f.legacy.listAppPasswords(f.bob.did)).passwords,
      [],
    );
  },
);

test("shared-email password reset and login answer like an unknown email", async (t) => {
  const f = await fixture(t);
  const sibling = await bindSiblingToSharedEmail(f, f.login.user.id);
  const password = "a long shared-email password";
  await f.legacy.setPassword(f.alice.did, password);
  await f.legacy.setPassword(sibling.did, password);
  const resetChallenges = async () =>
    (await f.db.list("security:challenges")).filter(
      ({ value }) => value.purpose === "password-reset",
    ).length;
  const challengesBefore = await resetChallenges();

  for (const email of [f.alice.email, "unknown@example.com"])
    assert.deepEqual(await f.security.requestPasswordReset({ email }), {});
  assert.equal(await resetChallenges(), challengesBefore);

  for (const identifier of [f.alice.email, "unknown@example.com"])
    await assert.rejects(f.legacy.createSession({ identifier, password }), {
      status: 401,
      error: "AuthenticationRequired",
    });
  // Each shared DID remains reachable through its own identifier.
  for (const { did, handle } of [f.alice, sibling])
    assert.equal(
      (await f.legacy.createSession({ identifier: handle, password })).did,
      did,
    );
});

test("login validation requires repair for an email-matched account without a binding", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  await f.accounts.save({ ...f.alice, emailVerified: false });
  await f.oauth.sendSignInCode(f.alice.email);
  const response = await f.oauth.verifySignInCode({
    email: f.alice.email,
    otp: (await f.db.get("outbox", f.alice.email)).otp,
  });
  assert.equal(response.status, 200);
  const identity = response.principal;

  assert.deepEqual(await f.security.assertLoginEmail(identity), {
    kind: "account-requires-repair",
  });
  assert.equal(await f.accounts.storage.getVerifiedBinding(f.alice.did), null);
  assert.equal((await f.accounts.get(f.alice.did)).emailVerified, false);
  await f.accounts.save({
    ...(await f.accounts.get(f.alice.did)),
    status: "provisioning",
  });
  assert.deepEqual(await f.security.assertLoginEmail(identity), {
    kind: "unbound",
  });
  // A departed account is history: its verified owner signs in unbound to
  // return it through incoming migration. Settlement alone writes `departed`.
  const where = eq(f.db.tables.accounts.did, f.alice.did);
  const [stored] = await f.db.read("accounts", { where, limit: 1 });
  await f.db.update(
    "accounts",
    {
      status: "departed",
      data: JSON.stringify({ ...JSON.parse(stored.data), status: "departed" }),
    },
    where,
  );
  assert.deepEqual(await f.security.assertLoginEmail(identity), {
    kind: "unbound",
  });
  assert.equal(await f.accounts.storage.getVerifiedBinding(f.alice.did), null);
  assert.deepEqual(await f.accounts.storage.getEmailClaim(f.alice.email), {
    did: f.alice.did,
    purpose: "primary",
  });

  await createAccountAuthority({
    db: f.db,
    accounts: f.accounts,
  }).initializeClaims();
  assert.equal(await f.accounts.storage.getVerifiedBinding(f.alice.did), null);
});

test("login validation leaves a genuinely new verified email available for signup", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const email = "new@example.com";
  await f.oauth.sendSignInCode(email);
  const response = await f.oauth.verifySignInCode({
    email,
    otp: (await f.db.get("outbox", email)).otp,
  });
  assert.equal(response.status, 200);

  assert.deepEqual(await f.security.assertLoginEmail(response.principal), {
    kind: "unbound",
  });
  assert.deepEqual(await f.accounts.storage.listByEmail(email), []);
});

test("account authorization rechecks the persisted Better Auth verification state", async (t) => {
  const f = await fixture(t);
  await query(
    f.db,
    'UPDATE "user" SET "emailVerified"=? WHERE id=?',
    [f.db.backend === "sqlite" ? 0 : false, f.login.user.id],
    "run",
  );

  await assert.rejects(f.security.summary(f.actor), {
    error: "AccountMismatch",
  });
});

test("security challenges are hashed, scoped, account-bound, single-use and persistent", async (t) => {
  const f = await fixture(t);
  await f.security.requestEmailConfirmation(f.actor);
  const token = await f.token(f.alice.email);
  const [id, code] = token.split(".");
  const stored = await f.db.get("security:challenges", id);
  assert.ok(!JSON.stringify(stored).includes(code));
  assert.equal(stored.hash.length, 64);
  await assert.rejects(
    f.security.resetPassword({ token, password: "a valid long password" }),
    {
      error: "InvalidToken",
    },
  );
  await assert.rejects(
    f.security.confirmEmail(
      { did: f.bob.did, kind: "legacy" },
      { email: f.bob.email, token },
    ),
    { error: "InvalidToken" },
  );

  const sharedUserId = f.login.user.id;
  // Keep the other principal valid so the proof's DID is the only mismatch.
  const sibling = await bindSiblingToSharedEmail(f, sharedUserId);
  assert.deepEqual(await f.accounts.storage.getVerifiedBinding(sibling.did), {
    did: sibling.did,
    userId: sharedUserId,
    email: f.alice.email,
  });
  await assert.rejects(
    f.security.confirmEmail(
      { ...f.actor, did: sibling.did },
      { email: f.alice.email, token },
    ),
    { error: "InvalidToken" },
  );

  await f.reopen();
  assert.deepEqual(
    await f.security.confirmEmail(f.actor, { email: f.alice.email, token }),
    {},
  );
  await assert.rejects(
    f.security.confirmEmail(f.actor, { email: f.alice.email, token }),
    {
      error: "InvalidToken",
    },
  );
});

test("expiry, five guesses, aggregate attempts and resend invalidation are enforced", async (t) => {
  const f = await fixture(t);
  await f.security.requestEmailConfirmation(f.actor);
  const first = await f.token(f.alice.email);
  const [id] = first.split(".");
  await f.db.set("security:challenges", id, {
    ...(await f.db.get("security:challenges", id)),
    expiresAt: Date.now() - 1,
  });
  await assert.rejects(
    f.security.confirmEmail(f.actor, { email: f.alice.email, token: first }),
    {
      error: "ExpiredToken",
    },
  );
  await f.security.requestEmailConfirmation(f.actor);
  const second = await f.token(f.alice.email);
  const [secondId, code] = second.split(".");
  for (let i = 0; i < 5; i++)
    await assert.rejects(
      f.security.confirmEmail(f.actor, {
        email: f.alice.email,
        token: `${secondId}.${code === "00000000" ? "11111111" : "00000000"}`,
      }),
      { error: "InvalidToken" },
    );
  await assert.rejects(
    f.security.confirmEmail(f.actor, { email: f.alice.email, token: second }),
    {
      error: "InvalidToken",
    },
  );
  await f.security.requestEmailConfirmation(f.actor);
  const third = await f.token(f.alice.email);
  await f.security.requestEmailConfirmation(f.actor);
  await assert.rejects(
    f.security.confirmEmail(f.actor, { email: f.alice.email, token: third }),
    {
      error: "InvalidToken",
    },
  );
  await f.security.requestEmailConfirmation(f.actor);
  await assert.rejects(
    async () => await f.security.requestEmailConfirmation(f.actor),
    {
      error: "RateLimitExceeded",
    },
  );
});

test("failed guesses across replacement tokens share an hourly lockout", async (t) => {
  const f = await fixture(t);
  for (let generation = 0; generation < 3; generation++) {
    await f.security.requestEmailConfirmation(f.actor);
    const [id, code] = (await f.token(f.alice.email)).split(".");
    const wrong = `${id}.${code === "00000000" ? "11111111" : "00000000"}`;
    for (let attempt = 0; attempt < 5; attempt++)
      await assert.rejects(
        f.security.confirmEmail(f.actor, {
          email: f.alice.email,
          token: wrong,
        }),
        { error: "InvalidToken" },
      );
  }
  await f.security.requestEmailConfirmation(f.actor);
  await assert.rejects(
    f.security.confirmEmail(f.actor, {
      email: f.alice.email,
      token: await f.token(f.alice.email),
    }),
    { error: "RateLimitExceeded" },
  );
});

test("abandoned email reservations expire and password reset invalidates outstanding email proof", async (t) => {
  const f = await fixture(t);
  await f.security.requestEmailUpdate(f.actor);
  await f.security.updateEmail(f.actor, {
    email: "pending@example.com",
    token: await f.token(f.alice.email),
  });
  await assert.rejects(
    async () =>
      await f.security.assertEmailAvailable("pending@example.com", f.bob.did),
    {
      error: "EmailNotAvailable",
    },
  );
  await f.db.set("security:pending-email", f.alice.did, {
    ...(await f.db.get("security:pending-email", f.alice.did)),
    expiresAt: Date.now() - 1,
  });
  assert.equal(
    await f.security.assertEmailAvailable("pending@example.com", f.bob.did),
    "pending@example.com",
  );
  await f.security.requestEmailUpdate(f.actor);
  await f.security.updateEmail(f.actor, {
    email: "another@example.com",
    token: await f.token(f.alice.email),
  });
  const newEmailToken = await f.token("another@example.com");
  await f.security.requestPasswordReset({ email: f.alice.email });
  await f.security.resetPassword({
    token: await f.token(f.alice.email),
    password: "password reset cancels email change",
  });
  await assert.rejects(
    f.security.confirmEmail(
      { did: f.alice.did, kind: "legacy" },
      { email: "another@example.com", token: newEmailToken },
    ),
  );
  assert.equal((await f.accounts.get(f.alice.did)).email, f.alice.email);
});

test("email update requires both proofs, rebinds identity, and revokes DID credentials", async (t) => {
  const f = await fixture(t);
  const bob = await f.signIn(f.bob.email);
  await f.legacy.setPassword(f.alice.did, "a long existing password");
  await f.legacy.createAppPassword(f.alice.did, { name: "prior application" });
  const legacySession = await f.legacy.createSession({
    identifier: f.alice.email,
    password: "a long existing password",
  });
  await createApprovedOAuthToken(
    f.oauth.stores,
    "alice-previous-token",
    { did: f.alice.did },
    "alice-previous-refresh",
  );
  await f.oauth.stores.rotateToken(
    "alice-previous-token",
    "alice-token",
    "alice-refresh",
    {},
  );
  await f.db.set("oauth:tokens", "bob-token", { data: { did: f.bob.did } });
  await f.db.set("oauth:device-accounts", `device/${f.alice.did}`, {
    did: f.alice.did,
  });
  await f.db.set("oauth:requests", "pending-request", { did: f.alice.did });
  assert.deepEqual(await f.security.requestEmailUpdate(f.actor), {
    tokenRequired: true,
  });
  const oldToken = await f.token(f.alice.email);
  await assert.rejects(
    async () =>
      await f.security.updateEmail(f.actor, { email: "new@example.com" }),
    {
      error: "TokenRequired",
    },
  );
  await f.security.updateEmail(f.actor, {
    email: "new@example.com",
    token: oldToken,
  });
  assert.equal((await f.accounts.get(f.alice.did)).email, f.alice.email);
  assert.equal(
    (await f.security.summary(f.actor)).pendingEmail,
    "new@example.com",
  );
  const newToken = await f.token("new@example.com");
  await f.oauth.sendSignInCode(f.alice.email);
  const oldOtp = (await f.db.get("outbox", f.alice.email)).otp;
  await f.security.confirmEmail(f.actor, {
    email: "new@example.com",
    token: newToken,
  });
  assert.equal((await f.accounts.get(f.alice.did)).email, "new@example.com");
  const previousUser = await query(
    f.db,
    'SELECT * FROM "user" WHERE id=?',
    [f.login.user.id],
    "get",
  );
  assert.equal(previousUser.email, f.alice.email);
  assert.equal(
    previousUser.emailVerified,
    f.db.backend === "sqlite" ? 1 : true,
  );
  const newBinding = await f.accounts.storage.getVerifiedBinding(f.alice.did);
  assert.notEqual(newBinding.userId, f.login.user.id);
  const user = await query(
    f.db,
    'SELECT * FROM "user" WHERE id=?',
    [newBinding.userId],
    "get",
  );
  assert.equal(user.email, "new@example.com");
  assert.equal(user.emailVerified, f.db.backend === "sqlite" ? 1 : true);
  assert.equal(
    (await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }))
      .sessionId,
    f.actor.sessionId,
  );
  assert.ok(await f.oauth.requireSession({ headers: { cookie: bob.cookie } }));
  assert.equal(await f.db.get("oauth:tokens", "alice-token"), null);
  assert.equal(
    await f.db.get("oauth:token-successors", "alice-previous-token"),
    null,
  );
  assert.ok(await f.db.get("oauth:tokens", "bob-token"));
  assert.equal(await f.db.get("oauth:requests", "pending-request"), null);
  assert.deepEqual(
    (await f.legacy.listAppPasswords(f.alice.did)).passwords,
    [],
  );
  await assert.rejects(f.legacy.refreshSession(legacySession.refreshJwt));
  const oldSignIn = await f.oauth.verifySignInCode({
    email: f.alice.email,
    otp: oldOtp,
  });
  assert.equal(oldSignIn.status, 400);
  const newSignIn = await f.signIn("new@example.com");
  assert.equal(newSignIn.user.id, newBinding.userId);
});

test("verified email change preserves shared-user browser sessions and cleans only the selected DID provider state", async (t) => {
  const f = await fixture(t);
  const sharedUserId = f.login.user.id;
  const secondLogin = await f.signIn(f.alice.email);
  assert.equal(secondLogin.user.id, sharedUserId);
  const sibling = await bindSiblingToSharedEmail(f, sharedUserId);

  await createApprovedOAuthToken(
    f.oauth.stores,
    "alice-previous-token",
    { did: f.alice.did },
    "alice-previous-refresh",
  );
  await f.oauth.stores.rotateToken(
    "alice-previous-token",
    "alice-token",
    "alice-refresh",
    {},
  );
  await f.db.set("oauth:tokens", "sibling-token", {
    data: { did: sibling.did },
  });
  await f.db.set("oauth:device-accounts", "device/alice", {
    did: f.alice.did,
  });
  await f.db.set("oauth:device-accounts", "device/sibling", {
    did: sibling.did,
  });
  await f.db.set("oauth:requests", "alice-request", { did: f.alice.did });
  await f.db.set("oauth:requests", "sibling-request", { did: sibling.did });
  await f.db.set("oauth:grants", f.alice.did, { did: f.alice.did });
  await f.db.set("oauth:grants", sibling.did, { did: sibling.did });
  await f.db.set("auth-flows", "alice-flow", {
    authDid: f.alice.did,
    authEmail: f.alice.email,
  });
  await f.db.set("auth-flows", "sibling-flow", {
    authDid: sibling.did,
    authEmail: f.alice.email,
  });

  await f.security.requestEmailUpdate(f.actor);
  await f.security.updateEmail(f.actor, {
    email: "new@example.com",
    token: await f.token(f.alice.email),
  });
  await f.security.confirmEmail(f.actor, {
    email: "new@example.com",
    token: await f.token("new@example.com"),
  });

  assert.equal((await f.accounts.get(f.alice.did)).email, "new@example.com");
  assert.equal((await f.accounts.get(sibling.did)).email, f.alice.email);
  assert.equal(
    (await f.accounts.storage.getVerifiedBinding(sibling.did)).userId,
    sharedUserId,
  );
  assert.notEqual(
    (await f.accounts.storage.getVerifiedBinding(f.alice.did)).userId,
    sharedUserId,
  );
  const oldSession = await f.oauth.requireSession({
    headers: { cookie: f.login.cookie },
  });
  const secondOldSession = await f.oauth.requireSession({
    headers: { cookie: secondLogin.cookie },
  });
  assert.ok(oldSession, "the first old-user browser cookie remains valid");
  assert.ok(
    secondOldSession,
    "the second old-user browser cookie remains valid",
  );
  assert.equal(oldSession.sessionId, f.actor.sessionId);
  assert.equal(secondOldSession.sessionId, secondLogin.actor.sessionId);
  assert.equal(oldSession.userId, sharedUserId);
  assert.equal(secondOldSession.userId, sharedUserId);
  assert.equal(
    (
      await query(
        f.db,
        'SELECT count(*) AS n FROM session WHERE "userId"=?',
        [sharedUserId],
        "get",
      )
    ).n,
    2,
  );
  const oldIdentityResolution = await f.security.assertLoginEmail(oldSession);
  assert.equal(oldIdentityResolution.kind, "single");
  assert.equal(oldIdentityResolution.account.did, sibling.did);
  const access = createAccountAccess(f.accounts.storage);
  assert.equal(
    (await access.requireBoundAccount(oldSession, sibling.did)).did,
    sibling.did,
  );
  await assert.rejects(access.requireBoundAccount(oldSession, f.alice.did), {
    code: "AccountMismatch",
  });

  assert.equal(await f.db.get("oauth:tokens", "alice-token"), null);
  assert.equal(
    await f.db.get("oauth:token-successors", "alice-previous-token"),
    null,
  );
  assert.equal(await f.db.get("oauth:device-accounts", "device/alice"), null);
  assert.equal(await f.db.get("oauth:requests", "alice-request"), null);
  assert.equal(await f.db.get("oauth:grants", f.alice.did), null);
  assert.equal(await f.db.get("auth-flows", "alice-flow"), null);
  assert.deepEqual(await f.db.get("oauth:tokens", "sibling-token"), {
    data: { did: sibling.did },
  });
  assert.deepEqual(await f.db.get("oauth:device-accounts", "device/sibling"), {
    did: sibling.did,
  });
  assert.deepEqual(await f.db.get("oauth:requests", "sibling-request"), {
    did: sibling.did,
  });
  assert.deepEqual(await f.db.get("oauth:grants", sibling.did), {
    did: sibling.did,
  });
  assert.deepEqual(await f.db.get("auth-flows", "sibling-flow"), {
    authDid: sibling.did,
    authEmail: f.alice.email,
  });
});

test("ordinary email change rejects another DID's normalized primary email and keeps proof reusable for an unused address", async (t) => {
  const f = await fixture(t);
  const destination = await f.signIn(f.bob.email);
  const sibling = {
    ...f.alice,
    did: "did:plc:cccccccccccccccccccccccc",
    handle: "shared-sibling.entryway.atmosbox.test",
  };
  await f.insertPlaced(sibling);
  await f.accounts.storage.bindVerifiedIdentity({
    did: sibling.did,
    email: sibling.email,
    userId: f.login.user.id,
  });

  await f.security.requestEmailUpdate(f.actor);
  const currentEmailToken = await f.token(f.alice.email);
  await assert.rejects(
    f.security.updateEmail(f.actor, {
      email: " ALICE@EXAMPLE.COM ",
      token: currentEmailToken,
    }),
    { error: "InvalidEmail" },
  );
  const destinationMailBefore = await f.db.get("outbox", f.bob.email);
  await assert.rejects(
    f.security.updateEmail(f.actor, {
      email: " BOB@EXAMPLE.COM ",
      token: currentEmailToken,
    }),
    { error: "EmailNotAvailable" },
  );

  assert.deepEqual(
    await f.db.get("outbox", f.bob.email),
    destinationMailBefore,
  );
  assert.equal(await f.db.get("security:pending-email", f.alice.did), null);
  assert.equal(
    (await f.db.get("security:challenges", currentEmailToken.split(".")[0]))
      .consumedAt,
    undefined,
  );
  assert.equal(
    (await f.db.list("security:challenges")).some(
      ({ value }) =>
        value.email === f.bob.email && value.purpose === "email-new",
    ),
    false,
  );

  await f.security.updateEmail(f.actor, {
    email: "unused@example.com",
    token: currentEmailToken,
  });
  await f.security.confirmEmail(f.actor, {
    email: "unused@example.com",
    token: await f.token("unused@example.com"),
  });

  assert.equal((await f.accounts.get(f.alice.did)).email, "unused@example.com");
  assert.equal((await f.accounts.get(sibling.did)).email, f.alice.email);
  assert.equal(
    (await f.accounts.storage.getVerifiedBinding(sibling.did)).userId,
    f.login.user.id,
  );
  assert.equal(
    (await f.accounts.storage.getVerifiedBinding(f.bob.did)).userId,
    destination.user.id,
  );
  assert.deepEqual(await f.accounts.storage.listEmailClaims(f.alice.email), [
    { did: sibling.did, purpose: "primary" },
  ]);
  assert.deepEqual(await f.accounts.storage.listEmailClaims(f.bob.email), [
    { did: f.bob.did, purpose: "primary" },
  ]);
});

test("ordinary email change rejects another DID's primary even when a migration reservation has the same owner", async (t) => {
  const f = await fixture(t);
  const destination = await f.signIn(f.bob.email);
  const reservation = {
    workflowId: "email-change-shared-destination",
    did: "did:plc:cccccccccccccccccccccccc",
    handle: "migration.entryway.atmosbox.test",
    userId: destination.user.id,
    sessionId: destination.actor.sessionId,
    targetPdsId: "pds1",
    targetPdsUrl: f.hosts[0].url,
  };
  await f.accounts.reserveExternalMigration(reservation);
  const aliceBefore = await f.accounts.get(f.alice.did);
  const bobBefore = await f.accounts.get(f.bob.did);
  const bobBindingBefore = await f.accounts.storage.getVerifiedBinding(
    f.bob.did,
  );
  const destinationMailBefore = await f.db.get("outbox", f.bob.email);
  await assert.rejects(
    f.accounts.storage.saveAccount(
      { ...aliceBefore, email: f.bob.email },
      f.login.user.id,
      { allowSameOwnerActiveMigrationReservation: true },
    ),
    { code: "EmailNotAvailable" },
  );
  assert.deepEqual(await f.accounts.get(f.alice.did), aliceBefore);

  await f.security.requestEmailUpdate(f.actor);
  await assert.rejects(
    f.security.updateEmail(f.actor, {
      email: " BOB@EXAMPLE.COM ",
      token: await f.token(f.alice.email),
    }),
    { error: "EmailNotAvailable" },
  );

  assert.deepEqual(await f.accounts.get(f.alice.did), aliceBefore);
  assert.deepEqual(await f.accounts.get(f.bob.did), bobBefore);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(f.bob.did),
    bobBindingBefore,
  );
  assert.equal((await f.security.summary(f.actor)).pendingEmail, null);
  assert.deepEqual(
    await f.db.get("outbox", f.bob.email),
    destinationMailBefore,
  );
  assert.equal(
    (await f.db.list("security:challenges")).some(
      ({ value }) =>
        value.email === f.bob.email && value.purpose === "email-new",
    ),
    false,
  );
  assert.deepEqual(
    await f.accounts.storage.getExternalReservationByEmail(f.bob.email),
    { did: reservation.did, userId: destination.user.id },
  );
});

test("verified email change rejects mixed or stale migration reservation owners", async (t) => {
  for (const scenario of ["mixed-owners", "stale-owner"]) {
    await t.test(scenario, async (t) => {
      const f = await fixture(t);
      const migrationEmail = "email-change-migration@example.com";
      const destination = await f.signIn(migrationEmail);
      const reservations = [
        {
          workflowId: `email-change-${scenario}-one`,
          did: "did:plc:cccccccccccccccccccccccc",
          handle: "migration-one.entryway.atmosbox.test",
        },
        {
          workflowId: `email-change-${scenario}-two`,
          did: "did:plc:dddddddddddddddddddddddd",
          handle: "migration-two.entryway.atmosbox.test",
        },
      ];
      for (const reservation of reservations)
        await f.accounts.reserveExternalMigration({
          ...reservation,
          userId: destination.user.id,
          sessionId: destination.actor.sessionId,
          targetPdsId: "pds1",
          targetPdsUrl: f.hosts[0].url,
        });

      if (scenario === "mixed-owners")
        await query(
          f.db,
          "UPDATE migration_reservations SET user_id=? WHERE workflow_id=?",
          [f.login.user.id, reservations[1].workflowId],
          "run",
        );
      else
        await query(
          f.db,
          'UPDATE "user" SET email=? WHERE id=?',
          ["moved@example.test", destination.user.id],
          "run",
        );

      await f.security.requestEmailUpdate(f.actor);
      await assert.rejects(
        f.security.updateEmail(f.actor, {
          email: migrationEmail,
          token: await f.token(f.alice.email),
        }),
        { error: "EmailNotAvailable" },
      );
      assert.equal((await f.security.summary(f.actor)).pendingEmail, null);
    });
  }
});

test("admin email repair rejects another DID's normalized primary without changing either account", async (t) => {
  const f = await fixture(t);
  const destination = await f.signIn(f.bob.email);
  const aliceBefore = await f.accounts.get(f.alice.did);
  const aliceBindingBefore = await f.accounts.storage.getVerifiedBinding(
    f.alice.did,
  );
  const bobBefore = await f.accounts.get(f.bob.did);
  const bobBindingBefore = await f.accounts.storage.getVerifiedBinding(
    f.bob.did,
  );
  const destinationMailBefore = await f.db.get("outbox", f.bob.email);

  await assert.rejects(
    f.security.adminUpdateEmail(
      { kind: "admin", admin: SHARED_PASSWORD_ACTOR },
      { did: f.alice.did, email: " BOB@EXAMPLE.COM " },
    ),
    { error: "EmailNotAvailable" },
  );

  assert.deepEqual(await f.accounts.get(f.alice.did), aliceBefore);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(f.alice.did),
    aliceBindingBefore,
  );
  assert.deepEqual(await f.accounts.get(f.bob.did), bobBefore);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(f.bob.did),
    bobBindingBefore,
  );
  assert.deepEqual(
    await f.db.get("outbox", f.bob.email),
    destinationMailBefore,
  );
  assert.ok(
    await f.oauth.requireSession({ headers: { cookie: destination.cookie } }),
  );
  await assert.rejects(
    f.security.adminUpdateEmail(f.actor, {
      did: f.alice.did,
      email: "safe@example.com",
    }),
    { error: "Forbidden" },
  );
});

const administrator = "did:plc:administratoraaaaaaaaaaa";
const auditOf = async (f) =>
  (await f.db.list("security:events")).map(({ value }) => value);

test("an administrator's email change records who made it, and a refused one records nothing", async (t) => {
  const f = await fixture(t);
  const actor = { kind: "admin", admin: fleetAdmin(administrator) };
  await assert.rejects(
    f.security.adminUpdateEmail(actor, {
      did: f.alice.did,
      email: f.bob.email,
    }),
    { error: "EmailNotAvailable" },
  );
  assert.deepEqual(await auditOf(f), []);

  await f.security.adminUpdateEmail(actor, {
    did: f.alice.did,
    email: "operator-set@example.com",
  });
  const [{ at, ...event }, ...rest] = await auditOf(f);
  assert.deepEqual(rest, []);
  assert.ok(at instanceof Date);
  assert.deepEqual(event, {
    type: "admin-email-change",
    did: f.alice.did,
    actorDid: administrator,
    actorRole: "fleet-admin",
    previousEmail: f.alice.email,
    email: "operator-set@example.com",
  });
});

test("an administrator's password change records who made it and nothing of the password", async (t) => {
  const f = await fixture(t);
  const password = "a password set by an operator";
  const input = { did: f.alice.did, password };
  // An administrator who is not named cannot act.
  await assert.rejects(
    f.security.adminUpdatePassword({ kind: "admin" }, input),
    { status: 403, error: "Forbidden" },
  );
  assert.equal(await f.legacy.hasPassword(f.alice.did), false);
  assert.deepEqual(await auditOf(f), []);

  await f.security.adminUpdatePassword(
    { kind: "admin", admin: fleetAdmin(administrator) },
    input,
  );
  assert.equal(await f.legacy.verifyPassword(f.alice.did, password), true);
  const [{ at, ...event }, ...rest] = await auditOf(f);
  assert.deepEqual(rest, []);
  assert.ok(at instanceof Date);
  // Exact: a password or a hash would be one more field.
  assert.deepEqual(event, {
    type: "admin-password-set",
    did: f.alice.did,
    actorDid: administrator,
    actorRole: "fleet-admin",
  });
});

test("a host-scoped caller without its check makes no change to an account", async (t) => {
  const f = await fixture(t);
  const { did } = f.alice;
  const before = await f.accounts.get(did);
  for (const [name, input] of [
    ["adminUpdateEmail", { email: "operator-set@example.com" }],
    ["adminUpdatePassword", { password: "a password set by an operator" }],
    ["adminSetStatus", { status: "deactivated" }],
    ["adminRevokeSessions", {}],
    ["adminDeleteAccount", {}],
  ])
    for (const caller of [
      { admin: fleetAdmin(administrator), hostScoped: true },
      { admin: { did: administrator, role: "pds-operator" } },
      {
        admin: fleetAdmin(administrator),
        currentHostIds: async () => [f.alice.pdsId],
      },
    ])
      await assert.rejects(
        f.security[name]({ kind: "admin", did, ...caller }, { did, ...input }),
        { status: 403, error: "Forbidden" },
        name,
      );
  assert.deepEqual(await f.accounts.get(did), before);
  assert.equal(await f.legacy.hasPassword(did), false);
  assert.deepEqual(await auditOf(f), []);
});

test("ending an account's sessions keeps its passwords, and does nothing without its record", async (t) => {
  const f = await fixture(t);
  const { did } = f.alice;
  const main = "a main password that stays";
  await f.legacy.setPassword(did, main);
  const app = await f.legacy.createAppPassword(did, { name: "an app" });
  const { stores } = f.oauth;
  await createApprovedOAuthToken(stores, "token", { did }, "refresh");
  await stores.upsertDeviceAccount("device", did);
  await f.db.set("oauth:grants", did, { did });
  const signIn = (password) =>
    f.legacy.createSession({ identifier: did, password });
  const { accessJwt } = await signIn(main);
  const alive = async () => ({
    token: Boolean(await stores.readToken("token")),
    grant: Boolean(await f.db.get("oauth:grants", did)),
    devices: (await f.db.deviceAccountMemberships.findKeys({ did })).length,
    password: await f.legacy.verifyAccess(accessJwt).then(
      () => true,
      () => false,
    ),
    browser: Boolean(
      await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }),
    ),
  });
  const everything = {
    token: true,
    grant: true,
    devices: 1,
    password: true,
    browser: true,
  };
  assert.deepEqual(await alive(), everything);

  const actor = { kind: "admin", admin: fleetAdmin(administrator) };
  await assert.rejects(f.security.adminRevokeSessions(f.actor, { did }), {
    status: 403,
    error: "Forbidden",
  });
  const { set } = f.db;
  f.db.set = (namespace, key, value) => {
    if (value?.type === "admin-sessions-revoked")
      throw new Error("the record could not be stored");
    return set.call(f.db, namespace, key, value);
  };
  try {
    await assert.rejects(f.security.adminRevokeSessions(actor, { did }), {
      message: "the record could not be stored",
    });
  } finally {
    f.db.set = set;
  }
  assert.deepEqual(await alive(), everything);
  assert.deepEqual(await auditOf(f), []);

  assert.deepEqual(await f.security.adminRevokeSessions(actor, { did }), {});
  assert.deepEqual(await alive(), {
    token: false,
    grant: false,
    devices: 0,
    password: false,
    browser: false,
  });
  assert.ok(await signIn(main));
  assert.ok(await signIn(app.password));
  assert.deepEqual(
    (await auditOf(f)).map(({ at: _at, ...event }) => event),
    [
      {
        type: "admin-sessions-revoked",
        did,
        actorDid: administrator,
        actorRole: "fleet-admin",
      },
    ],
  );
});

test("external reserved owner can renew verified sign-in while another user remains blocked", async (t) => {
  const f = await fixture(t);
  const email = "external@example.com";
  const owner = await f.signIn(email);
  const did = "did:plc:cccccccccccccccccccccccc";
  await f.accounts.reserveExternalMigration({
    workflowId: "external-sign-in",
    did,
    handle: "external.entryway.atmosbox.test",
    userId: owner.user.id,
    sessionId: owner.actor.sessionId,
    targetPdsId: "pds1",
    targetPdsUrl: f.hosts[0].url,
  });
  assert.deepEqual(
    await f.accounts.storage.getExternalReservationByEmail(email),
    {
      did,
      userId: owner.user.id,
    },
  );
  await f.security.requestEmailUpdate(f.actor);
  await f.security.updateEmail(f.actor, {
    email,
    token: await f.token(f.alice.email),
  });
  assert.equal((await f.security.summary(f.actor)).pendingEmail, email);
  assert.equal((await f.signIn(email)).user.id, owner.user.id);
  await assert.rejects(
    async () =>
      await f.security.assertLoginEmail({
        email,
        userId: f.login.user.id,
        emailVerified: true,
      }),
    {
      error: "EmailReserved",
    },
  );
});

test("backup enrollment rejects another account's primary email before sending mail", async (t) => {
  const f = await fixture(t);

  await assert.rejects(
    f.security.requestBackupEmail(f.actor, { email: f.bob.email }),
    { error: "EmailNotAvailable" },
  );
  assert.equal(await f.db.get("outbox", f.bob.email), null);
  assert.deepEqual((await f.security.summary(f.actor)).backupEmails, []);
  assert.deepEqual(await f.accounts.storage.getEmailClaim(f.bob.email), {
    did: f.bob.did,
    purpose: "primary",
  });
});

test("backup confirmation rechecks an address claimed as primary after the request", async (t) => {
  const f = await fixture(t);
  const email = "claimed-after-request@example.com";
  await f.security.requestBackupEmail(f.actor, { email });
  const owner = {
    ...f.bob,
    did: "did:plc:cccccccccccccccccccccccc",
    email,
    handle: "claimed.entryway.atmosbox.test",
  };
  await f.insertPlaced(owner);

  await assert.rejects(
    f.security.confirmBackupEmail(f.actor, {
      email,
      token: await f.token(email),
    }),
    { error: "EmailNotAvailable" },
  );
  assert.deepEqual(await f.accounts.storage.getEmailClaim(email), {
    did: owner.did,
    purpose: "primary",
  });
  assert.deepEqual((await f.security.summary(f.actor)).backupEmails, []);
});

test("backup enrollment requires recent real authentication and reserves the address against new identity signup", async (t) => {
  const f = await fixture(t);
  const stale = { ...f.actor, authenticatedAt: new Date(Date.now() - 601_000) };
  assert.equal((await f.security.summary(stale)).email, f.alice.email);
  for (const actor of [
    stale,
    { did: f.alice.did, kind: "oauth", authenticatedAt: new Date() },
    { ...f.actor, userId: "attacker" },
  ])
    await assert.rejects(
      async () =>
        await f.security.requestBackupEmail(actor, {
          email: "backup@example.com",
        }),
    );
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });
  assert.equal(
    (await f.security.summary(f.actor)).backupEmails[0].verified,
    true,
  );
  await assert.rejects(
    async () =>
      await f.security.assertEmailAvailable("backup@example.com", f.bob.did),
    {
      error: "EmailNotAvailable",
    },
  );
  await assert.rejects(f.signIn("backup@example.com"), {
    error: "EmailReserved",
  });
  await f.security.removeBackupEmail(f.actor, { email: "backup@example.com" });
  assert.deepEqual((await f.security.summary(f.actor)).backupEmails, []);
});

test("browser recovery selectors mask unknown and ineligible emails without proof or mail", async (t) => {
  const f = await fixture(t);
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });

  const eligible = await f.security.requestRecoveryForBrowser({
    email: "backup@example.com",
  });
  const unknown = await f.security.requestRecoveryForBrowser({
    email: "missing-recovery@example.com",
  });
  const ineligible = await f.security.requestRecoveryForBrowser({
    email: f.bob.email,
  });
  const selectors = [
    eligible.challengeId,
    unknown.challengeId,
    ineligible.challengeId,
  ];
  for (const selector of selectors)
    assert.match(selector, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(new Set(selectors).size, selectors.length);

  assert.deepEqual(
    await f.security.requestRecovery({ email: "missing-recovery@example.com" }),
    {},
  );
  assert.deepEqual(
    await f.security.requestRecovery({ email: f.bob.email }),
    {},
  );
  const eligibleChallenge = await f.db.get(
    "security:challenges",
    eligible.challengeId,
  );
  assert.equal(eligibleChallenge.did, f.alice.did);
  assert.equal(eligibleChallenge.email, "backup@example.com");
  assert.equal(eligibleChallenge.purpose, "recovery-backup");
  for (const selector of [unknown.challengeId, ineligible.challengeId])
    assert.equal(await f.db.get("security:challenges", selector), null);
  assert.equal(
    (await f.db.list("security:challenges")).filter(
      ({ value }) =>
        value.purpose === "recovery-backup" &&
        ["missing-recovery@example.com", f.bob.email].includes(value.email),
    ).length,
    0,
  );
  assert.equal(await f.db.get("outbox", "missing-recovery@example.com"), null);
  assert.equal(await f.db.get("outbox", f.bob.email), null);
});

test("backup recovery verifies replacement email, retains DID and removes compromised credentials", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, "old compromised password");
  await f.legacy.createAppPassword(f.alice.did, { name: "old app credential" });
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });
  assert.deepEqual(
    await f.security.requestRecovery({ email: "missing@example.com" }),
    {},
  );
  assert.equal(await f.db.get("outbox", "missing@example.com"), null);
  await f.security.requestRecovery({ email: "backup@example.com" });
  const backupToken = await f.token("backup@example.com");
  const occupiedMailBefore = await f.db.get("outbox", f.bob.email);
  await assert.rejects(
    f.security.completeRecovery({
      token: backupToken,
      newEmail: " BOB@EXAMPLE.COM ",
    }),
    { error: "EmailNotAvailable" },
  );
  assert.deepEqual(await f.db.get("outbox", f.bob.email), occupiedMailBefore);
  assert.equal(await f.db.get("security:pending-email", f.alice.did), null);
  assert.equal(
    (await f.db.get("security:challenges", backupToken.split(".")[0]))
      .consumedAt,
    undefined,
  );
  assert.equal(
    (await f.db.list("security:challenges")).some(
      ({ value }) =>
        value.email === f.bob.email && value.purpose === "recovery-new-email",
    ),
    false,
  );
  await f.security.completeRecovery({
    token: backupToken,
    newEmail: "recovered@example.com",
  });
  assert.equal((await f.accounts.get(f.alice.did)).email, f.alice.email);
  const finalToken = await f.token("recovered@example.com");
  const results = await Promise.allSettled([
    f.security.completeRecoveryEmail({ token: finalToken }),
    f.security.completeRecoveryEmail({ token: finalToken }),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(
    (await f.accounts.get(f.alice.did)).email,
    "recovered@example.com",
  );
  assert.equal(await f.legacy.hasPassword(f.alice.did), false);
  assert.deepEqual(
    (await f.legacy.listAppPasswords(f.alice.did)).passwords,
    [],
  );
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }),
    null,
  );
  // The owner's recovery is not an administrator's change.
  const [{ at, ...event }, ...rest] = await auditOf(f);
  assert.deepEqual(rest, []);
  assert.ok(at instanceof Date);
  assert.deepEqual(event, {
    type: "recovery",
    did: f.alice.did,
    previousEmail: f.alice.email,
    email: "recovered@example.com",
  });
  const login = await f.signIn("recovered@example.com");
  assert.notEqual(login.user.id, f.login.user.id);
  assert.equal(
    (await f.accounts.storage.getVerifiedBinding(f.alice.did)).userId,
    login.user.id,
  );
});

test("removing a backup invalidates recovery already advanced to replacement-email proof", async (t) => {
  const f = await fixture(t);
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });
  await f.security.requestRecovery({ email: "backup@example.com" });
  await f.security.completeRecovery({
    token: await f.token("backup@example.com"),
    newEmail: "recovered@example.com",
  });
  const token = await f.token("recovered@example.com");
  await f.security.removeBackupEmail(f.actor, { email: "backup@example.com" });
  await assert.rejects(f.security.completeRecoveryEmail({ token }), {
    error: "InvalidToken",
  });
  assert.equal((await f.accounts.get(f.alice.did)).email, f.alice.email);
});

async function backedUp(t) {
  const f = await fixture(t);
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });
  return f;
}

test("a takedown between asking for recovery and completing it refuses both recovery steps", async (t) => {
  const f = await backedUp(t);
  await f.security.requestRecovery({ email: "backup@example.com" });
  const backupToken = await f.token("backup@example.com");
  await f.accounts.storage.setTakedown(f.alice.did, "case-1", false);
  await assert.rejects(
    f.security.completeRecovery({
      token: backupToken,
      newEmail: "recovered@example.com",
    }),
    { error: "InvalidToken" },
  );
  assert.equal(await f.db.get("security:pending-email", f.alice.did), null);

  // The same holds for a proof already advanced to the replacement email.
  await f.accounts.storage.setTakedown(f.alice.did, null, false);
  await f.security.requestRecovery({ email: "backup@example.com" });
  await f.security.completeRecovery({
    token: await f.token("backup@example.com"),
    newEmail: "recovered@example.com",
  });
  const finalToken = await f.token("recovered@example.com");
  await f.accounts.storage.setTakedown(f.alice.did, "case-1", false);
  await assert.rejects(
    f.security.completeRecoveryEmail({ token: finalToken }),
    {
      error: "InvalidToken",
    },
  );
  assert.equal((await f.accounts.get(f.alice.did)).email, f.alice.email);
});

test("a takedown that lands while a recovery proof is issued sends no proof, and a password reset still sends one", async (t) => {
  const f = await backedUp(t);
  const get = f.accounts.get.bind(f.accounts);
  let reads = 0;
  f.accounts.get = async (id) => {
    const row = await get(id);
    // The first read is the caller's; the takedown lands before issue() re-reads.
    if (++reads === 1)
      await f.accounts.storage.setTakedown(f.alice.did, "case-1", false);
    return row;
  };
  const mailBefore = await f.db.get("outbox", "backup@example.com");
  assert.deepEqual(
    await f.security.requestRecovery({ email: "backup@example.com" }),
    {},
  );
  f.accounts.get = get;
  assert.deepEqual(await f.db.get("outbox", "backup@example.com"), mailBefore);
  assert.equal(
    (await f.db.list("security:challenges")).filter(
      ({ value }) => value.purpose === "recovery-backup",
    ).length,
    0,
  );
  await f.security.requestPasswordReset({ email: f.alice.email });
  assert.ok(await f.token(f.alice.email));
});

test("password reset works for passwordless accounts and revokes sessions; settings removal needs no current password", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: "unknown@example.com" }),
    {},
  );
  await f.security.requestPasswordReset({ email: f.alice.email });
  const token = await f.token(f.alice.email);
  await f.security.resetPassword({
    token,
    password: "newly chosen strong password",
  });
  assert.equal(
    await f.legacy.verifyPassword(f.alice.did, "newly chosen strong password"),
    true,
  );
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }),
    null,
  );
  await assert.rejects(
    f.security.resetPassword({ token, password: "another chosen password" }),
    {
      error: "InvalidToken",
    },
  );
  const login = await f.signIn(f.alice.email);
  // A recent session is the proof; the current password is not asked for.
  await f.security.removePassword(login.actor);
  assert.equal(await f.legacy.hasPassword(f.alice.did), false);
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: login.cookie } }),
    null,
  );
});

test("deletion proof cannot cross accounts and password-bearing accounts require their main password", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, "password before deletion");
  await f.security.requestAccountDelete(f.actor);
  const token = await f.token(f.alice.email);
  await assert.rejects(f.security.deleteAccount({ did: f.bob.did, token }), {
    error: "InvalidToken",
  });
  await assert.rejects(
    f.security.deleteAccount({
      did: f.alice.did,
      token,
      password: "wrong password",
    }),
    { error: "InvalidPassword" },
  );
  await f.security.deleteAccount({
    did: f.alice.did,
    token,
    password: "password before deletion",
  });
  assert.equal((await f.accounts.get(f.alice.did)).status, "deleted");
  assert.equal((await f.accounts.get(f.bob.did)).status, "active");
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }),
    null,
  );
});

test("admin repair leaves the DID unbound and requires repair after email-only login", async (t) => {
  const f = await fixture(t);
  await f.security.adminUpdateEmail(
    { kind: "admin", admin: SHARED_PASSWORD_ACTOR },
    { did: f.alice.did, email: "operator-repaired@example.com" },
  );
  assert.equal((await f.accounts.get(f.alice.did)).emailVerified, false);
  assert.equal(await f.accounts.storage.getVerifiedBinding(f.alice.did), null);
  const stored = await query(
    f.db,
    'SELECT email,"emailVerified" FROM "user" WHERE id=?',
    [f.login.user.id],
    "get",
  );
  assert.deepEqual(stored, {
    email: f.alice.email,
    emailVerified: f.db.backend === "sqlite" ? 1 : true,
  });
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }),
    null,
  );
  await f.oauth.sendSignInCode("operator-repaired@example.com");
  const response = await f.oauth.verifySignInCode({
    email: "operator-repaired@example.com",
    otp: (await f.db.get("outbox", "operator-repaired@example.com")).otp,
  });
  assert.equal(response.status, 200);
  assert.notEqual(response.principal.userId, f.login.user.id);
  assert.deepEqual(await f.security.assertLoginEmail(response.principal), {
    kind: "account-requires-repair",
  });
  assert.equal((await f.accounts.get(f.alice.did)).emailVerified, false);
  assert.equal(await f.accounts.storage.getVerifiedBinding(f.alice.did), null);
});

test("migration email proof binds DID and target PDS and is invalidated by revocation", async (t) => {
  const f = await fixture(t);
  await f.security.requestMigrationProof(f.actor, { pdsId: "pds2" });
  const token = await f.token(f.alice.email);
  await assert.rejects(
    async () =>
      await f.security.confirmMigrationProof(f.actor, { pdsId: "pds1", token }),
    {
      error: "InvalidToken",
    },
  );
  await f.security.requestMigrationProof(f.actor, { pdsId: "pds2" });
  const fresh = await f.token(f.alice.email);
  assert.equal(
    (
      await f.security.confirmMigrationProof(f.actor, {
        pdsId: "pds2",
        token: fresh,
      })
    ).did,
    f.alice.did,
  );
  await assert.rejects(
    async () =>
      await f.security.confirmMigrationProof(f.actor, {
        pdsId: "pds2",
        token: fresh,
      }),
    {
      error: "InvalidToken",
    },
  );
  await f.security.requestMigrationProof(f.actor, { pdsId: "pds2" });
  const cancelled = await f.token(f.alice.email);
  await f.security.revokeAccount(f.alice.did);
  await assert.rejects(
    async () =>
      await f.security.confirmMigrationProof(
        { did: f.alice.did, kind: "legacy" },
        { pdsId: "pds2", token: cancelled },
      ),
    { error: "InvalidToken" },
  );
  assert.ok((await f.db.get("security:revoked-at", f.alice.did)) <= Date.now());
});

test("email mutation quarantines old service credentials before asynchronous revocation can yield", async (t) => {
  const f = await fixture(t);
  const revoke = f.legacy.revokeAccount;
  f.legacy.revokeAccount = async (...args) => {
    assert.ok(await f.db.get("security:revoked-at", f.alice.did));
    assert.equal(
      (
        await query(
          f.db,
          'SELECT count(*) AS n FROM session WHERE "userId"=?',
          [f.login.user.id],
          "get",
        )
      ).n,
      0,
    );
    return revoke(...args);
  };
  await f.security.adminUpdateEmail(
    { kind: "admin", admin: SHARED_PASSWORD_ACTOR },
    { did: f.alice.did, email: "after-quarantine@example.com" },
  );
});

test("forced email claim failure rolls back account and identity changes together", async (t) => {
  const f = await fixture(t);
  const authority = createAccountAuthority({ db: f.db, accounts: f.accounts });
  const sibling = { ...f.bob, email: f.alice.email };
  await f.db.transact(async () => {
    await f.accounts.storage.releaseEmail(f.bob.email, f.bob.did, "primary");
    await f.accounts.storage.saveAccount(sibling);
    await f.accounts.storage.reserveEmail(
      f.alice.email,
      sibling.did,
      "primary",
      f.login.user.id,
    );
    await f.accounts.storage.bindVerifiedIdentity({
      did: sibling.did,
      email: f.alice.email,
      userId: f.login.user.id,
    });
  });
  const before = {
    account: await f.accounts.get(f.alice.did),
    binding: await f.accounts.storage.getVerifiedBinding(f.alice.did),
    sibling: await f.accounts.get(sibling.did),
    siblingBinding: await f.accounts.storage.getVerifiedBinding(sibling.did),
    user: await query(
      f.db,
      'SELECT * FROM "user" WHERE id=?',
      [f.login.user.id],
      "get",
    ),
    claims: await f.accounts.storage.listEmailClaims(f.alice.email),
    version: await authority.version(f.alice.did),
  };
  await failureTrigger(
    f.db,
    "fail_email_claim",
    "email_claims",
    "synthetic email claim failure",
  );
  const mutation = {
    did: f.alice.did,
    email: "rollback@example.com",
    recovery: false,
    verified: true,
    previousEmail: f.alice.email,
  };
  await assert.rejects(
    async () => await authority.commitEmailChange(mutation),
    hasFailure("synthetic email claim failure"),
  );
  assert.deepEqual(await f.accounts.get(f.alice.did), before.account);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(f.alice.did),
    before.binding,
  );
  assert.deepEqual(await f.accounts.get(sibling.did), before.sibling);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(sibling.did),
    before.siblingBinding,
  );
  assert.deepEqual(
    await query(
      f.db,
      'SELECT * FROM "user" WHERE id=?',
      [f.login.user.id],
      "get",
    ),
    before.user,
  );
  assert.deepEqual(
    await f.accounts.storage.listEmailClaims(f.alice.email),
    before.claims,
  );
  assert.equal(await f.accounts.storage.getEmailClaim(mutation.email), null);
  assert.equal(
    (
      await query(
        f.db,
        'SELECT count(*) AS n FROM "user" WHERE email=?',
        [mutation.email],
        "get",
      )
    ).n,
    0,
  );
  assert.equal(await authority.version(f.alice.did), before.version);
  assert.equal(
    (await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }))
      .sessionId,
    f.actor.sessionId,
  );
  await removeFailureTrigger(f.db, "fail_email_claim", "email_claims");
  await authority.commitEmailChange(mutation);
  assert.equal((await f.accounts.get(f.alice.did)).email, mutation.email);
  assert.deepEqual(
    await query(
      f.db,
      'SELECT * FROM "user" WHERE id=?',
      [f.login.user.id],
      "get",
    ),
    before.user,
  );
  assert.deepEqual(await f.accounts.get(sibling.did), before.sibling);
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(sibling.did),
    before.siblingBinding,
  );
  const destinationUser = await query(
    f.db,
    'SELECT id FROM "user" WHERE email=?',
    [mutation.email],
    "get",
  );
  assert.ok(destinationUser.id);
  assert.equal(
    (await f.accounts.storage.getVerifiedBinding(f.alice.did)).userId,
    destinationUser.id,
  );
  assert.deepEqual(await f.accounts.storage.listEmailClaims(f.alice.email), [
    { did: sibling.did, purpose: "primary" },
  ]);
  assert.equal(
    (await f.accounts.storage.getEmailClaim(mutation.email)).did,
    f.alice.did,
  );
  assert.equal(
    (await f.oauth.requireSession({ headers: { cookie: f.login.cookie } }))
      .sessionId,
    f.actor.sessionId,
  );
});

test("concurrent final email authority commits allow only one DID to claim an unused destination", async (t) => {
  const f = await fixture(t);
  const authority = createAccountAuthority({ db: f.db, accounts: f.accounts });
  const destination = "racing-destination@example.com";
  const mutations = [f.alice, f.bob].map((row) => ({
    did: row.did,
    email: destination,
    recovery: false,
    verified: true,
    previousEmail: row.email,
  }));
  const before = await Promise.all(
    mutations.map(async ({ did }) => ({
      account: await f.accounts.get(did),
      binding: await f.accounts.storage.getVerifiedBinding(did),
    })),
  );

  const results = await Promise.allSettled(
    mutations.map((mutation) => authority.commitEmailChange(mutation)),
  );
  const winnerIndex = results.findIndex(({ status }) => status === "fulfilled");
  assert.notEqual(winnerIndex, -1);
  assert.equal(
    results.filter(({ status }) => status === "fulfilled").length,
    1,
  );
  const loserIndex = winnerIndex === 0 ? 1 : 0;
  assert.equal(
    results[loserIndex].reason.error ?? results[loserIndex].reason.code,
    "EmailNotAvailable",
  );
  assert.equal(
    (await f.accounts.get(mutations[winnerIndex].did)).email,
    destination,
  );
  assert.deepEqual(
    await f.accounts.get(mutations[loserIndex].did),
    before[loserIndex].account,
  );
  assert.deepEqual(
    await f.accounts.storage.getVerifiedBinding(mutations[loserIndex].did),
    before[loserIndex].binding,
  );
  assert.deepEqual(await f.accounts.storage.listEmailClaims(destination), [
    { did: mutations[winnerIndex].did, purpose: "primary" },
  ]);
});

test("concurrent security attempt reservations retain the existing aggregate budget", async (t) => {
  const f = await fixture(t);
  const proofs = createSecurityPrimitives({
    ...f,
    authority: createAccountAuthority({ db: f.db, accounts: f.accounts }),
  });
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      proofs.rate(f.alice.email, "parallel-budget", 3, Number.MAX_SAFE_INTEGER),
    ),
  );
  assert.equal(
    attempts.filter((result) => result.status === "fulfilled").length,
    3,
  );
  const failures = attempts.filter((result) => result.status === "rejected");
  assert.equal(failures.length, 3);
  assert.ok(
    failures.every((result) => result.reason.error === "RateLimitExceeded"),
  );
  assert.equal(
    (await f.db.list("security:limits"))
      .filter((row) => row.key.startsWith("parallel-budget/"))
      .reduce((sum, row) => sum + row.value, 0),
    3,
  );
});

test("password reset cannot issue current authority to a former primary email after a paused lookup", async (t) => {
  const f = await fixture(t);
  const oldEmail = f.alice.email,
    newEmail = "current-owner@example.com";
  await f.legacy.setPassword(
    f.alice.did,
    "password before email authority change",
  );
  let entered, release;
  const lookedUp = new Promise((resolve) => {
    entered = resolve;
  });
  const continueRequest = new Promise((resolve) => {
    release = resolve;
  });
  const get = f.accounts.get;
  const storage = f.accounts.storage;
  const listByEmail = storage.listByEmail;
  let pause = true;
  storage.listByEmail = async (email) => {
    const rows = await listByEmail(email);
    if (pause && email === oldEmail) {
      pause = false;
      entered();
      await continueRequest;
    }
    return rows;
  };
  t.after(() => {
    storage.listByEmail = listByEmail;
  });
  // Snapshot the mail projection so even a newly sent unusable code is noticed.
  const oldMail = await f.db.get("outbox", oldEmail);
  const pending = f.security.requestPasswordReset({ email: oldEmail });
  await lookedUp;
  try {
    await f.security.adminUpdateEmail(
      { kind: "admin", admin: SHARED_PASSWORD_ACTOR },
      { did: f.alice.did, email: newEmail },
    );
    assert.equal((await get(f.alice.did)).email, newEmail);
  } finally {
    release();
  }
  assert.deepEqual(await pending, {});
  assert.deepEqual(await f.db.get("outbox", oldEmail), oldMail);
  assert.equal(
    (await f.db.list("security:challenges")).filter(
      ({ value }) =>
        value.email === oldEmail && value.purpose === "password-reset",
    ).length,
    0,
  );
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: newEmail }),
    {},
  );
  assert.equal(await f.db.get("outbox", newEmail), null);
});

test("a queued earlier challenge cannot supersede the current challenge mail", async (t) => {
  const f = await fixture(t);
  await f.security.requestPasswordReset({ email: f.alice.email });
  await f.security.requestPasswordReset({ email: f.alice.email });
  const current = await f.db.get("outbox", f.alice.email);
  const challenges = await f.db.list("security:challenges");
  const active = challenges.find(
    ({ value }) => value.purpose === "password-reset" && !value.consumedAt,
  );
  assert.equal(current.token.split(".")[0], active.key);
});

test("a delayed earlier Better Auth OTP cannot replace current verification mail", async (t) => {
  const f = await fixture(t);
  let entered,
    release,
    first = true;
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  const proceed = new Promise((resolve) => {
    release = resolve;
  });
  const queue = f.mail.queueOtp;
  f.mail.queueOtp = async (input) => {
    const dispatch = await queue(input);
    const pause = first;
    first = false;
    return {
      async deliver() {
        if (pause) {
          entered();
          await proceed;
        }
        return dispatch.deliver();
      },
    };
  };
  const pending = f.oauth.sendSignInCode(f.alice.email).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, code: error.code ?? error.error }),
  );
  await ready;
  await f.oauth.sendSignInCode(f.alice.email);
  const current = await f.db.get("outbox", f.alice.email);
  release();
  await pending;
  assert.equal(
    (await f.db.get("outbox", f.alice.email)).otp === current.otp,
    true,
    "projection must retain the latest verification OTP",
  );
  assert.equal(
    (await f.oauth.verifySignInCode({ email: f.alice.email, otp: current.otp }))
      .ok,
    true,
  );
});

test("Better Auth verification and its queued mail roll back together on callback persistence failure", async (t) => {
  const f = await fixture(t);
  const before = (await f.db.read("verification")).length;
  const beforeMail = JSON.stringify(await f.db.read("mail_outbox"));
  const beforeProjection = JSON.stringify(
    await f.db.get("outbox", f.alice.email),
  );
  const queue = f.mail.queueOtp;
  f.mail.queueOtp = async (input) => {
    await queue(input);
    throw new Error("forced queue failure");
  };
  await assert.rejects(
    f.oauth.sendSignInCode(f.alice.email),
    /forced queue failure/,
  );
  assert.equal((await f.db.read("verification")).length, before);
  assert.equal(
    JSON.stringify(await f.db.read("mail_outbox")) === beforeMail,
    true,
  );
  assert.equal(
    JSON.stringify(await f.db.get("outbox", f.alice.email)) ===
      beforeProjection,
    true,
  );
});

test("stale saved deletion authorization cannot manufacture another deletion admission", async (t) => {
  const f = await fixture(t);
  await f.security.requestAccountDelete(f.actor);
  const token = await f.token(f.alice.email);
  const perform = f.accounts.deleteAccount.bind(f.accounts);
  let fail = true,
    calls = 0;
  f.accounts.deleteAccount = async (did) => {
    if (fail) {
      fail = false;
      throw new Error("Controlled stop after local authorization");
    }
    calls++;
    return perform(did);
  };
  await assert.rejects(
    f.security.deleteAccount({ did: f.alice.did, token }),
    /Controlled stop after local authorization/,
  );
  const captured = Promise.withResolvers(),
    release = Promise.withResolvers();
  let paused = false;
  const list = f.db.list.bind(f.db);
  f.db.list = async (ns, ...args) => {
    const rows = await list(ns, ...args);
    if (ns === "security:deletion-authorizations" && !paused) {
      paused = true;
      captured.resolve();
      await release.promise;
    }
    return rows;
  };
  const scheduler = f.security.reconcileDeletions();
  await captured.promise;
  await f.security.deleteAccount({ did: f.alice.did });
  const operations = await f.db.read("authority_operations");
  release.resolve();
  assert.deepEqual(await scheduler, []);
  assert.deepEqual(await f.db.read("authority_operations"), operations);
  assert.equal(calls, 1);
  assert.equal((await f.accounts.get(f.alice.did)).status, "deleted");
});

test("claimed arrivals reject email availability, pending, backup and final authority changes atomically", async (t) => {
  const f = await fixture(t);
  const email = "arrival@example.com";
  const userId = await f.accounts.storage.ensureVerifiedEmailUser(email);
  // Preparation only reads account authority; all writes below use the real helper.
  // The registry offer is the arrival's host source: the tuple carries the
  // seeded host's active revision instead of a configured-host lookup.
  const preparing = createArrivalStorage(
    f.db,
    {
      readAccount: (did) => f.accounts.storage.getByDid(did),
      readBinding: (did) => f.accounts.storage.getVerifiedBinding(did),
    },
    (hostId, revision) => f.placement.offer(hostId, revision),
  );
  const sourceKey = await Secp256k1Keypair.create();
  const hotKey = await Secp256k1Keypair.create();
  const sourcePredecessor = await plc.signOperation(
    plc.formatAtprotoOp({
      signingKey: sourceKey.did(),
      handle: "incoming.entryway.atmosbox.test",
      pds: "https://source.example.test",
      rotationKeys: [sourceKey.did()],
      prev: null,
    }),
    sourceKey,
  );
  await preparing.createArrival({
    operationId: "authority-arrival",
    did: "did:plc:incomingauthority",
    userId,
    email,
    handle: "incoming.entryway.atmosbox.test",
    pdsId: "pds1",
    endpoint: f.hosts[0].url,
    pdsRevision: (await f.placement.offer("pds1")).revision,
    stagedIncomingMigration: (await f.placement.offer("pds1"))
      .stagedIncomingMigration,
    sourcePlcHead: String(await cidForCbor(sourcePredecessor)),
    sourcePredecessor,
    source: {
      services: sourcePredecessor.services,
      verificationMethods: sourcePredecessor.verificationMethods,
      alsoKnownAs: sourcePredecessor.alsoKnownAs,
    },
    approvedRotationKeys: [sourceKey.did(), hotKey.did()],
    codeHash: "a".repeat(64),
    codeLifetimeMs: 60_000,
  });
  const prepared = await preparing.readArrival("authority-arrival", userId);
  assert.ok(prepared);
  const authority = createAccountAuthority({ db: f.db, accounts: f.accounts });
  // An unclaimed preparation reserves nothing, so the email guard ignores it.
  await authority.assertEmailAvailable(" ARRIVAL@EXAMPLE.COM ", f.alice.did);
  const handoff = await createOperationOwnershipStore(f.db).acquire({
    resource: "arrival:did:plc:incomingauthority",
    kind: "public-arrival",
    requestDigest: "c".repeat(64),
    workerId: "worker-1",
    leaseMs: 120_000,
  });
  await preparing.claimArrival(handoff, prepared.version, {
    operationId: "authority-arrival",
    did: "did:plc:incomingauthority",
  });
  const snapshot = async () => ({
    accounts: await f.db.read("accounts"),
    claims: await f.db.read("email_claims"),
    bindings: await f.db.read("account_bindings"),
    users: await f.db.read("user"),
    sessions: await f.db.read("session"),
    state: await f.db.read("key_value_state"),
    arrivals: await f.db.read("arrivals"),
  });
  for (const write of [
    () => authority.assertEmailAvailable(" ARRIVAL@EXAMPLE.COM ", f.alice.did),
    () =>
      authority.reservePendingEmail({
        did: f.alice.did,
        email,
        recovery: false,
        expiresAt: Date.now() + 60_000,
      }),
    () => authority.addBackupEmail(f.alice.did, email),
    ...[false, true].map(
      (verified) => () =>
        authority.commitEmailChange({
          did: f.alice.did,
          email,
          recovery: false,
          verified,
          previousEmail: f.alice.email,
        }),
    ),
  ]) {
    const before = await snapshot();
    await assert.rejects(
      write,
      (error) => (error.error ?? error.code) === "EmailNotAvailable",
    );
    assert.deepEqual(await snapshot(), before);
  }
});

// "Confirm it's you": a browser session signed in more than ten minutes ago proves
// its mailbox again by email code instead of signing in again.
const staleActor = (actor) => ({
  ...actor,
  authenticatedAt: new Date(Date.now() - 601_000),
});
const returnTo = { returnTo: "recovery" };
async function beginConfirmation(
  f,
  actor,
  input = returnTo,
  email = f.alice.email,
) {
  const { challengeId } = await f.security.beginReconfirm(actor, input);
  const token = (await f.db.get("outbox", email)).token;
  assert.equal(token.split(".")[0], challengeId);
  return { challengeId, token };
}
const completed = (actor, page = "recovery") => ({
  did: actor.did,
  returnTo: page,
});
async function editChallenge(f, id, change) {
  const row = await f.db.get("security:challenges", id);
  await f.db.set("security:challenges", id, change(row));
}

test("a browser session is recent for ten minutes after sign-in or a confirmation by email code", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  assert.equal(await f.security.isRecent(f.actor), true);
  assert.equal(await f.security.isRecent(stale), false);
  assert.equal(
    await f.security.isRecent({
      ...f.actor,
      authenticatedAt: new Date(Date.now() + 60_000),
    }),
    false,
    "a future-dated sign-in is never recent",
  );
  for (const kind of ["oauth", "legacy", "admin"])
    assert.equal(
      await f.security.isRecent({
        did: f.alice.did,
        kind,
        authenticatedAt: new Date(),
      }),
      false,
    );
  // Direct callers keep the same refusal and error code; nothing is bypassed.
  // For password changes it is the only check, since no current password is asked.
  await assert.rejects(
    f.security.requestBackupEmail(stale, { email: "backup@example.com" }),
    { status: 403, error: "ReauthenticationRequired" },
  );
  await assert.rejects(
    f.security.setPassword(stale, { password: "a stale replacement password" }),
    { status: 403, error: "ReauthenticationRequired" },
  );
  await assert.rejects(f.security.removePassword(stale), {
    status: 403,
    error: "ReauthenticationRequired",
  });

  const { token } = await beginConfirmation(f, stale);
  assert.equal(
    await f.security.isRecent(stale),
    false,
    "a sent code is not a confirmation",
  );
  await f.security.completeReconfirm(stale, token);
  assert.equal(await f.security.isRecent(stale), true);
  assert.equal(
    await f.security.isRecent(stale, Date.now() + 590_000),
    true,
    "the confirmation lasts ten minutes",
  );
  assert.equal(await f.security.isRecent(stale, Date.now() + 610_000), false);
  assert.equal(
    await f.security.isRecent({
      ...stale,
      authenticatedAt: new Date(Date.now() + 60_000),
    }),
    true,
    "a future-dated sign-in does not hide a valid confirmation",
  );
  // principal(actor, true) applies the identical rule to every direct caller.
  await f.security.requestBackupEmail(stale, { email: "backup@example.com" });
});

test("a confirmation code returns its page once, stores no code and records the confirmation", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const { challengeId, token } = await beginConfirmation(f, stale, {
    returnTo: "password",
  });
  const [, code] = token.split(".");
  const stored = await f.db.get("security:challenges", challengeId);
  assert.equal(stored.purpose, "reconfirm");
  assert.equal(stored.did, f.alice.did);
  assert.equal(stored.email, f.alice.email);
  assert.deepEqual(
    stored.data,
    { sessionId: stale.sessionId, userId: stale.userId, returnTo: "password" },
    "the challenge carries who asked and where to return, nothing typed",
  );
  assert.ok(!JSON.stringify(stored).includes(code), "the code is not stored");
  assert.equal((await f.db.get("outbox", f.alice.email)).type, "reconfirm");

  assert.deepEqual(
    await f.security.completeReconfirm(stale, token),
    completed(stale, "password"),
  );
  assert.ok((await f.db.get("security:challenges", challengeId)).consumedAt);
  await assert.rejects(f.security.completeReconfirm(stale, token), {
    error: "InvalidToken",
  });

  // A confirmation that can no longer make any session recent is pruned on write.
  await f.db.set("account:reconfirm", "ended-session", {
    userId: f.login.user.id,
    at: Date.now() - 601_000,
  });
  await f.db.set("account:reconfirm", "other-live-session", {
    userId: f.login.user.id,
    at: Date.now() - 1_000,
  });
  const next = await beginConfirmation(f, stale);
  await f.security.completeReconfirm(stale, next.token);
  assert.equal(await f.db.get("account:reconfirm", "ended-session"), null);
  assert.equal(
    (await f.db.get("account:reconfirm", "other-live-session")).userId,
    f.login.user.id,
    "a confirmation that still makes its session recent is kept",
  );
  assert.equal(
    (await f.db.get("account:reconfirm", stale.sessionId)).userId,
    f.login.user.id,
  );
});

test("a confirmation code is unusable once it is used, superseded or expired", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);

  const first = await beginConfirmation(f, stale);
  const second = await beginConfirmation(f, stale);
  await assert.rejects(f.security.completeReconfirm(stale, first.token), {
    error: "InvalidToken",
  });
  await assert.rejects(f.security.resendReconfirm(stale, first.challengeId), {
    error: "InvalidToken",
  });

  await editChallenge(f, second.challengeId, (row) => ({
    ...row,
    expiresAt: Date.now() - 1,
  }));
  await assert.rejects(f.security.completeReconfirm(stale, second.token), {
    error: "ExpiredToken",
  });
  await assert.rejects(f.security.resendReconfirm(stale, second.challengeId), {
    error: "ExpiredToken",
  });
  assert.equal(await f.security.isRecent(stale), false);

  const third = await beginConfirmation(f, stale);
  await f.security.completeReconfirm(stale, third.token);
  await assert.rejects(f.security.resendReconfirm(stale, third.challengeId), {
    error: "InvalidToken",
  });
});

test("another session or person is told nothing about an expired code", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const other = staleActor((await f.signIn(f.alice.email)).actor);
  const bob = staleActor((await f.signIn(f.bob.email)).actor);
  const { challengeId, token } = await beginConfirmation(f, stale);
  await editChallenge(f, challengeId, (row) => ({
    ...row,
    expiresAt: Date.now() - 1,
  }));
  const refused = async () => {
    for (const actor of [other, bob]) {
      await assert.rejects(f.security.completeReconfirm(actor, token), {
        error: "InvalidToken",
      });
      await assert.rejects(f.security.resendReconfirm(actor, challengeId), {
        error: "InvalidToken",
      });
    }
  };

  // Only the requesting session learns that the code expired.
  await assert.rejects(f.security.completeReconfirm(stale, token), {
    error: "ExpiredToken",
  });
  await refused();
});

test("completing and re-sending classify a late attempt the same way", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const { challengeId, token } = await beginConfirmation(f, stale);
  // An account security change voids outstanding codes.
  const version = (await f.db.get("security:versions", f.alice.did)) ?? 0;
  await f.db.set("security:versions", f.alice.did, version + 1);
  await assert.rejects(f.security.completeReconfirm(stale, token), {
    error: "InvalidToken",
  });
  await assert.rejects(f.security.resendReconfirm(stale, challengeId), {
    error: "InvalidToken",
  });
  // Expiry is reported before the void by both.
  await editChallenge(f, challengeId, (row) => ({
    ...row,
    expiresAt: Date.now() - 1,
  }));
  await assert.rejects(f.security.completeReconfirm(stale, token), {
    error: "ExpiredToken",
  });
  await assert.rejects(f.security.resendReconfirm(stale, challengeId), {
    error: "ExpiredToken",
  });
});

test("a confirmation record counts only for the session's own user", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  await f.db.set("account:reconfirm", stale.sessionId, {
    userId: "another-user",
    at: Date.now(),
  });
  assert.equal(await f.security.isRecent(stale), false);
  await f.db.set("account:reconfirm", stale.sessionId, {
    userId: stale.userId,
    at: Date.now(),
  });
  assert.equal(await f.security.isRecent(stale), true);
});

test("two concurrent completions with the same valid code succeed exactly once", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const { token } = await beginConfirmation(f, stale);
  const results = await Promise.allSettled([
    f.security.completeReconfirm(stale, token),
    f.security.completeReconfirm(stale, token),
  ]);
  const won = results.filter(({ status }) => status === "fulfilled");
  assert.equal(won.length, 1);
  assert.deepEqual(won[0].value, completed(stale));
  const lost = results.find(({ status }) => status === "rejected");
  assert.equal(lost.reason.error, "InvalidToken");
  assert.equal(await f.security.isRecent(stale), true);
});

test("a confirmation code belongs to its session: another session or person is refused without spending guesses", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const { challengeId, token } = await beginConfirmation(f, stale);
  const [, code] = token.split(".");
  const wrong = code === "00000000" ? "11111111" : "00000000";

  // The same person on another browser session cannot complete or re-send it.
  const other = staleActor((await f.signIn(f.alice.email)).actor);
  assert.notEqual(other.sessionId, stale.sessionId);
  for (const guess of [code, wrong, wrong, wrong, wrong, wrong, wrong])
    await assert.rejects(
      f.security.completeReconfirm(other, `${challengeId}.${guess}`),
      { status: 400, error: "InvalidToken" },
    );
  await assert.rejects(f.security.resendReconfirm(other, challengeId), {
    error: "InvalidToken",
  });
  assert.equal(await f.security.isRecent(other), false);
  assert.equal(
    (await f.db.get("security:challenges", challengeId)).attempts,
    0,
  );

  // Another person is refused for their own account and for this one.
  const bob = staleActor((await f.signIn(f.bob.email)).actor);
  await assert.rejects(f.security.completeReconfirm(bob, token), {
    error: "InvalidToken",
  });
  await assert.rejects(
    f.security.completeReconfirm({ ...bob, did: f.alice.did }, token),
    { error: "AccountMismatch" },
  );
  await assert.rejects(
    f.security.beginReconfirm({ ...bob, did: f.alice.did }, returnTo),
    { error: "AccountMismatch" },
  );
  assert.equal(await f.security.isRecent(bob), false);

  // The requesting session is unaffected by every attempt above.
  assert.deepEqual(
    await f.security.completeReconfirm(stale, token),
    completed(stale),
  );
});

test("a confirmation code belongs to its account when a verified email is shared", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const sibling = await bindSiblingToSharedEmail(f, f.login.user.id);
  const siblingActor = { ...stale, did: sibling.did };
  const ours = await beginConfirmation(f, stale);
  const [, oursCode] = ours.token.split(".");
  const wrong = oursCode === "00000000" ? "11111111" : "00000000";
  // The other account is refused without spending this account's guesses.
  for (const guess of [oursCode, wrong, wrong, wrong, wrong, wrong, wrong])
    await assert.rejects(
      f.security.completeReconfirm(
        siblingActor,
        `${ours.challengeId}.${guess}`,
      ),
      { error: "InvalidToken" },
    );
  assert.equal(
    (await f.db.get("security:challenges", ours.challengeId)).attempts,
    0,
  );
  await assert.rejects(
    f.security.resendReconfirm(siblingActor, ours.challengeId),
    { error: "InvalidToken" },
  );
  // Each account has its own live code; neither consumes or supersedes the other.
  const theirs = await beginConfirmation(f, siblingActor);
  assert.deepEqual(
    await f.security.completeReconfirm(siblingActor, theirs.token),
    completed(siblingActor),
  );
  assert.deepEqual(
    await f.security.completeReconfirm(stale, ours.token),
    completed(stale),
  );
});

test("a failed confirmation never makes a session recent: wrong codes stop at five and expired codes are refused", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);

  const expired = await beginConfirmation(f, stale);
  await editChallenge(f, expired.challengeId, (row) => ({
    ...row,
    expiresAt: Date.now() - 1,
  }));
  await assert.rejects(f.security.completeReconfirm(stale, expired.token), {
    error: "ExpiredToken",
  });

  const guessed = await beginConfirmation(f, stale);
  const [selector, code] = guessed.token.split(".");
  const wrong = code === "00000000" ? "11111111" : "00000000";
  for (let attempt = 0; attempt < 5; attempt++)
    await assert.rejects(
      f.security.completeReconfirm(stale, `${selector}.${wrong}`),
      { error: "InvalidToken" },
    );
  await assert.rejects(f.security.completeReconfirm(stale, guessed.token), {
    error: "InvalidToken",
  });
  for (const malformed of ["", "not-a-selector.12345678", `${selector}.1.2`])
    await assert.rejects(f.security.completeReconfirm(stale, malformed), {
      error: "InvalidToken",
    });
  assert.equal(await f.security.isRecent(stale), false);
  await assert.rejects(
    f.security.requestBackupEmail(stale, { email: "backup@example.com" }),
    { error: "ReauthenticationRequired" },
  );
});

test("sending a new confirmation code replaces the earlier one and keeps its page", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const first = await beginConfirmation(f, stale, { returnTo: "status" });
  const resent = await f.security.resendReconfirm(stale, first.challengeId);
  const secondToken = (await f.db.get("outbox", f.alice.email)).token;
  assert.notEqual(resent.challengeId, first.challengeId);
  assert.equal(secondToken.split(".")[0], resent.challengeId);
  await assert.rejects(f.security.completeReconfirm(stale, first.token), {
    error: "InvalidToken",
  });
  assert.deepEqual(
    await f.security.completeReconfirm(stale, secondToken),
    completed(stale, "status"),
  );
  // A used code has nothing left to re-send.
  await assert.rejects(f.security.resendReconfirm(stale, resent.challengeId), {
    error: "InvalidToken",
  });
});

test("new confirmation codes share the mailbox request limit", async (t) => {
  const f = await fixture(t);
  // The limit is a fixed time bucket; keep all requests in the same bucket.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const stale = staleActor(f.actor);
  let { challengeId } = await beginConfirmation(f, stale);
  for (let sent = 1; sent < 5; sent++)
    challengeId = (await f.security.resendReconfirm(stale, challengeId))
      .challengeId;
  await assert.rejects(f.security.resendReconfirm(stale, challengeId), {
    status: 429,
    error: "RateLimitExceeded",
  });
  // The refused request left the latest code usable.
  const token = (await f.db.get("outbox", f.alice.email)).token;
  assert.equal(token.split(".")[0], challengeId);
  assert.deepEqual(
    await f.security.completeReconfirm(stale, token),
    completed(stale),
  );
});

test("confirmation mailbox request limit resets at the fixed bucket boundary", async (t) => {
  const f = await fixture(t);
  const interval = 600_000;
  const boundary = (Math.floor(Date.now() / interval) + 1) * interval;
  t.mock.timers.enable({ apis: ["Date"], now: boundary - 1 });
  const stale = staleActor(f.actor);
  let { challengeId } = await beginConfirmation(f, stale);
  t.mock.timers.setTime(boundary);
  for (let sent = 0; sent < 5; sent++)
    challengeId = (await f.security.resendReconfirm(stale, challengeId))
      .challengeId;
  await assert.rejects(f.security.resendReconfirm(stale, challengeId), {
    status: 429,
    error: "RateLimitExceeded",
  });
  const token = (await f.db.get("outbox", f.alice.email)).token;
  assert.equal(token.split(".")[0], challengeId);
  assert.deepEqual(
    await f.security.completeReconfirm(stale, token),
    completed(stale),
  );
});

test("revoking or ending a session makes its confirmation useless", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  const { token } = await beginConfirmation(f, stale);
  await f.security.completeReconfirm(stale, token);
  await f.security.requestBackupEmail(stale, { email: "backup@example.com" });

  await f.security.revokeAccount(f.alice.did);
  await assert.rejects(
    f.security.requestBackupEmail(stale, { email: "other@example.com" }),
    { status: 401, error: "AuthenticationRequired" },
  );
  await assert.rejects(f.security.beginReconfirm(stale, returnTo), {
    status: 401,
  });
  // A later session starts from its own sign-in time; it inherits nothing.
  const later = staleActor((await f.signIn(f.alice.email)).actor);
  assert.notEqual(later.sessionId, stale.sessionId);
  assert.equal(await f.security.isRecent(later), false);
  await assert.rejects(
    f.security.requestBackupEmail(later, { email: "other@example.com" }),
    { status: 403, error: "ReauthenticationRequired" },
  );
});

test("confirmation requests are validated and only browser sessions can confirm", async (t) => {
  const f = await fixture(t);
  const stale = staleActor(f.actor);
  for (const invalid of [
    undefined,
    {},
    { returnTo: "Not A Page" },
    { returnTo: "https://evil.example" },
    { returnTo: "/account" },
    { returnTo: 1 },
    { ...returnTo, fields: { password: "kept" } },
  ])
    await assert.rejects(f.security.beginReconfirm(stale, invalid), {
      status: 400,
      error: "InvalidRequest",
    });
  for (const actor of [
    { did: f.alice.did, kind: "oauth", authenticatedAt: new Date() },
    { did: f.alice.did, kind: "legacy", authenticatedAt: new Date() },
  ]) {
    await assert.rejects(f.security.beginReconfirm(actor, returnTo), {
      status: 403,
      error: "Forbidden",
    });
    await assert.rejects(f.security.completeReconfirm(actor, "x.12345678"), {
      status: 403,
      error: "Forbidden",
    });
  }
  await assert.rejects(f.security.beginReconfirm(undefined, returnTo), {
    status: 401,
  });
  await assert.rejects(
    f.security.beginReconfirm({ ...stale, userId: "attacker" }, returnTo),
    { error: "AccountMismatch" },
  );
  assert.equal(
    (await f.db.list("security:challenges")).filter(
      ({ value }) => value.purpose === "reconfirm",
    ).length,
    0,
    "refused requests issue no code",
  );
});

test("the confirmation email names its purpose and keeps the code format", () => {
  const message = createOtpMessage(
    "alice@example.com",
    "12345678",
    "reconfirm",
  );
  assert.equal(message.text.split("\n")[2], "12345678");
  assert.match(message.text, /Use this code to confirm it's you\./);
  assert.match(message.html, /Use this code to confirm it&#39;s you\./);
});

test("reset and recovery remain neutral during transport outage and only eligible requests queue", async (t) => {
  const f = await fixture(t);
  await f.security.requestBackupEmail(f.actor, {
    email: "backup-outage@example.test",
  });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup-outage@example.test",
    token: await f.token("backup-outage@example.test"),
  });
  await f.accounts.save({
    ...f.bob,
    email: "unverified@example.test",
    emailVerified: false,
  });
  const previous = new Set(
    (await f.db.read("mail_outbox")).map(({ id }) => id),
  );
  const sends = f.sends;
  f.failMail = true;
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: f.alice.email }),
    {},
  );
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: "absent@example.test" }),
    {},
  );
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: "unverified@example.test" }),
    {},
  );
  await bindSiblingToSharedEmail(f, f.login.user.id);
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: f.alice.email }),
    {},
  );
  assert.deepEqual(
    await f.security.requestRecovery({ email: "backup-outage@example.test" }),
    {},
  );
  assert.deepEqual(
    await f.security.requestRecovery({ email: "absent-recovery@example.test" }),
    {},
  );
  assert.deepEqual(
    await f.security.requestRecovery({ email: f.alice.email }),
    {},
  );
  assert.equal(f.sends, sends);
  const queued = (await f.db.read("mail_outbox")).filter(
    ({ id }) => !previous.has(id),
  );
  assert.equal(queued.length, 2);
  assert.deepEqual(queued.map(({ purpose }) => purpose).sort(), [
    "password-reset",
    "recovery-backup",
  ]);
  assert.ok(queued.every(({ state }) => state === "queued"));
  const result = await f.mail.retryPending();
  assert.equal(result.failed, 2);
  assert.equal(f.sends, sends + 2);
  const final = (await f.db.read("mail_outbox")).filter(
    ({ id }) => !previous.has(id),
  );
  assert.ok(
    final.every(
      ({ state, last_error_code }) =>
        state === "failed" && last_error_code === "TransportRejected",
    ),
  );
});

test("password reset accepts a verified binding when the account verification flag is absent", async (t) => {
  const f = await fixture(t);
  const current = await f.accounts.get(f.alice.did);
  const { emailVerified: _flag, ...withoutFlag } = current;
  await f.accounts.save(withoutFlag);
  assert.equal((await f.accounts.get(f.alice.did)).emailVerified, undefined);
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: f.alice.email }),
    {},
  );
  const token = await f.token(f.alice.email);
  assert.equal(typeof token, "string");
  await f.security.resetPassword({
    token,
    password: "verified account password",
  });
  assert.equal(
    await f.legacy.verifyPassword(f.alice.did, "verified account password"),
    true,
  );
  await f.accounts.save({
    ...(await f.accounts.get(f.alice.did)),
    emailVerified: false,
  });
  const before = (await f.db.read("mail_outbox")).length;
  assert.deepEqual(
    await f.security.requestPasswordReset({ email: f.alice.email }),
    {},
  );
  assert.equal((await f.db.read("mail_outbox")).length, before);
});

test("releaseEmail, releaseHandle, and backup email operations normalize mixed-case and whitespace inputs", async (t) => {
  const f = await fixture(t);
  const authority = createAccountAuthority({ db: f.db, accounts: f.accounts });
  await authority.addBackupEmail(f.alice.did, " Backup@Example.TEST ");
  assert.deepEqual(await authority.backupOwner("backup@example.test"), {
    did: f.alice.did,
  });
  await authority.removeBackupEmail(f.alice.did, "backup@example.test ");
  assert.equal(await authority.backupOwner("backup@example.test"), undefined);
  assert.deepEqual(
    await f.accounts.storage.listEmailClaims("backup@example.test"),
    [],
  );

  await f.accounts.storage.releaseEmail(
    ` ${f.alice.email.toUpperCase()} `,
    f.alice.did,
    "primary",
  );
  assert.deepEqual(await f.accounts.storage.listEmailClaims(f.alice.email), []);

  await f.accounts.storage.releaseHandle(
    ` ${f.alice.handle.toUpperCase()} `,
    f.alice.did,
  );
  assert.equal(await f.accounts.storage.getHandleClaim(f.alice.handle), null);
});

test("consumeCode fails closed on mismatched stored hash length", async (t) => {
  const f = await fixture(t);
  const challenges = await createProtocolChallenges({
    db: f.db,
    config: { betterAuthSecret: "0".repeat(64) },
    accounts: {
      storage: f.accounts.storage,
      get: (d) => f.accounts.storage.getByDid(d),
    },
    plcMail: null,
  });
  await f.db.set("entryway:challenges", "plc-operation:sub1", {
    hash: "deadbeef",
    attempts: 0,
    expiresAt: Date.now() + 60_000,
    did: f.alice.did,
    version: 0,
  });
  assert.equal(
    await challenges.consumeCode("plc-operation", "sub1", "12345678"),
    false,
  );
  // The failed attempt is committed, proving the comparison was reached.
  assert.equal(
    (await f.db.get("entryway:challenges", "plc-operation:sub1")).attempts,
    1,
  );
});

test("consumeCode rejects a non-string code and counts the attempt", async (t) => {
  const f = await fixture(t);
  const challenges = await createProtocolChallenges({
    db: f.db,
    config: { betterAuthSecret: "0".repeat(64) },
    accounts: {
      storage: f.accounts.storage,
      get: (d) => f.accounts.storage.getByDid(d),
    },
    plcMail: null,
  });
  await f.db.set("entryway:challenges", "plc-operation:sub1", {
    hash: "ab".repeat(32),
    attempts: 0,
    expiresAt: Date.now() + 60_000,
    did: f.alice.did,
    version: 0,
  });
  // A JSON token such as {"toString":1} has no string form.
  const code = JSON.parse('{"toString":1}');
  assert.equal(
    await challenges.consumeCode("plc-operation", "sub1", code),
    false,
  );
  assert.equal(
    (await f.db.get("entryway:challenges", "plc-operation:sub1")).attempts,
    1,
  );
});

test("consumeChallenge fails closed on mismatched stored hash length", async (t) => {
  const f = await fixture(t);
  await f.db.set("security:challenges", "sec-chal-1", {
    id: "sec-chal-1",
    purpose: "email-verify",
    hash: "deadbeef",
    attempts: 0,
    expiresAt: Date.now() + 60_000,
    did: f.alice.did,
    email: f.alice.email,
    version: 0,
  });
  const authority = createAccountAuthority({ db: f.db, accounts: f.accounts });
  await assert.rejects(
    () =>
      authority.consumeChallenge({
        id: "sec-chal-1",
        purpose: "email-verify",
        hash: "00".repeat(32),
        expected: { did: f.alice.did },
        malformed: false,
      }),
    { error: "InvalidToken" },
  );
  // The failed attempt is committed, proving the comparison was reached.
  assert.equal(
    (await f.db.get("security:challenges", "sec-chal-1")).attempts,
    1,
  );
});

const rawScrypt = promisify(scrypt);
async function makeAtprotoScryptHash(
  password,
  saltHex = randomBytes(16).toString("hex"),
) {
  const key = await rawScrypt(password, saltHex, 64, { N: 16384, r: 8, p: 1 });
  return `${saltHex}:${key.toString("hex")}`;
}

async function seedUnconfirmedImportedAccount(
  f,
  { did, email, handle, password, appPassword },
) {
  const row = {
    ...f.alice,
    did,
    email,
    handle,
    emailVerified: false,
    importedFromHost: true,
  };
  await f.insertPlaced(row);
  await f.db.set("legacy:passwords", did, {
    hash: await makeAtprotoScryptHash(password),
    format: ATPROTO_SCRYPT_FORMAT,
    revision: `rev-${randomBytes(8).toString("hex")}`,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  if (appPassword) {
    await f.db.set("legacy:apps", `atproto-app:${did}:imported`, {
      id: `app-${randomBytes(8).toString("hex")}`,
      did,
      name: appPassword.name,
      createdAt: "2026-01-01T00:00:00.000Z",
      privileged: Boolean(appPassword.privileged),
      format: ATPROTO_APP_SCRYPT_FORMAT,
      hash: await makeAtprotoScryptHash(
        appPassword.password,
        expectedAtprotoAppSalt(did),
      ),
    });
  }
  return row;
}

test("unbound imported account with emailVerified: false and atproto-scrypt-v1 self-confirms email and binds account_bindings (Path A)", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const password = "imported-unconfirmed-pw";
  const unconfirmed = await seedUnconfirmedImportedAccount(f, {
    did: "did:plc:patha1111111111111111111",
    email: "patha-unconfirmed@example.com",
    handle: "patha.entryway.atmosbox.test",
    password,
  });

  assert.equal(
    await f.accounts.storage.getVerifiedBinding(unconfirmed.did),
    null,
  );
  const session = await f.legacy.createSession({
    identifier: unconfirmed.handle,
    password,
  });
  assert.equal(session.emailConfirmed, false);

  const upgraded = await f.db.get("legacy:passwords", unconfirmed.did);
  assert.equal(upgraded.format, undefined);
  assert.ok(upgraded.upgradedAt instanceof Date);

  const legacyActor = {
    did: unconfirmed.did,
    kind: "legacy",
    scope: LEGACY_SCOPES.access,
    authenticatedAt: new Date(),
  };
  await f.security.requestEmailConfirmation(legacyActor);
  const confirmToken = await f.token(unconfirmed.email);
  await f.security.confirmEmail(legacyActor, {
    email: unconfirmed.email,
    token: confirmToken,
  });

  const saved = await f.accounts.get(unconfirmed.did);
  assert.equal(saved.emailVerified, true);
  const binding = await f.accounts.storage.getVerifiedBinding(unconfirmed.did);
  assert.ok(binding);
  assert.equal(binding.did, unconfirmed.did);
  assert.equal(binding.email, unconfirmed.email);
  const userRow = await query(
    f.db,
    'SELECT * FROM "user" WHERE id=?',
    [binding.userId],
    "get",
  );
  assert.equal(userRow.email, unconfirmed.email);
  assert.equal(userRow.emailVerified, f.db.backend === "sqlite" ? 1 : true);

  const browserLogin = await f.signIn(unconfirmed.email);
  assert.equal(browserLogin.user.id, binding.userId);
});

const APP_PASSWORD = "abcd-ef23-gh45-jk67";

// A separate unbound account per name, with the main password `${name}-password`.
const seedNamedUnconfirmed = (f, name, options = {}) =>
  seedUnconfirmedImportedAccount(f, {
    did: `did:plc:${name.padEnd(24, "x")}`,
    email: `${name}@example.com`,
    handle: `${name}.entryway.atmosbox.test`,
    password: `${name}-password`,
    ...options,
  });

// The console signs in by a code sent to the address on file, which marks the
// address confirmed; these tests need it unconfirmed again.
const markUnconfirmed = async (f, did) =>
  f.accounts.save({ ...(await f.accounts.get(did)), emailVerified: false });

// Starts the change from one browser; completing it needs the mailed code.
const setEmail = async (f, input, { deviceId = "browser-a" } = {}) => {
  const { challengeId } = await f.security.startSetEmail({
    deviceId,
    ...input,
  });
  const token = await f.token(input.email);
  assert.equal(token.split(".")[0], challengeId);
  return {
    challengeId,
    complete: (device = deviceId) =>
      f.security.completeSetEmail({ token, deviceId: device }),
  };
};

const mainPasswordActor = (did) => ({
  did,
  kind: "legacy",
  scope: LEGACY_SCOPES.access,
  authenticatedAt: new Date(),
});

test("the main password sets an unconfirmed account's email, ends its sessions and binds the login", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "pathb", {
    appPassword: { name: "imported-app", password: APP_PASSWORD },
  });
  const fixedEmail = "fixed-direct@example.com";
  const session = await f.legacy.createSession({
    identifier: account.handle,
    password: "pathb-password",
  });
  const appSession = await f.legacy.createSession({
    identifier: account.handle,
    password: APP_PASSWORD,
  });
  assert.equal(session.emailConfirmed, false);

  const { complete } = await setEmail(f, {
    identifier: account.handle,
    password: "pathb-password",
    email: fixedEmail,
  });
  // Nothing changes, and nothing is sent to the old address, before the code.
  assert.equal(await f.db.get("outbox", account.email), null);
  assert.equal((await f.accounts.get(account.did)).email, account.email);
  assert.deepEqual(await f.accounts.storage.listEmailClaims(fixedEmail), []);

  assert.deepEqual(await complete(), { email: fixedEmail, changed: true });

  const updated = await f.accounts.get(account.did);
  assert.equal(updated.email, fixedEmail);
  assert.equal(updated.emailVerified, true);
  const binding = await f.accounts.storage.getVerifiedBinding(account.did);
  assert.ok(binding);
  assert.equal(binding.email, fixedEmail);
  const userRow = await query(
    f.db,
    'SELECT * FROM "user" WHERE id=?',
    [binding.userId],
    "get",
  );
  assert.equal(userRow.email, fixedEmail);
  assert.equal(userRow.emailVerified, f.db.backend === "sqlite" ? 1 : true);
  assert.deepEqual(await f.accounts.storage.listEmailClaims(account.email), []);
  assert.deepEqual(await f.accounts.storage.listEmailClaims(fixedEmail), [
    { did: account.did, purpose: "primary" },
  ]);
  assert.equal(await f.db.get("outbox", account.email), null);

  for (const { refreshJwt } of [session, appSession])
    await assert.rejects(f.legacy.refreshSession(refreshJwt), {
      error: "ExpiredToken",
    });
  await assert.rejects(f.legacy.authenticate(account.handle, APP_PASSWORD), {
    status: 401,
  });
  assert.ok(
    (await f.legacy.authenticate(account.handle, "pathb-password"))
      .passwordRevision,
  );
  assert.equal((await f.signIn(fixedEmail)).user.id, binding.userId);
});

test("setting an unconfirmed email refuses anything but the main password with one answer", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "oneanswer", {
    appPassword: { name: "imported-app", password: APP_PASSWORD },
  });
  const refusal = (input) =>
    f.security
      .startSetEmail({
        deviceId: "browser-a",
        email: "new@example.com",
        ...input,
      })
      .then(
        () => assert.fail("accepted"),
        ({ status, error, message }) => ({ status, error, message }),
      );
  const wrong = await refusal({
    identifier: account.handle,
    password: "wrong-password",
  });
  assert.equal(wrong.status, 401);
  for (const input of [
    { identifier: account.handle, password: APP_PASSWORD },
    {
      identifier: "nobody.entryway.atmosbox.test",
      password: "oneanswer-password",
    },
  ])
    assert.deepEqual(await refusal(input), wrong);
  // With no main password to compare, an app password must still not pass.
  const passwordless = await seedNamedUnconfirmed(f, "nopassword", {
    appPassword: { name: "imported-app", password: APP_PASSWORD },
  });
  await f.db.delete("legacy:passwords", passwordless.did);
  assert.deepEqual(
    await refusal({ identifier: passwordless.handle, password: APP_PASSWORD }),
    wrong,
  );
  await assert.rejects(
    f.security.startSetEmail({
      identifier: account.email,
      password: "oneanswer-password",
      email: "new@example.com",
      deviceId: "browser-a",
    }),
    { status: 400, error: "InvalidRequest" },
  );
  assert.equal(f.sends, 0);
});

test("setting an unconfirmed email shares the sign-in attempt limit", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "attemptlimit");
  const input = {
    identifier: account.handle,
    password: "attemptlimit-password",
    email: "new@example.com",
    deviceId: "browser-a",
  };
  for (let attempt = 0; attempt < 10; attempt += 1)
    await assert.rejects(
      f.security.startSetEmail({ ...input, password: "wrong-password" }),
      { status: 401 },
    );
  const limited = { status: 429, error: "RateLimitExceeded" };
  await assert.rejects(f.security.startSetEmail(input), limited);
  await assert.rejects(
    f.legacy.createSession({
      identifier: account.did,
      password: input.password,
    }),
    limited,
  );
  assert.equal(f.sends, 0);
});

test("the code works once, in the browser that asked, while the email is still unconfirmed", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const start = async (name, email = `${name}-new@example.com`) => {
    const account = await seedNamedUnconfirmed(f, name);
    const started = await setEmail(f, {
      identifier: account.handle,
      password: `${name}-password`,
      email,
    });
    return { account, email, ...started };
  };

  const once = await start("codeonce");
  await assert.rejects(once.complete("browser-b"), { error: "InvalidToken" });
  assert.equal(
    (await f.db.get("security:challenges", once.challengeId)).attempts,
    0,
  );
  assert.equal(
    (await f.accounts.get(once.account.did)).email,
    once.account.email,
  );
  assert.deepEqual(await once.complete(), { email: once.email, changed: true });
  await assert.rejects(once.complete(), { error: "InvalidToken" });

  const confirmed = await start("codeconfirmed");
  const actor = mainPasswordActor(confirmed.account.did);
  await f.security.requestEmailConfirmation(actor);
  await f.security.confirmEmail(actor, {
    email: confirmed.account.email,
    token: await f.token(confirmed.account.email),
  });
  await assert.rejects(confirmed.complete(), {
    status: 409,
    error: "EmailConfirmed",
  });
  assert.equal(
    (await f.accounts.get(confirmed.account.did)).email,
    confirmed.account.email,
  );

  const revoked = await start("coderevoked");
  await f.security.revokeAccount(revoked.account.did);
  await assert.rejects(revoked.complete(), { error: "InvalidToken" });
  assert.equal(
    (await f.accounts.get(revoked.account.did)).email,
    revoked.account.email,
  );
});

test("a password changed after it was verified is refused and sends no mail", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "changedmid");
  const authenticate = f.legacy.authenticate;
  f.legacy.authenticate = async (...args) => {
    const result = await authenticate(...args);
    await f.legacy.setPassword(account.did, "a-newer-main-password");
    return result;
  };
  await assert.rejects(
    f.security.startSetEmail({
      identifier: account.handle,
      password: "changedmid-password",
      email: "changedmid-new@example.com",
      deviceId: "browser-a",
    }),
    { status: 401, error: "AuthenticationRequired" },
  );
  assert.equal(f.sends, 0);
});

test("confirming or taking down the account mid-flight refuses setting the email", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const confirmedMid = await seedNamedUnconfirmed(f, "confirmedmid");
  const authenticate = f.legacy.authenticate;
  f.legacy.authenticate = async (...args) => {
    const result = await authenticate(...args);
    await f.accounts.save({
      ...(await f.accounts.get(confirmedMid.did)),
      emailVerified: true,
    });
    return result;
  };
  await assert.rejects(
    f.security.startSetEmail({
      identifier: confirmedMid.handle,
      password: "confirmedmid-password",
      email: "confirmedmid-new@example.com",
      deviceId: "browser-a",
    }),
    { status: 409, error: "EmailConfirmed" },
  );
  assert.equal(f.sends, 0);
  f.legacy.authenticate = authenticate;

  const takenDownMid = await seedNamedUnconfirmed(f, "takendownmid");
  const { complete } = await setEmail(f, {
    identifier: takenDownMid.handle,
    password: "takendownmid-password",
    email: "takendownmid-new@example.com",
  });
  await f.accounts.storage.setTakedown(takenDownMid.did, "case-mid", false);
  await assert.rejects(complete(), { status: 401, error: "AccountTakedown" });
  assert.equal(
    (await f.accounts.get(takenDownMid.did)).email,
    takenDownMid.email,
  );
});

test("the main password confirms the address on file without ending sessions", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "onfile");
  const session = await f.legacy.createSession({
    identifier: account.handle,
    password: "onfile-password",
  });
  const { complete } = await setEmail(f, {
    identifier: account.handle,
    password: "onfile-password",
    email: account.email,
  });
  assert.deepEqual(await complete(), { email: account.email, changed: false });
  assert.equal((await f.accounts.get(account.did)).emailVerified, true);
  const binding = await f.accounts.storage.getVerifiedBinding(account.did);
  assert.equal(binding?.email, account.email);
  assert.ok((await f.legacy.refreshSession(session.refreshJwt)).accessJwt);
  assert.equal((await f.signIn(account.email)).user.id, binding.userId);
});

test("setting an email refuses confirmed, taken-down and busy accounts and addresses in use", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const refuse = async (name, expected, email = `${name}-new@example.com`) => {
    const account = await seedNamedUnconfirmed(f, name);
    return {
      account,
      check: async () => {
        await assert.rejects(
          f.security.startSetEmail({
            identifier: account.handle,
            password: `${name}-password`,
            email,
            deviceId: "browser-a",
          }),
          expected,
        );
      },
    };
  };
  const confirmed = await refuse("refconfirmed", {
    status: 409,
    error: "EmailConfirmed",
  });
  await f.accounts.save({
    ...(await f.accounts.get(confirmed.account.did)),
    emailVerified: true,
  });
  const takenDown = await refuse("reftakendown", {
    status: 401,
    error: "AccountTakedown",
  });
  await f.accounts.storage.setTakedown(takenDown.account.did, "case-1", false);
  const used = await refuse(
    "refused",
    { status: 409, error: "EmailNotAvailable" },
    f.bob.email,
  );
  const busy = await refuse("refbusy", {
    status: 409,
    error: "OperationPending",
  });
  await createOperationOwnershipStore(f.db).acquire({
    resource: busy.account.did,
    kind: "external-migration",
    requestDigest: "c".repeat(64),
    workerId: "another-worker",
    leaseMs: 120_000,
  });
  for (const { check } of [confirmed, takenDown, used, busy]) await check();
  assert.equal(f.sends, 0);
});

test("a deactivated account can set its email and stays deactivated", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const account = await seedNamedUnconfirmed(f, "deactivated");
  await f.accounts.save({ ...account, status: "deactivated" });
  const { complete } = await setEmail(f, {
    identifier: account.handle,
    password: "deactivated-password",
    email: "deactivated-new@example.com",
  });
  assert.deepEqual(await complete(), {
    email: "deactivated-new@example.com",
    changed: true,
  });
  const updated = await f.accounts.get(account.did);
  assert.equal(updated.email, "deactivated-new@example.com");
  assert.equal(updated.status, "deactivated");
});

test("no token changes an unconfirmed email, while the console and a mailed confirmation still work", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const serviceActors = (did) => [
    { did, kind: "legacy", service: true, authenticatedAt: new Date() },
    {
      did,
      kind: "legacy",
      service: true,
      retainedSource: "did:key:zQ3shretainedSourceKey",
      authenticatedAt: new Date(),
    },
  ];
  const refused = { status: 400, error: "InvalidRequest" };

  // The console signs in by a code sent to the address on file, which proves
  // it, so its change needs only the old-email code that reaches the user.
  const bound = await seedNamedUnconfirmed(f, "svcbound");
  const consoleActor = (await f.signIn(bound.email)).actor;
  await markUnconfirmed(f, bound.did);
  assert.deepEqual(await f.security.requestEmailUpdate(consoleActor), {
    tokenRequired: true,
  });
  await f.security.updateEmail(consoleActor, {
    email: "svc-console-fixed@example.com",
    token: await f.token(bound.email),
  });
  await f.security.confirmEmail(consoleActor, {
    email: "svc-console-fixed@example.com",
    token: await f.token("svc-console-fixed@example.com"),
  });
  assert.equal(
    (await f.accounts.get(bound.did)).email,
    "svc-console-fixed@example.com",
  );

  const unbound = await seedNamedUnconfirmed(f, "svcunbound");
  for (const actor of [
    mainPasswordActor(unbound.did),
    ...serviceActors(unbound.did),
  ]) {
    await assert.rejects(f.security.requestEmailUpdate(actor), refused);
    for (const token of [undefined, "challenge.00000000"])
      await assert.rejects(
        f.security.updateEmail(actor, {
          email: "svc-host-chosen@example.com",
          token,
        }),
        refused,
      );
  }
  assert.equal(
    (await f.security.summary(serviceActors(unbound.did)[0])).pendingEmail,
    null,
  );
  assert.equal(await f.db.get("outbox", "svc-host-chosen@example.com"), null);

  // A change started before the upgrade, from a session that could, is not
  // completed by a token while the current address is unconfirmed.
  const pending = await seedNamedUnconfirmed(f, "svcpending");
  const pendingConsole = (await f.signIn(pending.email)).actor;
  await markUnconfirmed(f, pending.did);
  await f.security.requestEmailUpdate(pendingConsole);
  await f.security.updateEmail(pendingConsole, {
    email: "svc-pending-new@example.com",
    token: await f.token(pending.email),
  });
  await markUnconfirmed(f, pending.did);
  const pendingToken = await f.token("svc-pending-new@example.com");
  for (const actor of [
    mainPasswordActor(pending.did),
    ...serviceActors(pending.did),
  ])
    await assert.rejects(
      f.security.confirmEmail(actor, {
        email: "svc-pending-new@example.com",
        token: pendingToken,
      }),
      refused,
    );
  assert.equal((await f.accounts.get(pending.did)).email, pending.email);
  await f.security.confirmEmail(pendingConsole, {
    email: "svc-pending-new@example.com",
    token: pendingToken,
  });
  assert.equal(
    (await f.accounts.get(pending.did)).email,
    "svc-pending-new@example.com",
  );

  // Confirming the address on file with a code mailed to it stays possible
  // through a PDS or main-password session even while a pending email change
  // exists, and ends the unconfirmed state.
  for (const { name, actorFor } of [
    { name: "svcpendingconfirm", actorFor: (did) => serviceActors(did)[0] },
    { name: "legacyconfirm", actorFor: (did) => mainPasswordActor(did) },
  ]) {
    const pendingConfirm = await seedNamedUnconfirmed(f, name);
    const consoleActor = (await f.signIn(pendingConfirm.email)).actor;
    await markUnconfirmed(f, pendingConfirm.did);
    await f.security.requestEmailUpdate(consoleActor);
    await f.security.updateEmail(consoleActor, {
      email: `${name}-new@example.com`,
      token: await f.token(pendingConfirm.email),
    });
    await markUnconfirmed(f, pendingConfirm.did);
    const actor = actorFor(pendingConfirm.did);
    await f.security.requestEmailConfirmation(actor);
    await f.security.confirmEmail(actor, {
      email: pendingConfirm.email,
      token: await f.token(pendingConfirm.email),
    });
    assert.equal(
      (await f.accounts.get(pendingConfirm.did)).emailVerified,
      true,
    );
  }

  const [service] = serviceActors(unbound.did);
  await f.security.requestEmailConfirmation(service);
  await f.security.confirmEmail(service, {
    email: unbound.email,
    token: await f.token(unbound.email),
  });
  assert.equal((await f.accounts.get(unbound.did)).emailVerified, true);
  assert.deepEqual(await f.security.requestEmailUpdate(service), {
    tokenRequired: true,
  });
});

test("app passwords get InsufficientScope and other tokens get 400 on an unconfirmed account; confirmed accounts and the console still need the old-email code", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const unconfirmed = await seedNamedUnconfirmed(f, "guardunconfirmed");
  await f.accounts.save({ ...f.alice, emailVerified: true });

  // Bound account whose accounts.data.emailVerified is false (trustUnconfirmedEmails: true state).
  const boundUnconfirmed = await seedNamedUnconfirmed(f, "guardbound");
  const boundLogin = await f.signIn(boundUnconfirmed.email);
  await markUnconfirmed(f, boundUnconfirmed.did);

  // App-password sessions are strictly refused with 403 InsufficientScope.
  for (const scope of [LEGACY_SCOPES.app, LEGACY_SCOPES.privilegedApp]) {
    const appActor = {
      did: unconfirmed.did,
      kind: "legacy",
      scope,
      authenticatedAt: new Date(),
    };
    await assert.rejects(f.security.requestEmailUpdate(appActor), {
      status: 403,
      error: "InsufficientScope",
    });
    await assert.rejects(
      f.security.updateEmail(appActor, { email: "blocked-app@example.com" }),
      { status: 403, error: "InsufficientScope" },
    );
  }
  assert.equal(await f.db.get("outbox", unconfirmed.email), null);

  // Confirmed accounts still require old-email token even for main-password or service actors.
  for (const confirmedActor of [
    {
      did: f.alice.did,
      kind: "legacy",
      scope: LEGACY_SCOPES.access,
      authenticatedAt: new Date(),
    },
    {
      did: f.alice.did,
      kind: "legacy",
      service: true,
      authenticatedAt: new Date(),
    },
  ]) {
    assert.deepEqual(await f.security.requestEmailUpdate(confirmedActor), {
      tokenRequired: true,
    });
    await assert.rejects(
      f.security.updateEmail(confirmedActor, {
        email: "blocked-confirmed@example.com",
      }),
      { status: 400, error: "TokenRequired" },
    );
  }

  // Only the console, which signed in by a code to that address, keeps the old-email code.
  assert.deepEqual(await f.security.requestEmailUpdate(boundLogin.actor), {
    tokenRequired: true,
  });
  await assert.rejects(
    f.security.updateEmail(boundLogin.actor, {
      email: "blocked-console@example.com",
    }),
    { status: 400, error: "TokenRequired" },
  );
  // Every other actor on an unconfirmed account is sent to the main-password page.
  for (const otherActor of [
    { did: unconfirmed.did, kind: "oauth", authenticatedAt: new Date() },
    { did: unconfirmed.did, kind: "legacy", authenticatedAt: new Date() },
  ]) {
    await assert.rejects(f.security.requestEmailUpdate(otherActor), {
      status: 400,
      error: "InvalidRequest",
    });
    await assert.rejects(
      f.security.updateEmail(otherActor, {
        email: "blocked-other@example.com",
      }),
      { status: 400, error: "InvalidRequest" },
    );
  }
  assert.equal(await f.db.get("outbox", unconfirmed.email), null);
});

test("HTTP createProtocolRouting + mountAccountSettingsXrpc sends an unconfirmed email's change to the main-password page and enforces scope/confirmed guards", async (t) => {
  const f = await fixture(t, { initialLogin: false });
  const keypairs = new Map();
  const docs = new Map();

  async function createPlcAccount({
    email,
    handle,
    emailVerified,
    password,
    appPassword,
  }) {
    const keypair = await Secp256k1Keypair.create();
    const { did, op } = await plc.createOp({
      signingKey: keypair.did(),
      rotationKeys: [keypair.did()],
      handle,
      pds: f.hosts[0].url,
      signer: keypair,
    });
    keypairs.set(did, keypair);
    docs.set(did, plc.formatDidDoc({ did, ...op }));
    await f.insertPlaced({
      ...f.alice,
      did,
      email,
      handle,
      emailVerified,
      importedFromHost: true,
    });
    await f.db.set("legacy:passwords", did, {
      hash: await makeAtprotoScryptHash(password),
      format: ATPROTO_SCRYPT_FORMAT,
      revision: `rev-${randomBytes(8).toString("hex")}`,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    if (appPassword) {
      await f.db.set("legacy:apps", `atproto-app:${did}:http`, {
        id: `app-${randomBytes(8).toString("hex")}`,
        did,
        name: "http-app",
        createdAt: "2026-01-01T00:00:00.000Z",
        privileged: false,
        format: ATPROTO_APP_SCRYPT_FORMAT,
        hash: await makeAtprotoScryptHash(
          appPassword,
          expectedAtprotoAppSalt(did),
        ),
      });
    }
    return did;
  }

  f.accounts.plcClient = {
    async getDocument(did) {
      return docs.get(did) ?? { id: did };
    },
  };

  const directDid = await createPlcAccount({
    email: "http-typo-direct@example.com",
    handle: "http-direct.entryway.atmosbox.test",
    emailVerified: false,
    password: "http-direct-password",
    appPassword: "abcd-ef23-gh45-jk67",
  });
  const serviceDid = await createPlcAccount({
    email: "http-typo-service@example.com",
    handle: "http-service.entryway.atmosbox.test",
    emailVerified: false,
    password: "http-service-password",
  });
  const confirmedDid = await createPlcAccount({
    email: "http-confirmed@example.com",
    handle: "http-confirmed.entryway.atmosbox.test",
    emailVerified: true,
    password: "http-confirmed-password",
  });

  const app = express();
  app.use(express.json({ limit: "64kb" }));
  const routing = await createProtocolRouting({
    app,
    db: f.db,
    config: f.config,
    accounts: f.accounts,
    accountAccess: createAccountAccess(f.accounts.storage),
    oauth: f.oauth,
    legacy: f.legacy,
  });
  mountAccountSettingsXrpc({
    accounts: f.accounts,
    security: f.security,
    protocolOperations: { checkAccountStatus: async () => ({}) },
    config: f.config,
    ...routing,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires 4 args.
  app.use((error, _req, res, _next) => {
    const status = Number(error?.status ?? 500);
    res.status(status).json({
      error: error?.error ?? error?.code ?? "InternalServerError",
      message: error?.message ?? "Internal error",
    });
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function postXrpc(method, token, body = {}) {
    const res = await fetch(`${origin}/xrpc/com.atproto.${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }

  // 1. App-password accessJwt is rejected with 403 InsufficientScope.
  const appSession = await f.legacy.createSession({
    identifier: directDid,
    password: "abcd-ef23-gh45-jk67",
  });
  assert.deepEqual(
    await postXrpc("server.requestEmailUpdate", appSession.accessJwt),
    {
      status: 403,
      json: {
        error: "InsufficientScope",
        message: "A main-password session is required",
      },
    },
  );
  assert.deepEqual(
    await postXrpc("server.updateEmail", appSession.accessJwt, {
      email: "app-blocked@example.com",
    }),
    {
      status: 403,
      json: {
        error: "InsufficientScope",
        message: "A main-password session is required",
      },
    },
  );

  // 2. Neither a main-password accessJwt nor a PDS-proxied service JWT changes
  // the unconfirmed address; both are sent to the page, with or without a code.
  const mustUseForm = {
    status: 400,
    json: {
      error: "InvalidRequest",
      message:
        "This account's email was never confirmed, so an app cannot change it. Set it with your main password at https://entryway.atmosbox.test/recover/email",
    },
  };
  const directSession = await f.legacy.createSession({
    identifier: directDid,
    password: "http-direct-password",
  });
  assert.deepEqual(
    await postXrpc("server.requestEmailUpdate", directSession.accessJwt),
    mustUseForm,
  );
  for (const token of [undefined, "challenge.00000000"])
    assert.deepEqual(
      await postXrpc("server.updateEmail", directSession.accessJwt, {
        email: "http-fixed-direct@example.com",
        token,
      }),
      mustUseForm,
    );
  assert.equal(await f.db.get("outbox", "http-typo-direct@example.com"), null);
  assert.equal(await f.db.get("outbox", "http-fixed-direct@example.com"), null);
  assert.equal(
    (await f.accounts.get(directDid)).email,
    "http-typo-direct@example.com",
  );
  assert.equal((await f.accounts.get(directDid)).emailVerified, false);

  // 3. A PDS-proxied service JWT cannot change the unconfirmed address.
  const serviceToken = (method) =>
    createServiceJwt({
      iss: serviceDid,
      aud: f.config.serviceDid,
      lxm: `com.atproto.${method}`,
      keypair: keypairs.get(serviceDid),
    });
  assert.deepEqual(
    await postXrpc(
      "server.requestEmailUpdate",
      await serviceToken("server.requestEmailUpdate"),
    ),
    mustUseForm,
  );
  assert.deepEqual(
    await postXrpc(
      "server.updateEmail",
      await serviceToken("server.updateEmail"),
      { email: "http-host-chosen@example.com" },
    ),
    mustUseForm,
  );
  assert.equal(await f.db.get("outbox", "http-host-chosen@example.com"), null);
  assert.equal(
    (await f.accounts.get(serviceDid)).email,
    "http-typo-service@example.com",
  );
  // Confirming the address on file with its mailed code stays possible.
  assert.deepEqual(
    await postXrpc(
      "server.requestEmailConfirmation",
      await serviceToken("server.requestEmailConfirmation"),
    ),
    { status: 200, json: {} },
  );
  assert.equal(
    (
      await postXrpc(
        "server.confirmEmail",
        await serviceToken("server.confirmEmail"),
        {
          email: "http-typo-service@example.com",
          token: await f.token("http-typo-service@example.com"),
        },
      )
    ).status,
    200,
  );
  assert.equal((await f.accounts.get(serviceDid)).emailVerified, true);

  // 4. Confirmed account still gets tokenRequired: true and 400 TokenRequired without token.
  const confirmedSession = await f.legacy.createSession({
    identifier: confirmedDid,
    password: "http-confirmed-password",
  });
  assert.deepEqual(
    await postXrpc("server.requestEmailUpdate", confirmedSession.accessJwt),
    { status: 200, json: { tokenRequired: true } },
  );
  const missingTokenRes = await postXrpc(
    "server.updateEmail",
    confirmedSession.accessJwt,
    { email: "confirmed-change@example.com" },
  );
  assert.equal(missingTokenRes.status, 400);
  assert.equal(missingTokenRes.json.error, "TokenRequired");

  // 5. No credential schedules a deletion through deactivation.
  const deleteAfter = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const confirmedServiceToken = await createServiceJwt({
    iss: confirmedDid,
    aud: f.config.serviceDid,
    lxm: "com.atproto.server.deactivateAccount",
    keypair: keypairs.get(confirmedDid),
  });
  const refused = {
    status: 400,
    json: {
      error: "InvalidRequest",
      message: `Deletion is scheduled in account settings, with a code sent by email. Sign in at ${new URL("/account", f.config.issuer).href} and open Account, then "Account status and deletion". To deactivate only, leave out deleteAfter`,
    },
  };
  for (const token of [confirmedServiceToken, confirmedSession.accessJwt])
    assert.deepEqual(
      await postXrpc("server.deactivateAccount", token, { deleteAfter }),
      refused,
    );
  assert.equal((await f.accounts.get(confirmedDid)).status, "active");
});

test("reversing a takedown does not revive a session or token from before it", async (t) => {
  const f = await fixture(t);
  const password = "password before takedown";
  await f.legacy.setPassword(f.alice.did, password);
  const legacySession = await f.legacy.createSession({
    identifier: f.alice.did,
    password,
  });
  await createApprovedOAuthToken(
    f.oauth.stores,
    "token-before",
    { did: f.alice.did },
    "refresh-before",
  );
  const browser = await f.signIn(f.alice.email);
  assert.ok(await f.legacy.verifyAccess(legacySession.accessJwt));
  assert.ok(await f.oauth.stores.readToken("token-before"));
  assert.ok(
    await f.oauth.requireSession({ headers: { cookie: browser.cookie } }),
  );

  // The PDS is a stand-in; the revocation under test is the real one.
  let pdsRef = null;
  const takedown = createAccountTakedown({
    db: f.db,
    storage: f.accounts.storage,
    get: (id) => f.accounts.get(id),
    pdsFor: async () => ({}),
    pds: {
      write: async (_pds, _did, ref) => {
        pdsRef = ref;
      },
      read: async () => pdsRef !== null,
    },
    serialized: (_did, perform) => perform(),
    assertNoMigration: async () => {},
    revokeAccount: (did) => f.security.revokeAccount(did),
    recordEvent: async () => {},
  });
  const actor = SHARED_PASSWORD_ACTOR;

  await takedown.set(f.alice.did, { actor, applied: true, ref: "case-1" });
  assert.equal(await f.oauth.stores.readToken("token-before"), null);
  await takedown.set(f.alice.did, { actor, applied: false });
  assert.equal((await f.accounts.get(f.alice.did)).takedownRef, undefined);

  // The account works again, but nothing issued before the takedown does.
  await assert.rejects(f.legacy.verifyAccess(legacySession.accessJwt), {
    error: "ExpiredToken",
  });
  await assert.rejects(f.legacy.refreshSession(legacySession.refreshJwt), {
    error: "ExpiredToken",
  });
  assert.equal(await f.oauth.stores.readToken("token-before"), null);
  assert.equal(
    await f.oauth.stores.findTokenByRefreshToken("refresh-before"),
    null,
  );
  assert.equal(
    await f.oauth.requireSession({ headers: { cookie: browser.cookie } }),
    null,
  );
  assert.ok(
    await f.legacy.createSession({ identifier: f.alice.did, password }),
  );
});

test("a taken-down account cannot be deleted, changed or recovered by backup email, but a password reset still works", async (t) => {
  const f = await fixture(t);
  await f.legacy.setPassword(f.alice.did, "password before takedown");
  await f.security.requestBackupEmail(f.actor, { email: "backup@example.com" });
  await f.security.confirmBackupEmail(f.actor, {
    email: "backup@example.com",
    token: await f.token("backup@example.com"),
  });
  // A deletion proof asked for before the takedown cannot finish after it.
  await f.security.requestAccountDelete(f.actor);
  const deletionToken = await f.token(f.alice.email);

  await f.accounts.storage.setTakedown(f.alice.did, "case-1", false);

  const refused = { status: 401, error: "AccountTakedown" };
  await assert.rejects(f.security.requestAccountDelete(f.actor), refused);
  await assert.rejects(
    f.security.deleteAccount({
      did: f.alice.did,
      token: deletionToken,
      password: "password before takedown",
    }),
    refused,
  );
  assert.equal((await f.accounts.get(f.alice.did)).status, "active");
  await assert.rejects(f.security.requestEmailUpdate(f.actor), refused);
  await assert.rejects(
    f.security.requestBackupEmail(f.actor, { email: "second@example.com" }),
    refused,
  );

  // Recovery by backup email answers like an unknown address and sends nothing.
  const mailBefore = await f.db.get("outbox", "backup@example.com");
  assert.deepEqual(
    await f.security.requestRecovery({ email: "backup@example.com" }),
    {},
  );
  assert.deepEqual(await f.db.get("outbox", "backup@example.com"), mailBefore);
  assert.equal(
    (await f.db.list("security:challenges")).filter(
      ({ value }) => value.purpose === "recovery-backup",
    ).length,
    0,
  );

  // As on the PDS, reset stays open so the user can still open the limited
  // takendown session, for example to export the repository.
  await f.security.requestPasswordReset({ email: f.alice.email });
  await f.security.resetPassword({
    token: await f.token(f.alice.email),
    password: "password chosen during takedown",
  });
  assert.equal(
    await f.legacy.verifyPassword(
      f.alice.did,
      "password chosen during takedown",
    ),
    true,
  );
});

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import express from "express";
import { exportJWK, generateKeyPair } from "jose";
import { fixture, alice } from "../support/account-fixture.mjs";
import { createApprovedOAuthToken } from "../support/approved-oauth-token.mjs";
import { createOAuth } from "../../dist/src/features/oauth-authorization/provider.mjs";
import { createAccountAccess } from "../../dist/src/accounts/account-access.mjs";
import { createAccountSecurity } from "../../dist/src/compose-account-security.mjs";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";

const PASSWORD = "the main password";

async function setup(t, reply) {
  const f = await fixture(t, reply);
  const { privateKey } = await generateKeyPair("ES256K", { extractable: true });
  const config = {
    ...f.config,
    issuer: "https://entryway.atmosbox.test",
    serviceDid: "did:web:entryway.atmosbox.test",
    jwtJwk: { ...(await exportJWK(privateKey)), alg: "ES256K" },
    betterAuthSecret: randomBytes(32).toString("hex"),
    dpopSecret: randomBytes(32).toString("hex"),
    clientUrl: "https://client.atmosbox.test",
  };
  const mails = [];
  const mail = createMailFeature({
    outbox: createMailOutbox(f.db),
    transport: { deliver: async (message) => mails.push(message) },
  });
  const accountAccess = createAccountAccess(f.accounts.storage);
  const oauth = await createOAuth({
    app: express(),
    db: f.db,
    config,
    accounts: f.accounts,
    accountAccess,
    mail,
  });
  const legacy = await createLegacy({ db: f.db, config, accounts: f.accounts });
  const security = await createAccountSecurity({
    db: f.db,
    config,
    accounts: f.accounts,
    accountAccess,
    oauth,
    legacy,
    mail,
  });
  const account = await f.accounts.create(alice);
  await legacy.setPassword(account.did, PASSWORD);
  const actor = { did: account.did, kind: "legacy" };
  const otp = (message) => /Use (\d{8}) to/.exec(message.text)[1];
  const statusCalls = () =>
    f.calls.filter(({ method }) => method.endsWith("updateSubjectStatus"));
  return {
    ...f,
    security,
    account,
    actor,
    mails,
    otp,
    statusCalls,
    legacy,
    oauth,
  };
}

const row = (s) => s.accounts.get(s.account.did);
const wrongCode = (code) => (code === "11111111" ? "22222222" : "11111111");

test("the date applies only after the code and the password", async (t) => {
  const s = await setup(t);
  const bob = await s.accounts.create({
    ...alice,
    email: "bob@example.com",
    handle: "bob.entryway.atmosbox.test",
  });
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 30,
  });
  const code = s.otp(s.mails[0]);
  const token = `${request.challengeId}.${code}`;
  assert.equal(s.mails.length, 1);
  assert.match(s.mails[0].text, /schedule the deletion/);
  const unchanged = async () => {
    const current = await row(s);
    assert.equal(current.status, "active");
    assert.equal(current.deleteAfter, undefined);
    assert.equal(s.statusCalls().length, 0);
  };
  await unchanged();

  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: "wrong" }),
    { error: "InvalidPassword" },
  );
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, {
      token: `${request.challengeId}.${wrongCode(code)}`,
      password: PASSWORD,
    }),
    { error: "InvalidToken" },
  );
  await assert.rejects(
    s.security.scheduleDeletion(
      { did: bob.did, kind: "legacy" },
      { token, password: PASSWORD },
    ),
    { error: "InvalidToken" },
  );
  await unchanged();

  const result = await s.security.scheduleDeletion(s.actor, {
    token,
    password: PASSWORD,
  });
  assert.equal(result.deleteAfter, request.deleteAfter);
  const current = await row(s);
  assert.equal(current.status, "deactivated");
  assert.equal(current.deleteAfter, request.deleteAfter);
  assert.equal(s.statusCalls().length, 1);

  // A used code never schedules again once the date was replaced or cleared.
  await s.accounts.setStatus(s.account.did, "active");
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
    { error: "InvalidToken" },
  );
  assert.equal((await row(s)).status, "active");
  assert.equal((await row(s)).deleteAfter, undefined);
});

test("codes for deleting now and later cannot be exchanged", async (t) => {
  const s = await setup(t);
  const later = await s.security.requestScheduledDeletion(s.actor, {
    days: 7,
  });
  const now = await s.security.requestAccountDeleteForBrowser(s.actor);
  const laterToken = `${later.challengeId}.${s.otp(s.mails[0])}`;
  const nowToken = `${now.challengeId}.${s.otp(s.mails[1])}`;

  await assert.rejects(
    s.security.deleteAccount({
      did: s.account.did,
      token: laterToken,
      password: PASSWORD,
    }),
    { error: "InvalidToken" },
  );
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, {
      token: nowToken,
      password: PASSWORD,
    }),
    { error: "InvalidToken" },
  );
  const current = await row(s);
  assert.equal(current.status, "active");
  assert.equal(current.deleteAfter, undefined);
});

test("only a new code or reactivation changes a confirmed date", async (t) => {
  const s = await setup(t);
  const schedule = async (days) => {
    const request = await s.security.requestScheduledDeletion(s.actor, {
      days,
    });
    return {
      request,
      enter: () =>
        s.security.scheduleDeletion(s.actor, {
          token: `${request.challengeId}.${s.otp(s.mails.at(-1))}`,
          password: PASSWORD,
        }),
    };
  };
  const first = await schedule(90);
  await first.enter();
  assert.equal((await row(s)).deleteAfter, first.request.deleteAfter);

  const replacement = await schedule(7);
  assert.equal((await row(s)).deleteAfter, first.request.deleteAfter);
  await s.accounts.setStatus(s.account.did, "deactivated");
  assert.equal((await row(s)).deleteAfter, first.request.deleteAfter);

  await replacement.enter();
  assert.equal((await row(s)).deleteAfter, replacement.request.deleteAfter);
  assert.notEqual(replacement.request.deleteAfter, first.request.deleteAfter);

  await s.accounts.setStatus(s.account.did, "active");
  assert.equal((await row(s)).deleteAfter, undefined);
});

test("an unfinished move or a takedown refuses it", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 30,
  });
  const token = `${request.challengeId}.${s.otp(s.mails[0])}`;
  const operation = `migrate:${s.account.did}`;
  await s.db.set("migration:operations", operation, { phase: "running" });

  await assert.rejects(
    s.security.requestScheduledDeletion(s.actor, { days: 30 }),
    { error: "MigrationPending" },
  );
  assert.equal(s.mails.length, 1);
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
    { error: "MigrationPending" },
  );
  assert.equal(
    (await s.db.get("security:challenges", request.challengeId)).consumedAt,
    undefined,
  );

  await s.db.delete("migration:operations", operation);
  await s.accounts.storage.setTakedown(s.account.did, "case-1", false);
  await s.security.revokeAccount(s.account.did);
  await assert.rejects(
    s.security.requestScheduledDeletion(s.actor, { days: 30 }),
    { error: "AccountTakedown" },
  );
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
    { error: "AccountTakedown" },
  );
  const current = await row(s);
  assert.equal(current.status, "active");
  assert.equal(current.deleteAfter, undefined);
  assert.equal(s.mails.length, 1);
});

test("a PDS failure keeps the confirmed date for recovery", async (t) => {
  let failures = 1;
  const s = await setup(t, ({ method }) => {
    if (method.endsWith("updateSubjectStatus") && failures-- > 0)
      return { status: 503, body: { error: "Unavailable" } };
  });
  const session = await s.legacy.createSession({
    identifier: s.account.did,
    password: PASSWORD,
  });
  await s.legacy.createAppPassword(s.account.did, { name: "an application" });
  await createApprovedOAuthToken(
    s.oauth.stores,
    "token-before",
    { did: s.account.did },
    "refresh-before",
  );
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 30,
  });
  const token = `${request.challengeId}.${s.otp(s.mails[0])}`;
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
  );
  const pending = await row(s);
  assert.equal(pending.status, "active");
  assert.equal(pending.deleteAfter, undefined);
  // The code is used and access has ended although the PDS answer is unknown.
  await assert.rejects(s.legacy.refreshSession(session.refreshJwt), {
    error: "ExpiredToken",
  });
  assert.deepEqual(
    (await s.legacy.listAppPasswords(s.account.did)).passwords,
    [],
  );
  assert.equal(await s.oauth.stores.readToken("token-before"), null);
  // Sending the form again is not a fresh code: the caller must see recovery.
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
    { error: "InvalidToken" },
  );
  assert.equal(s.statusCalls().length, 1);

  await s.recover(s.account.did);
  await s.accounts.reconcile();
  const current = await row(s);
  assert.equal(current.status, "deactivated");
  assert.equal(current.deleteAfter, request.deleteAfter);
});

test("the recovery journal commits in the same transaction as code consumption", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 30,
  });
  const token = `${request.challengeId}.${s.otp(s.mails[0])}`;
  const originalSet = s.db.set.bind(s.db);
  const originalTransact = s.db.transact.bind(s.db);
  let txId = 0;
  let activeTx = 0;
  let challengeTx = 0;
  let pendingJournalTx = 0;
  s.db.transact = (fn) =>
    originalTransact(async () => {
      const prev = activeTx;
      if (activeTx === 0) activeTx = ++txId;
      try {
        return await fn();
      } finally {
        activeTx = prev;
      }
    });
  s.db.set = async (ns, key, value) => {
    if (
      ns === "security:challenges" &&
      key === request.challengeId &&
      value?.consumedAt
    )
      challengeTx = activeTx;
    if (
      ns === "operations" &&
      key === `status:${s.account.did}` &&
      value?.phase === "pds-pending"
    )
      pendingJournalTx = activeTx;
    return originalSet(ns, key, value);
  };
  await s.security.scheduleDeletion(s.actor, { token, password: PASSWORD });
  assert.ok(challengeTx > 0, "Expected challenge consumption in a transaction");
  assert.equal(pendingJournalTx, challengeTx);
  assert.equal((await row(s)).deleteAfter, request.deleteAfter);
});

test("an interruption after confirmation before PDS dispatch stays pending and reconciles", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 30,
  });
  const token = `${request.challengeId}.${s.otp(s.mails[0])}`;
  const dispatch = s.accounts.ownership.dispatch;
  let stopped = false;
  s.accounts.ownership.dispatch = async (...args) => {
    if (!stopped && args[0].step === "com.atproto.admin.updateSubjectStatus") {
      stopped = true;
      throw new Error("Host unavailable before dispatch");
    }
    return dispatch(...args);
  };
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, { token, password: PASSWORD }),
    /Host unavailable before dispatch/,
  );
  assert.equal((await row(s)).status, "active");
  assert.equal((await row(s)).deleteAfter, undefined);

  const reconciled = await s.accounts.reconcile();
  assert.equal(reconciled[0]?.status, "complete");
  const current = await row(s);
  assert.equal(current.status, "deactivated");
  assert.equal(current.deleteAfter, request.deleteAfter);
});

test("resubmitting the challenge with a wrong code after success is refused", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 7,
  });
  const code = s.otp(s.mails[0]);
  await s.security.scheduleDeletion(s.actor, {
    token: `${request.challengeId}.${code}`,
    password: PASSWORD,
  });
  await assert.rejects(
    s.security.scheduleDeletion(s.actor, {
      token: `${request.challengeId}.${wrongCode(code)}`,
      password: PASSWORD,
    }),
    { error: "InvalidToken" },
  );
});

test("a plain deactivation never revives an old date and is not deleted", async (t) => {
  const s = await setup(t);
  await s.accounts.save({
    ...(await row(s)),
    deleteAfter: new Date(Date.now() - 1000).toISOString(),
  });
  await s.accounts.setStatus(s.account.did, "deactivated");
  assert.equal((await row(s)).deleteAfter, undefined);
  await s.accounts.reconcile();
  assert.equal((await row(s)).status, "deactivated");
  assert.ok(!s.calls.some(({ method }) => method.endsWith("deleteAccount")));
});

test("the form sent again after success shows the saved date and changes nothing", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 7,
  });
  const input = {
    token: `${request.challengeId}.${s.otp(s.mails[0])}`,
    password: PASSWORD,
  };
  await s.security.scheduleDeletion(s.actor, input);
  assert.deepEqual(await s.security.scheduleDeletion(s.actor, input), {
    deleteAfter: request.deleteAfter,
  });
  assert.equal(s.statusCalls().length, 1);
});

test("a double click shows the saved date for both requests and schedules once", async (t) => {
  const s = await setup(t);
  const request = await s.security.requestScheduledDeletion(s.actor, {
    days: 7,
  });
  const input = {
    token: `${request.challengeId}.${s.otp(s.mails[0])}`,
    password: PASSWORD,
  };
  const results = await Promise.all([
    s.security.scheduleDeletion(s.actor, input),
    s.security.scheduleDeletion(s.actor, input),
  ]);
  assert.deepEqual(results, [
    { deleteAfter: request.deleteAfter },
    { deleteAfter: request.deleteAfter },
  ]);
  assert.equal(s.statusCalls().length, 1);
});

test("only the offered delays are accepted", async (t) => {
  const s = await setup(t);
  for (const days of [0, -1, 1, Number.NaN, "30"])
    await assert.rejects(
      s.security.requestScheduledDeletion(s.actor, { days }),
      {
        error: "InvalidRequest",
      },
    );
  assert.equal(s.mails.length, 0);
});

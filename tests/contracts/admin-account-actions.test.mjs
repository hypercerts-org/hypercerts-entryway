import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { ADMIN_SESSION_COOKIE } from "../../dist/src/features/admin/auth.js";
import { createProtocolWorld, password } from "../support/protocol-world.mjs";

// An administrator changes accounts through the mounted procedures of the real
// application. The console forms and the refusals of the procedures are in
// `admin-interface.test.mjs`.

const ADMIN = "org.hypercerts.entryway.admin.";
const ADMINISTRATOR = "did:plc:administratoraaaaaaaaaaa";

let world;
let session;
let counter = 0;
before(async () => {
  world = await createProtocolWorld();
  const store = createAdminStore(world.db);
  await store.addAdmin(ADMINISTRATOR, null);
  session = await store.createSession({ did: ADMINISTRATOR });
});
after(async () => {
  await world?.close();
});

const newAccount = () => world.signUp(`managed${(counter += 1)}`);
const asSession = () => ({
  headers: {
    cookie: `${ADMIN_SESSION_COOKIE}=${session.id}`,
    "x-admin-csrf": session.csrf,
  },
});
const run = (name, body, credentials = world.asAdmin()) =>
  world.succeeds(`${ADMIN}${name}`, { ...credentials, body });
const refuse = (name, body) =>
  world.refused(`${ADMIN}${name}`, { ...world.asAdmin(), body });
const read = (did) =>
  world.succeeds(`${ADMIN}getAccount`, { ...world.asAdmin(), query: { did } });
const signInStatus = async (did, pass) =>
  (
    await world.call("com.atproto.server.createSession", {
      body: { identifier: did, password: pass },
    })
  ).status;
/** The audit records about an account, without their time. */
const auditOf = async (did) =>
  (await world.db.list("security:events"))
    .map(({ value }) => value)
    .filter((event) => event.did === did)
    .sort((left, right) => left.type.localeCompare(right.type))
    .map(({ at, ...event }) => {
      assert.ok(at instanceof Date);
      return event;
    });
const byPassword = { actorDid: null, actorRole: "fleet-admin" };
const recoveryOf = (did, attempt, action = "observe") => ({
  did,
  resource: attempt.resource,
  operationId: attempt.operationId,
  externalAttemptId: attempt.externalAttemptId,
  executionAttemptId: attempt.executionAttemptId,
  target: attempt.target,
  dispatcherIsolationReference: "test/isolated",
  upstreamDrainReference: "test/drained",
  action,
});

test("each action changes the named account and records the shared password", async () => {
  const account = await newAccount();
  const bystander = await newAccount();
  const { did } = account;
  const replacement = "a password chosen by an operator";

  assert.deepEqual(
    await run("updateAccountPassword", { did, password: replacement }),
    {},
  );
  assert.equal(await signInStatus(did, replacement), 200);
  assert.equal(await signInStatus(did, password), 401);

  const email = "operator-set@example.com";
  assert.deepEqual(await run("updateAccountEmail", { did, email }), {});
  const changed = await read(did);
  assert.equal(changed.email, email);
  assert.equal(changed.emailConfirmed, false);

  const mails = world.mails.length;
  const subject = "A subject for one reader";
  const content = "Content for one reader";
  assert.deepEqual(await run("sendAccountEmail", { did, subject, content }), {
    sent: true,
  });
  assert.deepEqual(
    world.mails
      .slice(mails)
      .map((message) => [message.recipient, message.subject, message.text]),
    [[email, subject, content]],
  );

  assert.deepEqual(
    await run("setAccountTakedown", { did, applied: true, ref: "case-1" }),
    { did, applied: true, ref: "case-1", confirmed: true },
  );
  assert.deepEqual(world.stock.accounts.get(did).takedown, {
    applied: true,
    ref: "case-1",
  });

  assert.deepEqual(await run("deleteAccount", { did }), {});
  assert.equal(world.stock.accounts.has(did), false);
  assert.equal((await read(did)).status, "deleted");

  const [deletion, ...others] = await auditOf(did);
  const { operationId, ...deleted } = deletion;
  assert.ok(operationId);
  assert.deepEqual(
    [deleted, ...others],
    [
      { type: "admin-delete", did, ...byPassword },
      {
        type: "admin-email-change",
        did,
        ...byPassword,
        previousEmail: account.email,
        email,
      },
      { type: "admin-mail", did, ...byPassword },
      { type: "admin-password-set", did, ...byPassword },
      { type: "admin-takedown", did, ...byPassword, ref: "case-1" },
    ],
  );

  assert.ok(world.stock.accounts.has(bystander.did));
  assert.equal(await signInStatus(bystander.did, password), 200);
  assert.deepEqual(await auditOf(bystander.did), []);
});

test("an action from a browser session records the administrator, not the account", async () => {
  const { did } = await newAccount();
  await run(
    "sendAccountEmail",
    { did, content: "From a named administrator" },
    asSession(),
  );
  await run("deleteAccount", { did }, asSession());
  assert.equal(world.stock.accounts.has(did), false);
  assert.deepEqual(
    (await auditOf(did)).map(({ type, actorDid, actorRole }) => ({
      type,
      actorDid,
      actorRole,
    })),
    ["admin-delete", "admin-mail"].map((type) => ({
      type,
      actorDid: ADMINISTRATOR,
      actorRole: "fleet-admin",
    })),
  );
});

test("the stock administrator methods record the shared password", async () => {
  const { did } = await newAccount();
  const stock = (name, body) =>
    world.succeeds(`com.atproto.admin.${name}`, { ...world.asAdmin(), body });
  await stock("updateAccountPassword", {
    did,
    password: "a password from the stock method",
  });
  await stock("updateAccountEmail", {
    account: did,
    email: "stock-method@example.com",
  });
  await stock("sendEmail", {
    recipientDid: did,
    senderDid: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    content: "From the stock method",
  });
  await stock("updateSubjectStatus", {
    subject: { $type: "com.atproto.admin.defs#repoRef", did },
    takedown: { applied: true },
  });
  await stock("deleteAccount", { did });
  assert.deepEqual(
    (await auditOf(did)).map(({ type, actorDid, actorRole }) => ({
      type,
      actorDid,
      actorRole,
    })),
    [
      "admin-delete",
      "admin-email-change",
      "admin-mail",
      "admin-password-set",
      "admin-takedown",
    ].map((type) => ({ type, ...byPassword })),
  );
});

test("a failed mail service is named by the procedure, and the stock method answers as before", async () => {
  const { did } = await newAccount();
  const { insert } = world.db;
  world.db.insert = (table, ...rest) => {
    if (table === "mail_outbox") throw new Error("the outbox is down");
    return insert.call(world.db, table, ...rest);
  };
  try {
    assert.deepEqual(await refuse("sendAccountEmail", { did, content: "Hi" }), {
      status: 503,
      error: "MailDeliveryFailed",
    });
    assert.deepEqual(
      await world.refused("com.atproto.admin.sendEmail", {
        ...world.asAdmin(),
        body: { recipientDid: did, senderDid: did, content: "Hi" },
      }),
      { status: 503, error: "RequestFailed" },
    );
  } finally {
    world.db.insert = insert;
  }
});

test("a recovery and its record are stored together or not at all", async () => {
  const { did } = await newAccount();
  world.stock.loseReply("com.atproto.admin.deleteAccount");
  assert.deepEqual(await refuse("deleteAccount", { did }), {
    status: 503,
    error: "PdsDeletionPending",
  });
  const [attempt] = (await read(did)).attempts;
  assert.equal(attempt.status, "recovery-required");

  const { set } = world.db;
  world.db.set = (namespace, key, value) => {
    if (value?.type === "admin-recovery-authorized")
      throw new Error("the record could not be stored");
    return set.call(world.db, namespace, key, value);
  };
  try {
    assert.equal(
      (await refuse("authorizeAccountRecovery", recoveryOf(did, attempt)))
        .status,
      500,
    );
  } finally {
    world.db.set = set;
  }
  assert.deepEqual((await read(did)).attempts, [attempt]);

  assert.deepEqual(
    await run("authorizeAccountRecovery", recoveryOf(did, attempt)),
    { status: "recovery-authorized" },
  );
  const [authorized] = (await read(did)).attempts;
  assert.equal(authorized.status, "recovery-authorized");
  assert.equal(authorized.authorization.action, "observe");
  assert.deepEqual(
    (await auditOf(did)).find(
      ({ type }) => type === "admin-recovery-authorized",
    ),
    {
      type: "admin-recovery-authorized",
      did,
      ...byPassword,
      resource: did,
      operationId: attempt.operationId,
      externalAttemptId: attempt.externalAttemptId,
      action: "observe",
    },
  );
  // The same form again is refused under a name the client can act on.
  assert.deepEqual(
    await refuse("authorizeAccountRecovery", recoveryOf(did, attempt)),
    { status: 409, error: "InvalidOperationRecovery" },
  );
  assert.deepEqual(await run("deleteAccount", { did }), {});
});

test("of two accounts with one address, only the stuck sign-up shows and accepts recovery", async () => {
  const neighbour = await newAccount();
  world.stock.loseReply("com.atproto.server.createAccount");
  await assert.rejects(world.signUp("stuck"));
  const { accounts: found } = await world.succeeds(`${ADMIN}listAccounts`, {
    ...world.asAdmin(),
    query: { q: "stuck.example.test" },
  });
  const [stuck] = found;
  assert.equal(stuck.status, "provisioning");

  // Imports and moves let accounts share an address; the row says it all here.
  const where = eq(world.db.tables.accounts.did, neighbour.did);
  const [row] = await world.db.read("accounts", { where, limit: 1 });
  const share = (status) =>
    world.db.update(
      "accounts",
      {
        email: stuck.email,
        status,
        data: JSON.stringify({
          ...JSON.parse(row.data),
          email: stuck.email,
          status,
        }),
      },
      where,
    );
  for (const status of ["active", "provisioning"]) {
    await share(status);
    const { accounts: unfinished } = await world.succeeds(
      `${ADMIN}listAccounts`,
      {
        ...world.asAdmin(),
        query: { attention: "operation", q: stuck.email },
      },
    );
    assert.deepEqual(
      unfinished.map(({ did, attention }) => ({ did, attention })),
      [{ did: stuck.did, attention: ["operation"] }],
    );
    const other = await read(neighbour.did);
    assert.deepEqual(
      other.sharedEmailAccounts.map(({ did }) => did),
      [stuck.did],
    );
    assert.equal(other.operationPending, false);
    assert.deepEqual(other.attempts, []);
  }

  const detail = await read(stuck.did);
  assert.equal(detail.operationPending, true);
  const [attempt, ...more] = detail.attempts;
  assert.deepEqual(more, []);
  assert.equal(attempt.step, "create-account");
  assert.equal(attempt.status, "recovery-required");

  const recovery = recoveryOf(stuck.did, attempt);
  assert.deepEqual(
    await refuse("authorizeAccountRecovery", {
      ...recovery,
      did: neighbour.did,
      resource: neighbour.did,
    }),
    { status: 409, error: "OperationConflict" },
  );
  for (const resource of [stuck.did, `email:${stuck.email}`])
    assert.deepEqual(
      await refuse("authorizeAccountRecovery", {
        ...recovery,
        did: neighbour.did,
        resource,
      }),
      { status: 400, error: "InvalidRequest" },
    );
  assert.equal((await read(stuck.did)).attempts[0].status, "recovery-required");
  assert.deepEqual(await run("authorizeAccountRecovery", recovery), {
    status: "recovery-authorized",
  });
  assert.equal(
    (await read(stuck.did)).attempts[0].status,
    "recovery-authorized",
  );
});

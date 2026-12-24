import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { eq, isNotNull } from "drizzle-orm";
import { decodeJwt } from "jose";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { ADMIN_SESSION_COOKIE } from "../../dist/src/features/admin/auth.js";
import { applicationIssuer } from "../support/application-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import { createOAuthClient } from "../support/oauth-client.mjs";
import {
  bearer,
  createProtocolWorld,
  otpIn,
  password,
  tokenIn,
} from "../support/protocol-world.mjs";

// An administrator changes accounts through the mounted procedures of the real
// application. The console forms and the refusals of the procedures are in
// `admin-interface.test.mjs`.

const ADMIN = "org.hypercerts.entryway.admin.";
const ADMINISTRATOR = "did:plc:administratoraaaaaaaaaaa";

let world;
let store;
let session;
let counter = 0;
before(async () => {
  world = await createProtocolWorld();
  store = createAdminStore(world.db);
  await store.addAdmin(ADMINISTRATOR, null);
  session = await signInAs(ADMINISTRATOR);
});
after(async () => {
  await world?.close();
});

/** A console session of the DID, which Entryway signed in. */
const signInAs = (did) =>
  store.createSession({
    did,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
/** Entryway counts requests by address, and all of this file have one. */
const forgetRequests = async () => {
  const limits = await world.db.list("entryway:limits");
  await world.db.deleteMany(
    "entryway:limits",
    limits.map(({ key }) => key),
  );
  for (const { route } of world.app._router.stack)
    route?.stack[0].handle.resetKey?.("127.0.0.1");
};
const newAccount = async () => {
  await forgetRequests();
  return world.signUp(`managed${(counter += 1)}`);
};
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

test("a move is offered only towards another host that can take the account, and refused towards any other", async () => {
  const { did } = await newAccount();
  const { hostId, move, moveDestinations } = await read(did);
  const [other] = world.hosts.map(({ id }) => id).filter((id) => id !== hostId);
  assert.equal(move, null);
  assert.deepEqual(moveDestinations, [other]);
  const refusedMove = async (targetHostId, error) => {
    const { error: name } = await refuse("moveAccount", {
      did,
      targetHostId,
      transferId: randomUUID(),
    });
    assert.equal(name, error);
  };
  await refusedMove(hostId, "InvalidPds");
  await refusedMove("elsewhere", "InvalidPds");
  await world.setHostHealth(false);
  try {
    assert.deepEqual((await read(did)).moveDestinations, []);
    await refusedMove(other, "PdsLifecycleIneligible");
  } finally {
    await world.setHostHealth(true);
  }
  assert.deepEqual(
    await refuse("cancelAccountMove", { did, transferId: randomUUID() }),
    { status: 409, error: "OperationConflict" },
  );
  assert.deepEqual(
    await world.succeeds(`${ADMIN}getAccountMove`, {
      ...world.asAdmin(),
      query: { did },
    }),
    { move: null },
  );
  assert.deepEqual(await auditOf(did), []);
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

/** The status changes the PDS is asked for from now on, in order. */
const watchStatusWrites = (t) => {
  const { answer } = world.stock;
  const writes = [];
  world.stock.answer = (request) => {
    if (request.method === "com.atproto.admin.updateSubjectStatus")
      writes.push(request.body);
    return answer(request);
  };
  t.after(() => {
    world.stock.answer = answer;
  });
  return writes;
};
const statusWrite = (did, applied) => ({
  subject: { $type: "com.atproto.admin.defs#repoRef", did },
  deactivated: { applied },
});
/** Sets stored fields that no administrator action can. */
const rewrite = async (did, fields) => {
  const where = eq(world.db.tables.accounts.did, did);
  const [row] = await world.db.read("accounts", { where, limit: 1 });
  await world.db.update(
    "accounts",
    {
      ...("status" in fields ? { status: fields.status } : {}),
      data: JSON.stringify({ ...JSON.parse(row.data), ...fields }),
    },
    where,
  );
};
/** The PDS applies the next status change, but its reply is lost. The takedown
 * uses the same method, so `loseReply` could take the wrong one. */
const loseStatusReply = () => {
  const { answer } = world.stock;
  world.stock.answer = async (request) => {
    const reply = await answer(request);
    if (!request.body?.deactivated) return reply;
    world.stock.answer = answer;
    return { status: 503, body: { error: "UpstreamFailure" } };
  };
};
const hold = async (did) => {
  const where = eq(world.db.tables.accounts.did, did);
  const [row] = await world.db.read("accounts", { where, limit: 1 });
  await world.db.insert(
    "account_departure_holds",
    await departureHold(world.db, {
      did,
      source: row.pds_id,
      now: await world.db.databaseTime(),
      hostingGeneration: row.hosting_generation,
    }),
  );
};
/** The status records without their operation, which must be named once each. */
const statusAuditOf = async (did) => {
  const records = await auditOf(did);
  const ids = records.map(({ operationId }) => operationId);
  assert.ok(ids.every((id) => typeof id === "string"));
  assert.equal(new Set(ids).size, ids.length);
  return records.map(({ operationId: _operationId, ...record }) => record);
};
const auditTypes = async (did) => (await auditOf(did)).map(({ type }) => type);
const issueToken = (did) =>
  world.db.set("oauth:tokens", `token:${did}`, { data: { did } });
const tokenOf = (did) => world.db.get("oauth:tokens", `token:${did}`);

test("deactivating ends the sessions without a deletion date, and reactivating cancels one", async (t) => {
  const { did } = await newAccount();
  await issueToken(did);
  assert.equal((await read(did)).credentials.passwordSessions, 1);
  const writes = watchStatusWrites(t);

  assert.deepEqual(
    await run("setAccountStatus", { did, status: "deactivated" }, asSession()),
    {},
  );
  assert.deepEqual(writes, [statusWrite(did, true)]);
  const deactivated = await read(did);
  assert.equal(deactivated.status, "deactivated");
  assert.equal(deactivated.deleteAfter, null);
  assert.equal(deactivated.credentials.passwordSessions, 0);
  assert.equal(await tokenOf(did), null);
  const record = { did, actorDid: ADMINISTRATOR, actorRole: "fleet-admin" };
  assert.deepEqual(await statusAuditOf(did), [
    { type: "admin-deactivate", ...record },
  ]);

  await rewrite(did, { deleteAfter: "2099-01-02T03:04:05.000Z" });
  assert.equal((await read(did)).deleteAfter, "2099-01-02T03:04:05.000Z");
  await run("setAccountStatus", { did, status: "active" }, asSession());
  assert.deepEqual(writes.slice(1), [statusWrite(did, false)]);
  const active = await read(did);
  assert.equal(active.status, "active");
  assert.equal(active.deleteAfter, null);
  assert.deepEqual(await statusAuditOf(did), [
    { type: "admin-deactivate", ...record },
    { type: "admin-reactivate", ...record },
  ]);
});

test("a status the account may not take is refused before the PDS hears of it", async (t) => {
  const { did } = await newAccount();
  await run("setAccountStatus", { did, status: "deactivated" });
  await run("setAccountTakedown", { did, applied: true });
  const before = await auditTypes(did);
  const writes = watchStatusWrites(t);
  const unavailable = { status: 409, error: "AccountUnavailable" };
  const set = (status) => refuse("setAccountStatus", { did, status });

  assert.deepEqual(await set("active"), unavailable);
  assert.equal(world.stock.accounts.get(did).active, false);
  assert.equal((await read(did)).status, "deactivated");

  await rewrite(did, { status: "provisioning" });
  for (const status of ["active", "deactivated"])
    assert.deepEqual(await set(status), unavailable, status);
  for (const gone of ["departed", "deleted"]) {
    await rewrite(did, { status: gone });
    for (const status of ["active", "deactivated"])
      assert.deepEqual(
        await set(status),
        { status: 404, error: "AccountNotFound" },
        gone,
      );
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(await auditTypes(did), before);
});

test("asking for the status an account already has changes nothing", async (t) => {
  const { did } = await newAccount();
  const writes = watchStatusWrites(t);
  assert.deepEqual(
    await run("setAccountStatus", { did, status: "active" }),
    {},
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(await auditOf(did), []);

  await run("setAccountStatus", { did, status: "deactivated" });
  // The user may sign in to a deactivated account; a repeat leaves them alone.
  await issueToken(did);
  await run("setAccountStatus", { did, status: "deactivated" });
  assert.equal(writes.length, 1);
  assert.ok(await tokenOf(did));
  assert.deepEqual(await auditTypes(did), ["admin-deactivate"]);
});

test("a deactivation whose reply was lost ends the sessions at once, is recorded once and finishes after recovery", async () => {
  const finishers = {
    // The worker's pass, which ends no session itself.
    worker: async (did) => {
      await run("reconcile", {});
      await run("revokeAccountSessions", { did });
    },
    administrator: (did) =>
      run("setAccountStatus", { did, status: "deactivated" }),
  };
  for (const [who, finish] of Object.entries(finishers)) {
    const { did } = await newAccount();
    await issueToken(did);
    const attemptIt = () =>
      world.call(`${ADMIN}setAccountStatus`, {
        ...world.asAdmin(),
        body: { did, status: "deactivated" },
      });
    loseStatusReply();
    for (let request = 0; request < 2; request += 1) {
      const { status, body } = await attemptIt();
      assert.equal(status, 409, who);
      assert.equal(body.error, "OperationRecoveryRequired", who);
      assert.match(body.message, /After that, use "Revoke all sessions"/);
    }
    const pending = await read(did);
    assert.equal(pending.status, "active");
    // Nobody can count on the administrator, rather than the worker, finishing.
    assert.equal(pending.credentials.passwordSessions, 0, who);
    assert.equal(await tokenOf(did), null, who);
    assert.deepEqual(await auditTypes(did), ["admin-deactivate"]);

    // Signed in meanwhile.
    await issueToken(did);
    const [attempt] = pending.attempts;
    const [record] = await auditOf(did);
    assert.equal(record.operationId, attempt.operationId);
    await run("authorizeAccountRecovery", recoveryOf(did, attempt));
    await finish(did);
    assert.equal((await read(did)).status, "deactivated", who);
    assert.equal(await tokenOf(did), null, who);
    assert.equal(
      (await auditTypes(did)).filter((type) => type === "admin-deactivate")
        .length,
      1,
      who,
    );
  }
});

test("a status is not reported as set while the opposite change is unfinished", async (t) => {
  const writes = watchStatusWrites(t);
  for (const [wanted, opposite] of [
    ["deactivated", "active"],
    ["active", "deactivated"],
  ]) {
    const { did } = await newAccount();
    if (wanted === "deactivated")
      await run("setAccountStatus", { did, status: wanted });
    writes.length = 0;
    loseStatusReply();
    assert.deepEqual(
      await refuse("setAccountStatus", { did, status: opposite }),
      { status: 409, error: "OperationRecoveryRequired" },
    );
    // Entryway still shows the status asked for next; the PDS has the other.
    assert.equal((await read(did)).status, wanted);
    assert.equal(
      world.stock.accounts.get(did).active,
      opposite === "active",
      opposite,
    );
    const records = await auditTypes(did);
    assert.deepEqual(
      await refuse("setAccountStatus", { did, status: wanted }),
      { status: 409, error: "OperationPending" },
      wanted,
    );
    assert.equal(writes.length, 1);
    assert.deepEqual(await auditTypes(did), records);
  }
});

test("an administrator who finishes the user's own deactivation is recorded", async () => {
  const account = await newAccount();
  const { did } = account;
  loseStatusReply();
  const asked = await world.call("com.atproto.server.deactivateAccount", {
    authorization: bearer(account.accessJwt),
    body: {},
  });
  assert.equal(asked.status, 503);
  assert.deepEqual(await auditOf(did), []);
  const [attempt] = (await read(did)).attempts;
  await run("authorizeAccountRecovery", recoveryOf(did, attempt));
  await run("setAccountStatus", { did, status: "deactivated" }, asSession());
  assert.equal((await read(did)).status, "deactivated");
  const [record, ...others] = await auditOf(did);
  assert.deepEqual(record, {
    type: "admin-deactivate",
    did,
    actorDid: ADMINISTRATOR,
    actorRole: "fleet-admin",
    operationId: attempt.operationId,
  });
  assert.deepEqual(
    others.map(({ type }) => type),
    ["admin-recovery-authorized"],
  );
});

test("of two identical requests at once, one changes the status and one changes nothing", async (t) => {
  const { did } = await newAccount();
  const writes = watchStatusWrites(t);
  const { answer } = world.stock;
  let reached;
  const atPds = new Promise((resolve) => (reached = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  world.stock.answer = async (request) => {
    if (request.body?.deactivated) {
      reached();
      await released;
    }
    return answer(request);
  };
  const post = async () => {
    const response = await world.request("/admin/accounts/status", {
      method: "POST",
      headers: {
        cookie: asSession().headers.cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        csrf: session.csrf,
        did,
        target: did,
        status: "deactivated",
      }).toString(),
    });
    const { searchParams } = new URL(
      response.headers.location,
      "https://a.test",
    );
    return searchParams.get("notice");
  };
  const first = post();
  await atPds;
  const second = post();
  // The user signs in while the PDS is being asked.
  await issueToken(did);
  // Time to read the row while it still says active.
  await new Promise((resolve) => setTimeout(resolve, 200));
  release();
  assert.equal(await first, "Account deactivated. Its sessions were ended.");
  assert.match(
    await second,
    /^The account was already deactivated\. Nothing was changed\./,
  );
  assert.equal(await tokenOf(did), null);
  assert.equal(writes.length, 1);
  assert.deepEqual(await auditTypes(did), ["admin-deactivate"]);
});

test("a saved status change that fails at Entryway says so and is finished by the worker", async (t) => {
  const writes = watchStatusWrites(t);
  const { set } = world.db;
  t.after(() => {
    world.db.set = set;
  });
  const failures = {
    // The host's address no longer matches, so the PDS is never asked.
    "before the PDS": async (did) => {
      const where = eq(world.db.tables.accounts.did, did);
      const [row] = await world.db.read("accounts", { where, limit: 1 });
      const { pdsUrl } = JSON.parse(row.data);
      await rewrite(did, { pdsUrl: "https://elsewhere.example.test" });
      return () => rewrite(did, { pdsUrl });
    },
    "after the PDS": () => {
      world.db.set = (namespace, key, value) => {
        if (namespace === "operations" && value.phase === "complete")
          throw new Error("the result could not be saved");
        return set.call(world.db, namespace, key, value);
      };
      return () => {
        world.db.set = set;
      };
    },
  };
  for (const [when, fail] of Object.entries(failures))
    for (const status of ["deactivated", "active"]) {
      const { did } = await newAccount();
      if (status === "active")
        await run("setAccountStatus", { did, status: "deactivated" });
      else await issueToken(did);
      const before = (await read(did)).status;
      writes.length = 0;
      const repair = await fail(did);
      const { status: code, body } = await world.call(
        `${ADMIN}setAccountStatus`,
        { ...world.asAdmin(), body: { did, status } },
      );
      await repair();
      assert.equal(code, 409, when);
      assert.equal(body.error, "OperationPending", when);
      assert.match(body.message, /^The change is saved but not finished, and/);
      assert.equal(
        body.message.includes('use "Revoke all sessions"'),
        status === "deactivated",
      );
      assert.equal(writes.length, when === "before the PDS" ? 0 : 1, when);
      const saved = await read(did);
      assert.equal(saved.status, before, when);
      assert.equal(saved.operationPending, true, when);
      // Nothing here waits for an administrator.
      assert.deepEqual(saved.attempts, [], when);
      assert.equal(await tokenOf(did), null, when);

      await run("reconcile", {});
      const finished = await read(did);
      assert.equal(finished.status, status, when);
      assert.equal(finished.operationPending, false, when);
      assert.equal(writes.length, 1, when);
      assert.deepEqual(
        await auditTypes(did),
        status === "active"
          ? ["admin-deactivate", "admin-reactivate"]
          : ["admin-deactivate"],
        when,
      );
    }
});

test("an account with a departure hold is not reactivated", async (t) => {
  const { did } = await newAccount();
  await run("setAccountStatus", { did, status: "deactivated" });
  await hold(did);
  const writes = watchStatusWrites(t);
  assert.deepEqual(
    await refuse("setAccountStatus", { did, status: "active" }),
    {
      status: 409,
      error: "DepartureHeld",
    },
  );
  assert.deepEqual(writes, []);
  const held = await read(did);
  assert.equal(held.status, "deactivated");
  assert.equal(held.operationPending, false);
  assert.deepEqual(await auditTypes(did), ["admin-deactivate"]);
});

test("ending the sessions keeps the password and is recorded", async () => {
  const { did } = await newAccount();
  await issueToken(did);
  assert.deepEqual(await run("revokeAccountSessions", { did }), {});
  assert.equal((await read(did)).credentials.passwordSessions, 0);
  assert.equal(await tokenOf(did), null);
  assert.equal(await signInStatus(did, password), 200);
  assert.deepEqual(await auditOf(did), [
    { type: "admin-sessions-revoked", did, ...byPassword },
  ]);
  assert.deepEqual(
    await refuse("revokeAccountSessions", {
      did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz",
    }),
    { status: 404, error: "AccountNotFound" },
  );
});

test("the stock method deactivates and reactivates, alone or after a takedown", async () => {
  const { did } = await newAccount();
  const subject = { $type: "com.atproto.admin.defs#repoRef", did };
  const update = (changes) =>
    world.succeeds("com.atproto.admin.updateSubjectStatus", {
      ...world.asAdmin(),
      body: { subject, ...changes },
    });
  assert.deepEqual(await update({ deactivated: { applied: true } }), {
    subject,
  });
  assert.equal((await read(did)).status, "deactivated");
  assert.deepEqual(await update({ deactivated: { applied: false } }), {
    subject,
  });
  assert.deepEqual(
    await update({
      takedown: { applied: true, ref: "case-1" },
      deactivated: { applied: true },
    }),
    { subject, takedown: { applied: true, ref: "case-1" } },
  );
  // Only the reversal, made first, lets the account be reactivated.
  assert.deepEqual(
    await update({
      takedown: { applied: false },
      deactivated: { applied: false },
    }),
    { subject, takedown: { applied: false } },
  );
  assert.equal((await read(did)).status, "active");
  assert.deepEqual(await auditTypes(did), [
    "admin-deactivate",
    "admin-deactivate",
    "admin-reactivate",
    "admin-reactivate",
    "admin-takedown",
    "admin-takedown-reversed",
  ]);
});

test("the hosts of a long test file stay healthy, unless a test makes them unhealthy", async (t) => {
  // Older than a health observation counts.
  const age = async () => {
    const now = await world.db.databaseTime();
    const { pds_host_health: health } = world.db.tables;
    await world.db.update(
      "pds_host_health",
      { observed_at: now - 60_000 },
      isNotNull(health.host_id),
    );
  };
  const refused = { message: /PdsLifecycleIneligible/ };
  t.after(() => world.setHostHealth(true));

  await age();
  await Promise.all([newAccount(), newAccount()]);

  await world.setHostHealth(false);
  await assert.rejects(newAccount(), refused);
  await age();
  await assert.rejects(newAccount(), refused);
});

test("the stock method says what is in force when only the takedown went through", async () => {
  const { did } = await newAccount();
  const update = () =>
    world.call("com.atproto.admin.updateSubjectStatus", {
      ...world.asAdmin(),
      body: {
        subject: { $type: "com.atproto.admin.defs#repoRef", did },
        takedown: { applied: true, ref: "case-1" },
        deactivated: { applied: true },
      },
    });
  loseStatusReply();
  const failed = await update();
  assert.equal(failed.status, 409);
  assert.equal(failed.body.error, "OperationRecoveryRequired");
  assert.match(
    failed.body.message,
    /^The takedown change is in force, but the deactivation change is not complete\. .*Authorize its recovery/,
  );
  assert.deepEqual((await read(did)).takedown, {
    applied: true,
    ref: "case-1",
    confirmed: true,
  });

  // A repeat cannot succeed before the recovery, and says so.
  const repeated = await update();
  assert.equal(repeated.status, 409);
  assert.equal(repeated.body.error, "OperationPending");
  assert.match(repeated.body.message, /takedown change is in force/);
  // The PDS confirmed this takedown at the first request.
  assert.match(
    repeated.body.message,
    /could not confirm it with the PDS now, .* may need its recovery authorized/,
  );
  assert.doesNotMatch(repeated.body.message, /keeps trying/);

  const [attempt] = (await read(did)).attempts;
  await run("authorizeAccountRecovery", recoveryOf(did, attempt));
  await run("reconcile", {});
  assert.equal((await update()).status, 200);
  assert.equal((await read(did)).status, "deactivated");
});

// --- PDS operators ---

const UNKNOWN = "did:plc:nobodynobodynobodynobody";
const [HERE, ELSEWHERE] = ["pds1", "pds2"];
const NOT_YOURS = "This account is not on a PDS you administer";
const HAS_ROLE =
  "This account has a role in the admin console, so this needs a fleet administrator";

/** Puts the DID alone into a new group with the PDSes. */
async function addToGroup(did, ...hostIds) {
  const groups = createOperatorGroupStore(world.db);
  const name = `group ${(counter += 1)}`;
  const { id } = await groups.create({ name, description: null }, null);
  await groups.addMember(id, did, null);
  for (const hostId of hostIds) await groups.grantHost(id, hostId, null);
  return { groups, id };
}

/** Makes the DID a signed-in PDS operator, alone in a group with the PDSes. */
async function makeOperator(did, ...hostIds) {
  const { groups, id } = await addToGroup(did, ...hostIds);
  const { id: token, csrf } = await signInAs(did);
  return {
    did,
    csrf,
    cookie: `${ADMIN_SESSION_COOKIE}=${token}`,
    grant: (hostId) => groups.grantHost(id, hostId, null),
    revoke: (hostId) => groups.revokeHost(id, hostId),
  };
}
const newOperator = (...hostIds) =>
  makeOperator(`did:plc:operator${(counter += 1)}`, ...hostIds);
const asFleet = () => ({
  csrf: session.csrf,
  cookie: `${ADMIN_SESSION_COOKIE}=${session.id}`,
});

/** Posts a change to its procedure or its form, as the console does. */
async function send(caller, path, body) {
  const isXrpc = path.startsWith("/xrpc/");
  const answer = await world.request(path, {
    method: "POST",
    headers: {
      cookie: caller.cookie,
      "x-admin-csrf": caller.csrf,
      "content-type": isXrpc
        ? "application/json"
        : "application/x-www-form-urlencoded",
    },
    body: isXrpc
      ? JSON.stringify(body)
      : new URLSearchParams({ csrf: caller.csrf, ...body }).toString(),
  });
  return {
    status: answer.status,
    text: answer.text,
    location: answer.headers.location,
  };
}

/** Starts a move, which stops before anything is reserved, signed or written:
 * the PDSes here share their accounts, so the destination has it already. */
async function startMove(did) {
  const transferId = randomUUID();
  assert.deepEqual(
    await refuse("moveAccount", { did, targetHostId: ELSEWHERE, transferId }),
    { status: 409, error: "TargetAccountExists" },
  );
  return transferId;
}

const deactivate = async (did) =>
  void (await run("setAccountStatus", { did, status: "deactivated" }));

/** Every change of an account that an operator can make. `input` is what the
 * procedure and the form get besides the DID. `prepare` puts the account into
 * the state that the change needs and can add to the input. `hosts` are the
 * PDSes that the operator must administer. `reads` are the requests to a PDS
 * that come before the change is saved. `isProtected` marks a change that an
 * operator may not make to an account with a role in the console. */
const changes = {
  takedown: {
    method: "setAccountTakedown",
    form: "takedown",
    input: { applied: true, ref: "case-1" },
    record: "admin-takedown",
  },
  "takedown reversal": {
    method: "setAccountTakedown",
    form: "takedown",
    input: { applied: false },
    prepare: async (did) =>
      void (await run("setAccountTakedown", { did, applied: true })),
    record: "admin-takedown-reversed",
  },
  "email change": {
    method: "updateAccountEmail",
    form: "email",
    prepare: async () => ({ email: `changed${(counter += 1)}@example.com` }),
    record: "admin-email-change",
    isProtected: true,
  },
  "password set": {
    method: "updateAccountPassword",
    input: { password: "a password that an operator set" },
    record: "admin-password-set",
    isProtected: true,
  },
  mail: {
    method: "sendAccountEmail",
    form: "mail",
    input: { subject: "Notice", content: "Text" },
    record: "admin-mail",
  },
  deletion: {
    method: "deleteAccount",
    form: "delete",
    record: "admin-delete",
    isProtected: true,
  },
  deactivation: {
    method: "setAccountStatus",
    form: "status",
    input: { status: "deactivated" },
    record: "admin-deactivate",
  },
  reactivation: {
    method: "setAccountStatus",
    form: "status",
    input: { status: "active" },
    prepare: deactivate,
    record: "admin-reactivate",
  },
  "session revocation": {
    method: "revokeAccountSessions",
    form: "sessions",
    record: "admin-sessions-revoked",
  },
  recovery: {
    method: "authorizeAccountRecovery",
    form: "recovery",
    prepare: async (did) => {
      loseStatusReply();
      await refuse("setAccountStatus", { did, status: "deactivated" });
      const { did: _did, ...recovery } = recoveryOf(
        did,
        (await read(did)).attempts[0],
      );
      return recovery;
    },
    record: "admin-recovery-authorized",
  },
  move: {
    method: "moveAccount",
    form: "move",
    prepare: async () => ({
      targetHostId: ELSEWHERE,
      transferId: randomUUID(),
    }),
    hosts: [HERE, ELSEWHERE],
    reads: [
      "com.atproto.admin.getAccountInfo",
      "com.atproto.server.checkAccountStatus",
    ],
    record: "admin-move",
    // Like the one of `startMove`. `migration-admin-moves.test.mjs` completes
    // moves.
    stops: true,
  },
  "move cancellation": {
    method: "cancelAccountMove",
    form: "move/cancel",
    prepare: async (did) => ({ transferId: await startMove(did) }),
    hosts: [HERE, ELSEWHERE],
    record: "admin-move-cancelled",
  },
};
const procedureOf = ({ method }) => `/xrpc/${ADMIN}${method}`;
/** An account ready for a change, and the paths and bodies that ask for it. */
async function readyFor({ prepare, input, method, form }) {
  const account = await newAccount();
  const { did, handle } = account;
  const body = { did, ...input, ...(await prepare?.(did)) };
  return {
    account,
    procedure: [procedureOf({ method }), body],
    ...(form
      ? {
          form: [
            `/admin/accounts/${form}`,
            // The recovery form has a `target` of its own.
            { target: did, confirm: handle, ...body },
          ],
        }
      : {}),
  };
}

const STATE = [
  "accounts",
  "account_bindings",
  "active_did_transfers",
  "backup_emails",
  "email_claims",
  "external_operation_attempts",
  "key_value_state",
  "mail_outbox",
  "operation_admissions",
  "pds_placement_reservations",
  "session",
];
/** Everything that a refused change must leave as it was: what Entryway keeps
 * of its accounts, and what it sent to anyone. */
const everything = async () => {
  const state = {};
  for (const table of STATE)
    state[table] = (await world.db.read(table))
      .map((row) => JSON.stringify(row))
      .sort((left, right) => left.localeCompare(right));
  return {
    ...state,
    mails: world.mails.length,
    stock: JSON.stringify([...world.stock.accounts]),
  };
};
/** The requests that a PDS gets from now on, without `reads`. */
const watchPds = (t, reads = []) => {
  const { answer } = world.stock;
  const seen = [];
  world.stock.answer = (request) => {
    if (!reads.includes(request.method)) seen.push(request.method);
    return answer(request);
  };
  t.after(() => {
    world.stock.answer = answer;
  });
  return seen;
};
const place = (did, pds_id) =>
  world.db.update(
    "accounts",
    { pds_id },
    eq(world.db.tables.accounts.did, did),
  );

test("an operator makes each change on an account of a granted PDS, and the record names the operator", async (t) => {
  for (const [name, change] of Object.entries(changes))
    await t.test(name, async () => {
      const operator = await newOperator(...(change.hosts ?? [HERE]));
      for (const way of change.form ? ["procedure", "form"] : ["procedure"]) {
        const ready = await readyFor(change);
        const { did } = ready.account;
        const answer = await send(operator, ...ready[way]);
        if (way === "form") {
          assert.equal(answer.status, 303, answer.text);
          assert.match(
            answer.location,
            change.stops ? /[?&]error=The%20/ : /[?&]notice=/,
          );
        } else assert.equal(answer.status, change.stops ? 409 : 200, way);
        const [record, ...more] = (await auditOf(did)).filter(
          ({ actorRole }) => actorRole === "pds-operator",
        );
        assert.deepEqual(more, []);
        assert.deepEqual(
          [record.type, record.did, record.actorDid],
          [change.record, did, operator.did],
        );
      }
    });
});

test("each change of an account elsewhere, and of an unknown one, gets one refusal and changes nothing", async (t) => {
  for (const [name, change] of Object.entries(changes))
    await t.test(name, async (sub) => {
      const { account, procedure, form } = await readyFor(change);
      // Holds the destination of a move, but not the account's PDS.
      const operator = await newOperator(ELSEWHERE);
      const calls = watchPds(sub);
      const before = await everything();
      for (const [path, body] of [procedure, form].filter(Boolean)) {
        const about = (did) =>
          JSON.parse(JSON.stringify(body).replaceAll(account.did, did));
        const foreign = await send(operator, path, body);
        assert.equal(foreign.status, 403, path);
        assert.ok(foreign.text.includes(NOT_YOURS), path);
        assert.ok(!foreign.text.includes(account.did), path);
        assert.deepEqual(await send(operator, path, about(UNKNOWN)), foreign);
        // Also when what was typed to confirm is wrong.
        if (path !== procedure[0])
          assert.deepEqual(
            await send(operator, path, { ...body, confirm: "no.example" }),
            foreign,
          );
      }
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
      assert.deepEqual(
        (await auditOf(account.did)).filter(
          ({ actorRole }) => actorRole === "pds-operator",
        ),
        [],
      );
    });
});

/** Sends one request and runs `interrupt` just before the top-level transaction
 * at `position`, counted from 1. Answers undefined when the request had no such
 * transaction. */
async function interrupted(position, interrupt, request) {
  // So that none of the transactions counted is a renewal by the test world.
  await world.renewHealth(5_000);
  const { transact } = world.db;
  const inside = new AsyncLocalStorage();
  let count = 0;
  world.db.transact = async (operation) => {
    if (!inside.getStore() && (count += 1) === position)
      await inside.run(true, interrupt);
    return inside.run(true, () => transact.call(world.db, operation));
  };
  try {
    const answer = await request();
    return count < position ? undefined : answer;
  } finally {
    world.db.transact = transact;
  }
}

/** Tries a change once for each moment of the request at which `lose` can take
 * its authorization away, up to the one at which the change is made. Until then
 * each try is refused with `message` and changes nothing. With `endsSession` the
 * first one, before the sign-in is read, is refused as not signed in. */
async function assertStoppedUntilMade(
  t,
  change,
  ready,
  operator,
  { lose, restore, message, endsSession = false },
) {
  const { did } = ready.account;
  const calls = watchPds(t, change.reads);
  const before = await everything();
  const isMade = async () =>
    (await auditOf(did)).some(({ actorRole }) => actorRole === "pds-operator");
  let answer;
  let refusals = 0;
  for (let position = 1; ; position += 1) {
    let made = false;
    answer = await interrupted(
      position,
      async () => {
        made = await isMade();
        if (!made) await lose();
      },
      () => send(operator, ...ready.procedure),
    );
    if (answer === undefined || made) break;
    await restore();
    assert.deepEqual(
      [answer.status, JSON.parse(answer.text)],
      endsSession && position === 1
        ? [
            401,
            {
              error: "AuthRequired",
              message: "Administrator authentication required",
            },
          ]
        : [403, { error: "Forbidden", message }],
      `before transaction ${position}`,
    );
    assert.deepEqual(calls, [], `before transaction ${position}`);
    assert.deepEqual(await everything(), before);
    refusals += 1;
  }
  // Before the sign-in was read, and after the first look at the account.
  assert.ok(refusals >= 2, `${refusals} refusals`);
  // The last request, which nothing interrupted in time, made the change.
  assert.ok(await isMade());
}

// What authorizes a change can go away at any moment of the request.
const losses = {
  "a grant that is revoked": (operator) => ({
    lose: () => operator.revoke(HERE),
    restore: () => operator.grant(HERE),
  }),
  "an account that moves to another PDS": (_operator, did) => ({
    lose: () => place(did, "pds9"),
    restore: () => place(did, HERE),
  }),
  "a promotion of the operator to fleet administrator": (operator) => ({
    lose: () => store.addAdmin(operator.did, null),
    restore: async () => {
      await store.removeAdmin(operator.did);
      const { id, csrf } = await signInAs(operator.did);
      operator.csrf = csrf;
      operator.cookie = `${ADMIN_SESSION_COOKIE}=${id}`;
    },
    endsSession: true,
  }),
};
for (const [loss, prepareLoss] of Object.entries(losses))
  test(`${loss} during the request stops each change before it is made`, async (t) => {
    for (const [name, change] of Object.entries(changes))
      await t.test(name, async (sub) => {
        const ready = await readyFor(change);
        // Another PDS stays, so that the operator keeps the role.
        const operator = await newOperator(HERE, ELSEWHERE);
        await assertStoppedUntilMade(sub, change, ready, operator, {
          ...prepareLoss(operator, ready.account.did),
          message: NOT_YOURS,
        });
      });
  });

/** The roles that an account can have in the console. Each gives one to the
 * account and returns the operator who then asks for a change of it, and who
 * administers `hosts`. */
const roles = {
  "a fleet administrator": async (did, hosts) => {
    await store.addAdmin(did, null);
    return newOperator(...hosts);
  },
  "an operator who holds another PDS": async (did, hosts) => {
    await makeOperator(did, HERE, ELSEWHERE);
    return newOperator(...hosts);
  },
  "an operator of the same PDSes": async (did, hosts) => {
    await makeOperator(did, ...hosts);
    return newOperator(...hosts);
  },
  "a member of a group without a PDS": async (did, hosts) => {
    await addToGroup(did);
    return newOperator(...hosts);
  },
  "the operator's own account": (did, hosts) => makeOperator(did, ...hosts),
};
const protectedChanges = Object.entries(changes).filter(
  ([, { isProtected }]) => isProtected,
);

test("an operator makes no protected change to an account with a role in the console", async (t) => {
  for (const [name, change] of protectedChanges)
    for (const [who, giveRole] of Object.entries(roles))
      await t.test(`${name} of ${who}`, async (sub) => {
        const { account, procedure, form } = await readyFor(change);
        const { did } = account;
        const operator = await giveRole(did, change.hosts ?? [HERE]);
        const operations = async () =>
          (await world.db.read("authority_operations")).length;
        const admitted = await operations();
        const calls = watchPds(sub, change.reads);
        const before = await everything();

        const refused = await send(operator, ...procedure);
        assert.deepEqual(
          [refused.status, JSON.parse(refused.text)],
          [403, { error: "Forbidden", message: HAS_ROLE }],
        );
        if (form) {
          const page = await send(operator, ...form);
          assert.equal(page.status, 403);
          assert.ok(page.text.includes(HAS_ROLE));
        }
        assert.deepEqual(calls, []);
        assert.deepEqual(await everything(), before);
        assert.equal(await operations(), admitted);

        const made = await send(asFleet(), ...procedure);
        assert.equal(made.status, 200, made.text);
        assert.deepEqual(
          (await auditOf(did)).map(({ type, actorDid }) => [type, actorDid]),
          [[change.record, ADMINISTRATOR]],
        );
      });
});

test("the shared password sets the password and the address of an account with a role in the console", async () => {
  const { did } = await newAccount();
  await store.addAdmin(did, null);
  await run("updateAccountPassword", { did, password: "set by the password" });
  assert.equal(await signInStatus(did, "set by the password"), 200);
  const email = `changed${(counter += 1)}@example.com`;
  await run("updateAccountEmail", { did, email });
  assert.equal((await read(did)).email, email);
});

test("an operator makes every other change to an account with a role in the console", async (t) => {
  for (const [name, change] of Object.entries(changes)) {
    if (change.isProtected) continue;
    await t.test(name, async () => {
      const { account, procedure } = await readyFor(change);
      const operator = await roles["a fleet administrator"](
        account.did,
        change.hosts ?? [HERE],
      );
      const answer = await send(operator, ...procedure);
      assert.equal(answer.status, change.stops ? 409 : 200, answer.text);
      assert.ok(
        (await auditOf(account.did)).some(
          ({ type, actorDid }) =>
            type === change.record && actorDid === operator.did,
        ),
      );
    });
  }
});

test("a role that the account gets during the request stops each protected change", async (t) => {
  for (const [name, change] of protectedChanges)
    // An account that is elsewhere by then says nothing about its role.
    for (const [where, pdsId, message] of [
      ["on the same PDS", HERE, HAS_ROLE],
      ["on another PDS by then", "pds9", NOT_YOURS],
    ])
      await t.test(`${name} of an account ${where}`, async (sub) => {
        const ready = await readyFor(change);
        const { did } = ready.account;
        const operator = await newOperator(HERE, ELSEWHERE);
        await assertStoppedUntilMade(sub, change, ready, operator, {
          lose: async () => {
            await store.addAdmin(did, null);
            await place(did, pdsId);
          },
          restore: async () => {
            await store.removeAdmin(did);
            await place(did, HERE);
          },
          message,
        });
      });
});

test("an operator who becomes a fleet administrator during the request makes no protected change to an account with a role", async (t) => {
  for (const [name, change] of protectedChanges)
    await t.test(name, async (sub) => {
      const { account, procedure } = await readyFor(change);
      await store.addAdmin(account.did, null);
      const calls = watchPds(sub, change.reads);
      const before = await everything();
      const answers = [];
      for (let position = 1; ; position += 1) {
        const operator = await newOperator(HERE);
        const answer = await interrupted(
          position,
          () => store.addAdmin(operator.did, null),
          () => send(operator, ...procedure),
        );
        if (answer === undefined) break;
        answers.push([answer.status, JSON.parse(answer.text).message]);
      }
      // The promotion ends the session, if that was not read yet.
      const [first, ...rest] = answers;
      assert.equal(first[0], 401);
      assert.ok(rest.length > 0);
      for (const answer of rest) assert.deepEqual(answer, [403, NOT_YOURS]);
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
    });
});

test("an account elsewhere with a role in the console answers as an unknown one", async (t) => {
  for (const [name, change] of protectedChanges)
    for (const who of [
      "a fleet administrator",
      "an operator who holds another PDS",
    ])
      await t.test(`${name} of ${who}`, async () => {
        const { account, procedure, form } = await readyFor(change);
        const operator = await roles[who](account.did, [ELSEWHERE]);
        for (const [path, body] of [procedure, form].filter(Boolean)) {
          const unknown = await send(
            operator,
            path,
            JSON.parse(JSON.stringify(body).replaceAll(account.did, UNKNOWN)),
          );
          assert.equal(unknown.status, 403);
          assert.ok(unknown.text.includes(NOT_YOURS));
          assert.deepEqual(await send(operator, path, body), unknown);
        }
      });
});

test("an operator who loses the last PDS during the request changes nothing", async () => {
  const { did } = await newAccount();
  const operator = await newOperator(HERE);
  const before = await everything();
  const answer = await interrupted(
    2,
    () => operator.revoke(HERE),
    () => send(operator, `/xrpc/${ADMIN}revokeAccountSessions`, { did }),
  );
  assert.equal(answer.status, 403);
  assert.deepEqual(await everything(), before);
});

test("a change that is refused for its PDS admits no operation on the account", async (t) => {
  const operator = await newOperator(HERE, ELSEWHERE);
  const operations = async () =>
    (await world.db.read("authority_operations")).length;
  for (const name of [
    "email change",
    "password set",
    "session revocation",
    "deactivation",
    "deletion",
  ])
    await t.test(name, async () => {
      const { procedure } = await readyFor(changes[name]);
      const before = await operations();
      // After the first look at the account, and before the change is admitted.
      const { status } = await interrupted(
        2,
        () => operator.revoke(HERE),
        () => send(operator, ...procedure),
      );
      await operator.grant(HERE);
      assert.equal(status, 403);
      assert.equal(await operations(), before);
    });
});

test("an operator changes no takedown that a move takes to a PDS of somebody else", async (t) => {
  const message =
    "An unfinished move takes this account to a PDS you do not administer, and its takedown state goes with it. Nothing was changed. A fleet administrator can still change it";
  const ofSource = await newOperator(HERE);
  const procedure = `/xrpc/${ADMIN}setAccountTakedown`;
  for (const applied of [true, false])
    await t.test(applied ? "takedown" : "reversal", async (sub) => {
      const { did } = await newAccount();
      const transferId = await startMove(did);
      const setAsFleet = (value) =>
        run("setAccountTakedown", { did, applied: value });
      if (!applied) await setAsFleet(true);
      const calls = watchPds(sub);
      const before = await everything();
      const refused = await send(ofSource, procedure, { did, applied });
      assert.deepEqual(
        [refused.status, JSON.parse(refused.text)],
        [409, { error: "MigrationPending", message }],
      );
      const form = await send(ofSource, "/admin/accounts/takedown", {
        did,
        target: did,
        applied: String(applied),
      });
      assert.equal(form.status, 303);
      assert.equal(
        new URL(form.location, applicationIssuer).searchParams.get("error"),
        message,
      );
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);

      // Who holds both PDSes, and a fleet administrator, change it as before.
      const ofBoth = await newOperator(HERE, ELSEWHERE);
      const changed = await send(ofBoth, procedure, { did, applied });
      assert.equal(changed.status, 200, changed.text);
      assert.equal((await read(did)).takedown.applied, applied);
      await setAsFleet(!applied);
      assert.equal((await read(did)).takedown.applied, !applied);

      await run("cancelAccountMove", { did, transferId });
      const after = await send(ofSource, procedure, { did, applied });
      assert.equal(after.status, 200, after.text);
      assert.equal((await read(did)).takedown.applied, applied);
    });

  await t.test("a move that starts during the request", async () => {
    const [moving, { did }] = [await newAccount(), await newAccount()];
    await startMove(moving.did);
    const operations = "migration:operations";
    const move = await world.db.get(operations, `migrate:${moving.did}`);
    const { status } = await interrupted(
      2,
      () => world.db.set(operations, `migrate:${did}`, { ...move, did }),
      () => send(ofSource, procedure, { did, applied: true }),
    );
    assert.equal(status, 409);
    assert.equal((await read(did)).takedown.applied, false);
    await world.db.delete(operations, `migrate:${did}`);
  });
});

test("an administrator's move tells an operator of one of its PDSes no more than the account page does", async () => {
  const { did } = await newAccount();
  const transferId = await startMove(did);
  const before = await everything();
  const refusals = async (operator, targetHostId) => {
    const answers = [];
    for (const [method, body] of [
      ["moveAccount", { did, transferId, targetHostId }],
      ["cancelAccountMove", { did, transferId }],
    ]) {
      const { status, text } = await send(
        operator,
        `/xrpc/${ADMIN}${method}`,
        body,
      );
      assert.equal(status, 403, method);
      answers.push(JSON.parse(text).message);
    }
    return answers;
  };
  const statusFor = (operator) =>
    world.call(`${ADMIN}getAccountMove`, {
      headers: { cookie: operator.cookie },
      query: { did },
    });

  const ofSource = await newOperator(HERE);
  const notBoth = "You do not administer both PDSes of this move";
  assert.deepEqual(await refusals(ofSource, HERE), [notBoth, notBoth]);
  assert.deepEqual(await refusals(ofSource, ELSEWHERE), [
    "That PDS is not one you administer",
    notBoth,
  ]);
  const { status, body } = await statusFor(ofSource);
  assert.equal(status, 200);
  assert.deepEqual(
    [body.move.sourceHostId, body.move.targetHostId, body.move.otherPds],
    [HERE, null, true],
  );
  const page = await world.request(
    `/admin/accounts/${encodeURIComponent(did)}`,
    { headers: { cookie: ofSource.cookie } },
  );
  assert.match(page.text, /data-testid="account-move"/);
  assert.doesNotMatch(page.text, /pds2|\/admin\/accounts\/move/);

  const ofDestination = await newOperator(ELSEWHERE);
  assert.deepEqual(await refusals(ofDestination, ELSEWHERE), [
    NOT_YOURS,
    NOT_YOURS,
  ]);
  assert.equal((await statusFor(ofDestination)).status, 403);
  assert.deepEqual(await everything(), before);
});

test("a takedown during the owner's own request for a move stops it before anything is saved", async () => {
  const account = await newAccount();
  const { did } = account;
  const authorization = bearer(account.accessJwt);
  const since = world.mails.length;
  await world.succeeds("org.hypercerts.entryway.migration.requestMigration", {
    authorization,
    body: { pdsId: ELSEWHERE },
  });
  const token = tokenIn(await world.mailAfter(since, account.email));
  const setTakedown = (takedown_ref) =>
    world.db.update(
      "accounts",
      { takedown_ref },
      eq(world.db.tables.accounts.did, did),
    );
  const isSaved = async () =>
    Boolean(await world.db.get("migration:operations", `migrate:${did}`));
  const refusals = [];
  for (let position = 1; ; position += 1) {
    let saved = false;
    const answer = await interrupted(
      position,
      async () => {
        saved = await isSaved();
        if (!saved) await setTakedown("case-1");
      },
      () =>
        world.call("com.atproto.server.createAccount", {
          authorization,
          body: { did, pdsId: ELSEWHERE, token },
        }),
    );
    if (answer === undefined || saved) break;
    assert.equal(answer.status, 401, `before transaction ${position}`);
    assert.equal(await isSaved(), false);
    await setTakedown(null);
    refusals.push(answer.body.error);
  }
  // The last one is the transaction that would have saved the move.
  assert.equal(refusals.at(-1), "AccountTakedown");
  assert.ok(await isSaved());
});

test("an administrator removes a backup address by making it the primary one for a moment", async () => {
  const { did, email } = await newAccount();
  const backup = `former-operator${(counter += 1)}@example.com`;
  await world.db.insert("backup_emails", {
    email: backup,
    did,
    created_at: new Date().toISOString(),
  });
  const storage = createAccountStorage(world.db, async () => true);
  await storage.reserveEmail(backup, did, "backup");
  assert.deepEqual((await read(did)).backupEmails, [backup]);
  const recover = async () => {
    await forgetRequests();
    const since = world.mails.length;
    const browser = newBrowser();
    const { text } = await browser.open("/recover");
    await browser.open("/recover/request", {
      ...browser.hidden(text),
      email: backup,
    });
    await world.mail.retryPending();
    return world.mails.slice(since).map(({ recipient }) => recipient);
  };
  assert.deepEqual(await recover(), [backup]);

  await run("setAccountTakedown", { did, applied: true });
  assert.deepEqual(await recover(), []);
  for (const address of [backup, email])
    await run("updateAccountEmail", { did, email: address });
  const pass = "a password for the user";
  await run("updateAccountPassword", { did, password: pass });
  await run("setAccountTakedown", { did, applied: false });
  const after = await read(did);
  assert.deepEqual([after.email, after.backupEmails], [email, []]);
  assert.deepEqual(await recover(), []);

  // The user confirms the address with the new password, and signs in.
  const browser = newBrowser();
  const form = await browser.open("/recover/email");
  const since = world.mails.length;
  const asked = await browser.open("/recover/email/start", {
    ...browser.hidden(form.text),
    identifier: did,
    password: pass,
    email,
  });
  await browser.open("/recover/email/confirm", {
    ...browser.hidden(asked.text),
    token: otpIn(await world.mailAfter(since, email)),
  });
  await browser.signIn(email, did);
  assert.ok(await browser.reaches(after));
});

/** Every change of invite codes that an operator can make. The request names a
 * PDS or a code, and the account that owns the code. */
const inviteChanges = {
  creation: {
    paths: [`/xrpc/${ADMIN}createInviteCodes`, "/admin/invites/create"],
    bodies: ({ hostId, did }) => [
      { useCount: 1, hostId, forAccounts: [did] },
      { useCount: "1", codeCount: "1", hostId, forAccount: did },
    ],
    // The PDS is named in the request, so the operator is told.
    refusal: [403, "That PDS is not one you administer"],
  },
  disabling: {
    paths: [`/xrpc/${ADMIN}disableInviteCodes`, "/admin/invites/disable"],
    bodies: ({ code }) => [{ codes: [code] }, { code }],
  },
  "disabling by account": {
    paths: [`/xrpc/${ADMIN}disableInviteCodes`],
    bodies: ({ did }) => [{ accounts: [did] }],
  },
};
/** An account on `hostId`, and a code bound to that PDS which belongs to it. */
async function accountWithCode(hostId) {
  const { did } = await newAccount();
  if (hostId !== HERE) await place(did, hostId);
  const { codes } = await run("createInviteCodes", {
    useCount: 1,
    hostId,
    forAccounts: [did],
  });
  return { did, hostId, code: codes[0].codes[0] };
}
const codesOf = async (did) =>
  (await world.db.list("entryway:invites"))
    .map(({ value }) => value)
    .filter(({ forAccount }) => forAccount === did);

test("an operator changes the invite codes of a granted PDS only, and is told of no other", async (t) => {
  for (const [name, { paths, bodies, refusal }] of Object.entries(
    inviteChanges,
  ))
    for (const [way, path] of paths.entries())
      await t.test(`${name} at ${path}`, async () => {
        const isForm = path.startsWith("/admin/");
        const ask = (operator, about) =>
          send(operator, path, bodies(about)[way]);
        const isMade = async ({ did, code }) =>
          name === "creation"
            ? (await codesOf(did)).length === 2
            : (await world.db.get("entryway:invites", code)).disabled;
        const assertLeftAlone = (answer, about) => {
          if (refusal) {
            assert.equal(answer.status, refusal[0], about);
            assert.ok(answer.text.includes(refusal[1]), about);
          } else assert.equal(answer.status, isForm ? 303 : 200, about);
        };
        const list = () => world.db.list("entryway:invites");

        // Of another PDS, and of none: one answer.
        const operator = await newOperator(HERE);
        const foreign = await accountWithCode(ELSEWHERE);
        const own = await accountWithCode(HERE);
        let before = await list();
        const answer = await ask(operator, foreign);
        assertLeftAlone(answer, "another PDS");
        assert.deepEqual(
          await ask(operator, {
            did: UNKNOWN,
            hostId: "pds9",
            code: "spike-unknown",
          }),
          answer,
        );
        assert.deepEqual(await list(), before);

        // The PDS is revoked before the sign-in is read, or before the change.
        await operator.grant(ELSEWHERE);
        for (const position of [1, 2]) {
          const lost = await interrupted(
            position,
            () => operator.revoke(HERE),
            () => ask(operator, own),
          );
          assertLeftAlone(lost, `before transaction ${position}`);
          await operator.grant(HERE);
          assert.deepEqual(await list(), before);
        }
        const made = await ask(operator, own);
        assert.equal(made.status, isForm ? 303 : 200, made.text);
        assert.ok(await isMade(own));

        // The account moves away: its code stays one of the first PDS.
        const moved = await accountWithCode(HERE);
        await place(moved.did, ELSEWHERE);
        before = await list();
        await ask(await newOperator(ELSEWHERE), moved);
        assert.deepEqual(await list(), before);
        await ask(await newOperator(HERE), moved);
        assert.equal(await isMade(moved), name !== "creation");
      });
});

test("an operator who becomes a fleet administrator during the request changes no invite code", async (t) => {
  const foreign = await accountWithCode(ELSEWHERE);
  const own = await accountWithCode(HERE);
  const list = () => world.db.list("entryway:invites");
  const isDisabled = async ({ code }) =>
    (await world.db.get("entryway:invites", code)).disabled;
  const requests = {
    createInviteCodes: { useCount: 1, hostId: HERE, forAccounts: [own.did] },
    disableInviteCodes: { codes: [own.code], accounts: [foreign.did] },
  };
  for (const [name, body] of Object.entries(requests))
    await t.test(name, async () => {
      const statuses = [];
      for (let position = 1; ; position += 1) {
        const operator = await newOperator(HERE);
        const before = await list();
        const answer = await interrupted(
          position,
          () => store.addAdmin(operator.did, null),
          () => send(operator, `/xrpc/${ADMIN}${name}`, body),
        );
        // Nothing interrupted this one, so it made the change.
        if (answer === undefined) break;
        assert.deepEqual(
          await list(),
          before,
          `before transaction ${position}`,
        );
        statuses.push(answer.status);
      }
      assert.deepEqual(statuses, [401, 403]);
      assert.equal(await isDisabled(foreign), false);
    });
  assert.equal(await isDisabled(own), true);
});

test("an operator's codes for an owner who is named again count together", async () => {
  const { did } = await newAccount();
  const operator = await newOperator(HERE);
  const create = (codeCount) =>
    send(operator, `/xrpc/${ADMIN}createInviteCodes`, {
      useCount: 1,
      codeCount,
      hostId: HERE,
      forAccounts: [did, did],
    });
  assert.equal((await create(51)).status, 400);
  assert.deepEqual(await codesOf(did), []);
  assert.equal((await create(50)).status, 200);
  assert.equal((await codesOf(did)).length, 100);
});

test("every change that is opened to operators is one of those above", async () => {
  const operator = await newOperator(HERE);
  const opened = [];
  for (const { route } of world.app._router.stack) {
    const path = route?.path;
    if (
      typeof path !== "string" ||
      !route.methods.post ||
      !(path.startsWith("/admin/") || path.startsWith(`/xrpc/${ADMIN}`)) ||
      ["/admin/login", "/admin/logout"].includes(path)
    )
      continue;
    const { status, text } = await send(
      operator,
      path.replace(/:\w+/, "pds1"),
      {},
    );
    if (/for fleet administrators/.test(text)) continue;
    // These take the shared password only.
    if (status === 401)
      assert.match(path, /pds-registry|reconcile|registerScopeReference/);
    else opened.push(path);
  }
  assert.deepEqual(
    opened.sort(),
    [
      ...new Set([
        ...Object.values(changes).flatMap(({ method, form }) => [
          `/xrpc/${ADMIN}${method}`,
          ...(form ? [`/admin/accounts/${form}`] : []),
        ]),
        ...Object.values(inviteChanges).flatMap(({ paths }) => paths),
      ]),
    ].sort(),
  );
});

/** Two accounts of one person, with one mailbox: one on each PDS. */
async function twoAccounts() {
  const inside = await newAccount();
  const label = `managed${(counter += 1)}`;
  const since = world.mails.length;
  const email = `${label}@example.com`;
  await world.succeeds("org.hypercerts.entryway.signup.requestCode", {
    body: { email },
  });
  const outside = await world.succeeds("com.atproto.server.createAccount", {
    body: {
      email,
      handle: `${label}.example.test`,
      password,
      pdsId: ELSEWHERE,
      verificationCode: otpIn(await world.mailAfter(since, email)),
    },
  });
  const storage = createAccountStorage(world.db, async () => true);
  const { userId } = await storage.getVerifiedBinding(inside.did);
  const shared = { did: outside.did, email: inside.email, userId };
  await world.db.transact(async () => {
    const row = await storage.getByDid(outside.did);
    assert.equal(row.pdsId, ELSEWHERE);
    await storage.releaseEmail(email, outside.did, "primary");
    await storage.unbindAccount(outside.did);
    await storage.saveAccount({ ...row, email: inside.email });
    await storage.reserveEmail(inside.email, outside.did, "primary", userId);
    await storage.bindVerifiedIdentity(shared);
  });
  return { inside, outside: { ...outside, email: inside.email }, userId };
}

/** A browser without a session. */
function newBrowser() {
  const jar = new Map();
  const open = async (path, fields) => {
    const { status, headers, text } = await world.request(path, {
      method: fields ? "POST" : "GET",
      headers: {
        cookie: [...jar].map((pair) => pair.join("=")).join("; "),
        origin: world.config.issuer,
        ...(fields
          ? { "content-type": "application/x-www-form-urlencoded" }
          : {}),
      },
      body: fields ? new URLSearchParams(fields).toString() : undefined,
    });
    for (const line of headers["set-cookie"] ?? []) {
      const [pair] = line.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return { status, location: headers.location, text };
  };
  const hidden = (html) =>
    Object.fromEntries(
      [
        ...html.matchAll(
          /<input type="hidden" name="(flow|csrf|challengeId|email)" value="([^"]*)"/g,
        ),
      ].map(([, name, value]) => [name, value]),
    );
  /** Proves the mailbox with an emailed code, from a page that asks for the
   * address. */
  const prove = async (page, email) => {
    const since = world.mails.length;
    const asked = await open("/auth/email", { ...hidden(page.text), email });
    const otp = otpIn(await world.mailAfter(since, email));
    return open("/auth/verify", { ...hidden(asked.text), otp });
  };
  return {
    open,
    hidden,
    prove,
    hasSession: () =>
      [...jar.keys()].some((name) => /session_token/.test(name)),
    /** Signs in with an emailed code, and chooses an account when asked. */
    async signIn(email, did) {
      const verified = await prove(await open("/login"), email);
      if (/action="\/auth\/select"/.test(verified.text))
        await open("/auth/select", { ...hidden(verified.text), did });
    },
    /** Whether the account console opens for the account. */
    async reaches({ did, handle }) {
      const { status, text } = await open(
        `/account?did=${encodeURIComponent(did)}`,
      );
      return status === 200 && text.includes(handle);
    },
  };
}
const sessionsOf = async (userId) =>
  (
    await world.db.read("session", {
      where: eq(world.db.tables.session.userId, userId),
    })
  ).length;
/** Starts to authorize a new OAuth client in the browser. The client asks for
 * all that Entryway lets an app do. */
async function startAuthorization(browser) {
  const scope =
    "atproto account:email?action=manage account:status?action=manage identity:*";
  const clientId = `http://localhost?scope=${encodeURIComponent(scope)}`;
  const client = await createOAuthClient(world, {
    clientId,
    redirectUri: "http://127.0.0.1/",
    scope,
  });
  const { body, verifier } = await client.push();
  const query = new URLSearchParams({
    client_id: clientId,
    request_uri: body.request_uri,
  });
  const page = await browser.open(`/oauth/authorize?${query}`);
  return { client, verifier, page };
}
const follow = (browser, { location }) => {
  const { pathname, search } = new URL(location, applicationIssuer);
  return browser.open(`${pathname}${search}`);
};
/** Headers with an OAuth token of the account, which is remembered in the
 * browser. */
async function oauthCredential(browser, did) {
  const { client, verifier, page } = await startAuthorization(browser);
  const chosen = await browser.open("/auth/remembered-login", {
    ...browser.hidden(page.text),
    did,
  });
  const consent = await follow(browser, chosen);
  const { location } = await browser.open("/auth/consent", {
    ...browser.hidden(consent.text),
    did,
    acknowledge: "acknowledged",
    decision: "approve",
  });
  const code = new URL(location).searchParams.get("code");
  const { body } = await client.exchange({ code, verifier });
  const token = body.access_token;
  return async (nsid) => ({
    authorization: `DPoP ${token}`,
    dpop: await client.dpop(`${applicationIssuer}/xrpc/${nsid}`, "POST", {
      token,
    }),
  });
}
/** Gives both accounts a credential of each kind besides the password session
 * of their sign-up. */
const issueCredentials = async (...accounts) => {
  for (const { did } of accounts) {
    await issueToken(did);
    await world.db.set("oauth:grants", did, [["client", {}]]);
    await world.db.set("oauth:device-accounts", `device/${did}`, {
      did,
      deviceId: "device",
      membershipId: randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
};
const credentialsOf = async (did) => {
  const { credentials } = await read(did);
  return {
    token: Boolean(await tokenOf(did)),
    grant: Boolean(await world.db.get("oauth:grants", did)),
    device: Boolean(
      await world.db.get("oauth:device-accounts", `device/${did}`),
    ),
    passwordSessions: credentials.passwordSessions,
  };
};
const NO_CREDENTIALS = {
  token: false,
  grant: false,
  device: false,
  passwordSessions: 0,
};
const revoking = [
  "takedown",
  "password set",
  "session revocation",
  "deactivation",
  "email change",
  "deletion",
];

test("an operator's change ends all that belongs to the account and leaves the browser sign-in, which a fleet administrator's ends", async (t) => {
  for (const name of revoking)
    for (const [who, stays] of [
      ["an operator", true],
      ["a fleet administrator", false],
    ])
      await t.test(`${name} by ${who}`, async () => {
        const { method, input, prepare } = changes[name];
        const { inside, outside, userId } = await twoAccounts();
        await issueCredentials(inside, outside);
        const everyCredential = await credentialsOf(outside.did);
        assert.deepEqual(await credentialsOf(inside.did), everyCredential);
        const browser = newBrowser();
        for (const { did } of [inside, outside])
          await browser.signIn(inside.email, did);
        assert.ok(await browser.reaches(inside));
        assert.ok(await browser.reaches(outside));
        const sessions = await sessionsOf(userId);
        assert.ok(sessions > 0);

        const caller = stays ? await newOperator(HERE) : asFleet();
        const body = { did: inside.did, ...input, ...(await prepare?.()) };
        const answer = await send(caller, `/xrpc/${ADMIN}${method}`, body);
        assert.equal(answer.status, 200, answer.text);

        assert.deepEqual(await credentialsOf(inside.did), NO_CREDENTIALS);
        assert.deepEqual(await credentialsOf(outside.did), everyCredential);
        assert.equal(await sessionsOf(userId), stays ? sessions : 0);
        assert.equal(await browser.reaches(outside), stays);
        // The browser was a remembered device of the account, and is no more.
        assert.equal(await browser.reaches(inside), false);
      });
});

test("what an operator is shown does not depend on an account of the same person elsewhere", async (t) => {
  const ways = revoking.flatMap((name) => [
    [name, "procedure"],
    ...(changes[name].form ? [[name, "form"]] : []),
  ]);
  for (const [name, way] of ways)
    await t.test(`${name} by ${way}`, async () => {
      const { method, form, input } = changes[name];
      const operator = await newOperator(HERE);
      const shown = async (account) => {
        const email =
          name === "email change"
            ? { email: `next.${account.handle.split(".")[0]}@example.com` }
            : {};
        const body = { did: account.did, ...input, ...email };
        const change =
          way === "form"
            ? [
                `/admin/accounts/${form}`,
                { target: account.did, confirm: account.handle, ...body },
              ]
            : [`/xrpc/${ADMIN}${method}`, body];
        const answers = [await send(operator, ...change)];
        // A repeat, whose answer can depend on what the first one left.
        answers.push(await send(operator, ...change));
        for (const path of [
          `/xrpc/${ADMIN}getAccount?did=${account.did}`,
          `/admin/accounts/${encodeURIComponent(account.did)}`,
        ])
          answers.push(
            await world.request(path, { headers: { cookie: operator.cookie } }),
          );
        const label = account.handle.split(".")[0];
        return answers.map(({ status, text, location = "" }) => [
          status,
          `${location} ${text}`
            .replaceAll(account.did, "DID")
            .replaceAll(encodeURIComponent(account.did), "DID")
            .replaceAll(label, "LABEL")
            .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID")
            .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME"),
        ]);
      };
      const alone = await newAccount();
      const { inside, outside } = await twoAccounts();
      await issueCredentials(alone, inside, outside);
      const [first, second] = [await shown(alone), await shown(inside)];
      assert.equal(first[0][0], way === "form" ? 303 : 200);
      if (way === "form") assert.match(first[0][1], /[?&]notice=/);
      assert.deepEqual(second, first);
      for (const [, text] of second)
        assert.ok(
          !text.includes(outside.did) && !text.includes(outside.handle),
        );
    });
});

/** The bodies that let the holder of a credential of the account get as far as
 * a mailed code allows. */
const ownRequests = async ({ did, email }, handle, pass) => {
  const token = "none.00000000";
  const operation = await plc.createUpdateOp(
    world.directory.get(did).at(-1),
    await Secp256k1Keypair.import(world.config.plcRotationKeyHex),
    (current) => current,
  );
  return {
    "com.atproto.identity.signPlcOperation": { token },
    "com.atproto.identity.submitPlcOperation": { operation },
    "com.atproto.identity.updateHandle": { handle },
    "com.atproto.server.confirmEmail": { email, token },
    "com.atproto.server.createAccount": { did, pdsId: ELSEWHERE, token },
    "com.atproto.server.createAppPassword": { name: "its own app" },
    "com.atproto.server.deleteAccount": { did, password: pass, token },
    "com.atproto.server.revokeAppPassword": { name: "its own app" },
    "com.atproto.server.updateEmail": { email: "next@example.com", token },
    "org.hypercerts.entryway.migration.requestMigration": { pdsId: ELSEWHERE },
  };
};
const DEACTIVATE = "/xrpc/com.atproto.server.deactivateAccount";
/** Sends every POST that the application takes, with a credential of `account`:
 * once about `other`, and once about the account itself. None may change
 * `other` or end a browser session of the person. Answers with the methods that
 * accepted the credential for the account itself. */
async function sendEverything({ account, other, credential, pass }) {
  const storage = createAccountStorage(world.db, async () => true);
  const otherState = async () => {
    const binding = await storage.getVerifiedBinding(other.did);
    return {
      row: await storage.getByDid(other.did),
      binding,
      sessions: await sessionsOf(binding.userId),
      token: await tokenOf(other.did),
    };
  };
  const before = await otherState();
  assert.ok(before.sessions > 0);
  const credentials = await credentialsOf(other.did);
  const label = `managed${(counter += 1)}`;
  const handle = `${label}.example.test`;
  const bodies = await ownRequests(account, handle, pass);
  const paths = new Set(
    world.app._router.stack
      .filter(({ route }) => route?.methods.post)
      .map(({ route }) => String(route.path).replace(/:\w+/g, HERE)),
  );
  for (const nsid of Object.keys(bodies)) assert.ok(paths.has(`/xrpc/${nsid}`));
  // It ends the credential, so it comes last.
  assert.ok(paths.delete(DEACTIVATE));
  const accepted = [];
  for (const path of [...paths, DEACTIVATE]) {
    const nsid = path.replace("/xrpc/", "");
    const body = bodies[nsid] ?? {};
    for (const sent of [{ ...body, did: other.did }, body]) {
      await forgetRequests();
      const { status, headers } = await world.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(await credential(nsid)),
        },
        body: JSON.stringify(sent),
      });
      assert.doesNotMatch(String(headers["set-cookie"]), /session_token/, path);
      assert.deepEqual(await otherState(), before, path);
      if (sent === body && status === 200) accepted.push(nsid);
    }
  }
  assert.deepEqual(await credentialsOf(other.did), credentials);
  if (accepted.includes("com.atproto.identity.updateHandle"))
    account.handle = handle;
  return accepted.sort();
}

/** What a password session of `account` cannot do to `other`, or to `person`,
 * a browser that is signed in with the mailbox of `other`. It leaves the
 * account active. */
async function assertConfinedTo(account, other, pass, person) {
  const signIn = (identifier) =>
    world.call("com.atproto.server.createSession", {
      body: { identifier, password: pass },
    });
  const opened = await signIn(account.did);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers["set-cookie"], undefined);
  assert.equal(opened.body.did, account.did);
  for (const identifier of [other.did, other.handle, other.email])
    assert.equal((await signIn(identifier)).status, 401, identifier);

  const authorization = bearer(opened.body.accessJwt);
  const before = [await read(other.did), await credentialsOf(other.did)];
  const about = async (nsid, options) => {
    const answer = await world.call(nsid, { authorization, ...options });
    const text = JSON.stringify(answer.body) ?? "";
    assert.ok(!text.includes(other.did), nsid);
    assert.ok(!text.includes(other.handle), nsid);
    assert.equal(answer.headers["set-cookie"], undefined, nsid);
    return answer.status;
  };
  for (const nsid of [
    "com.atproto.server.getSession",
    "com.atproto.server.listAppPasswords",
    "com.atproto.server.getAccountInviteCodes",
  ])
    assert.equal(await about(nsid), 200, nsid);
  const { did } = other;
  for (const [nsid, options] of [
    [`${ADMIN}getAccount`, { query: { did } }],
    [`${ADMIN}listAccounts`, {}],
    ["org.hypercerts.entryway.migration.getStatus", { body: { did } }],
    [
      "com.atproto.server.deleteAccount",
      { body: { did, password: pass, token: "none.00000000" } },
    ],
    ["com.atproto.admin.updateAccountPassword", { body: { did, password } }],
    [
      "com.atproto.admin.updateAccountEmail",
      { body: { account: did, email: "x@example.com" } },
    ],
  ])
    assert.ok((await about(nsid, options)) >= 400, nsid);
  // Its own changes stay its own.
  assert.equal(
    await about("com.atproto.server.createAppPassword", {
      body: { name: "an app" },
    }),
    200,
  );
  assert.deepEqual(
    [await read(other.did), await credentialsOf(other.did)],
    before,
  );
  // No browser session comes of it, neither from the token nor the password.
  const console = await world.request("/account", {
    headers: { authorization },
  });
  assert.equal(console.status, 303);
  assert.match(console.headers.location, /^\/login/);

  const accepted = await sendEverything({
    account,
    other,
    pass,
    credential: () => ({ authorization }),
  });
  assert.ok(accepted.includes("com.atproto.server.deactivateAccount"));
  assert.equal((await read(account.did)).status, "deactivated");
  assert.ok(await person.reaches(other));
  assert.equal(await person.reaches(account), false);
  const again = await signIn(account.did);
  await world.succeeds("com.atproto.server.activateAccount", {
    authorization: bearer(again.body.accessJwt),
    body: {},
  });
}

test("a password that an operator sets opens that account only, and no browser sign-in", async () => {
  const { inside, outside } = await twoAccounts();
  const person = newBrowser();
  for (const { did } of [inside, outside])
    await person.signIn(outside.email, did);
  const operator = await newOperator(HERE);
  const pass = "a password known to the operator";
  const set = await send(operator, `/xrpc/${ADMIN}updateAccountPassword`, {
    did: inside.did,
    password: pass,
  });
  assert.equal(set.status, 200);
  await assertConfinedTo(inside, outside, pass, person);

  // The page that takes a main password serves unconfirmed addresses only.
  const browser = newBrowser();
  const since = world.mails.length;
  const { text } = await browser.open("/recover/email");
  const refused = await browser.open("/recover/email/start", {
    ...browser.hidden(text),
    identifier: inside.did,
    password: pass,
    email: "operator-mailbox@example.com",
  });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /already confirmed/);
  await world.mail.retryPending();
  assert.equal(world.mails.length, since);
  assert.equal(browser.hasSession(), false);
  assert.equal((await read(inside.did)).email, inside.email);
});

test("an address that an operator sets opens that account only, and the person's mailbox still opens the other", async () => {
  const { inside, outside } = await twoAccounts();
  const person = newBrowser();
  for (const { did } of [inside, outside])
    await person.signIn(outside.email, did);
  const operator = await newOperator(HERE);
  const mailbox = `operator${(counter += 1)}@example.com`;
  const pass = "a password known to the operator";
  for (const [method, body] of [
    ["updateAccountEmail", { email: mailbox }],
    ["updateAccountPassword", { password: pass }],
  ])
    assert.equal(
      (
        await send(operator, `/xrpc/${ADMIN}${method}`, {
          did: inside.did,
          ...body,
        })
      ).status,
      200,
      method,
    );
  await assertConfinedTo(inside, outside, pass, person);

  // The operator confirms the mailbox with the password, and signs in with it.
  const theirs = newBrowser();
  const form = await theirs.open("/recover/email");
  const since = world.mails.length;
  const asked = await theirs.open("/recover/email/start", {
    ...theirs.hidden(form.text),
    identifier: inside.did,
    password: pass,
    email: mailbox,
  });
  assert.equal(asked.status, 200);
  const confirmed = await theirs.open("/recover/email/confirm", {
    ...theirs.hidden(asked.text),
    token: otpIn(await world.mailAfter(since, mailbox)),
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal((await read(inside.did)).emailConfirmed, true);
  await theirs.signIn(mailbox, inside.did);
  assert.ok(await theirs.reaches(inside));
  assert.equal(await theirs.reaches(outside), false);

  const anew = newBrowser();
  await anew.signIn(outside.email, outside.did);
  assert.ok(await anew.reaches(outside));
  assert.equal(await anew.reaches(inside), false);
});

/** All that an operator can try to sign in as the account with an address and a
 * password of the operator's choice, and how far each step gets. `signedInAs`
 * is the DID that an OAuth client is told, which is what the console goes by. */
async function takeOver(operator, { did }) {
  const mailbox = `operator${(counter += 1)}@example.com`;
  const pass = "a password known to the operator";
  const change = async (method, body) =>
    (await send(operator, `/xrpc/${ADMIN}${method}`, { did, ...body })).status;
  const steps = {
    address: await change("updateAccountEmail", { email: mailbox }),
    password: await change("updateAccountPassword", { password: pass }),
    session: await signInStatus(did, pass),
  };
  const browser = newBrowser();
  const page = await browser.open("/recover/email");
  const since = world.mails.length;
  const asked = await browser.open("/recover/email/start", {
    ...browser.hidden(page.text),
    identifier: did,
    password: pass,
    email: mailbox,
  });
  steps.mailbox = asked.status === 200;
  if (steps.mailbox)
    await browser.open("/recover/email/confirm", {
      ...browser.hidden(asked.text),
      token: otpIn(await world.mailAfter(since, mailbox)),
    });
  await browser.signIn(mailbox, did);
  const { status } = await browser.open(
    `/account?did=${encodeURIComponent(did)}`,
  );
  steps.signedInAs = null;
  if (status === 200) {
    const credential = await oauthCredential(browser, did);
    const { authorization } = await credential("any.method");
    steps.signedInAs = decodeJwt(authorization.replace("DPoP ", "")).sub;
  }
  return steps;
}

test("an operator who can sign in as an account by its address and password cannot do so for one with a role in the console", async (t) => {
  await t.test("an account without a role", async () => {
    const account = await newAccount();
    assert.deepEqual(await takeOver(await newOperator(HERE), account), {
      address: 200,
      password: 200,
      session: 200,
      mailbox: true,
      signedInAs: account.did,
    });
  });
  for (const who of [
    "a fleet administrator",
    "an operator who holds another PDS",
  ])
    await t.test(who, async () => {
      const account = await newAccount();
      const operator = await roles[who](account.did, [HERE]);
      assert.deepEqual(await takeOver(operator, account), {
        address: 403,
        password: 403,
        session: 401,
        mailbox: false,
        signedInAs: null,
      });
      // Its owner notices nothing.
      assert.equal(await signInStatus(account.did, password), 200);
      const owner = newBrowser();
      await owner.signIn(account.email, account.did);
      assert.ok(await owner.reaches(account));
    });
});

test("no credential of an account ends the person's browser sign-in or changes another account", async (t) => {
  const passwordSession = async ({ did }, pass) => {
    const { accessJwt } = await world.succeeds(
      "com.atproto.server.createSession",
      { body: { identifier: did, password: pass } },
    );
    return () => ({ authorization: bearer(accessJwt) });
  };
  // What each credential can do without a code from the mailbox.
  const every = [
    "com.atproto.identity.submitPlcOperation",
    "com.atproto.identity.updateHandle",
    "com.atproto.server.requestEmailConfirmation",
    // It takes no credential.
    "com.atproto.server.reserveSigningKey",
  ];
  const ofPds = [
    ...every,
    "com.atproto.identity.requestPlcOperationSignature",
    "com.atproto.server.activateAccount",
    "com.atproto.server.createAppPassword",
    "com.atproto.server.deactivateAccount",
    "com.atproto.server.requestAccountDelete",
    "com.atproto.server.requestEmailUpdate",
    "com.atproto.server.revokeAppPassword",
  ];
  const credentials = {
    "a main-password session": {
      credential: (account) => passwordSession(account, password),
      accepts: [...ofPds, "org.hypercerts.entryway.migration.requestMigration"],
    },
    "an app password": {
      credential: async (account) => {
        const main = await passwordSession(account, password);
        const { password: app } = await world.succeeds(
          "com.atproto.server.createAppPassword",
          { ...main(), body: { name: "an app" } },
        );
        return passwordSession(account, app);
      },
      accepts: [...every, "com.atproto.server.revokeAppPassword"],
    },
    "a token of its PDS": {
      credential: (account) => async (nsid) => ({
        authorization: bearer(await world.serviceToken(account.did, nsid)),
      }),
      accepts: ofPds,
    },
    "an OAuth token": {
      credential: ({ did }, browser) => oauthCredential(browser, did),
      accepts: [
        ...every,
        "com.atproto.identity.requestPlcOperationSignature",
        "com.atproto.server.deactivateAccount",
      ],
    },
  };
  for (const [name, { credential, accepts }] of Object.entries(credentials))
    await t.test(name, async () => {
      const { inside, outside } = await twoAccounts();
      await issueCredentials(outside);
      const person = newBrowser();
      for (const { did } of [inside, outside])
        await person.signIn(outside.email, did);
      const accepted = await sendEverything({
        account: inside,
        other: outside,
        pass: password,
        credential: await credential(inside, person),
      });
      assert.deepEqual(accepted, [...accepts].sort());
      assert.ok(await person.reaches(outside));
    });
});

test("a sign-in that is not finished does not open an account that was closed to its browsers", async (t) => {
  const closers = {
    ...Object.fromEntries(
      [
        "password set",
        "session revocation",
        "deactivation",
        "email change",
      ].map((name) => [
        `${name} by an operator`,
        async ({ did }) => {
          const { method, input, prepare } = changes[name];
          const body = { did, ...input, ...(await prepare?.()) };
          const operator = await newOperator(HERE);
          return send(operator, `/xrpc/${ADMIN}${method}`, body);
        },
      ]),
    ),
    "deactivation with a token": ({ accessJwt }) =>
      world.call("com.atproto.server.deactivateAccount", {
        authorization: bearer(accessJwt),
        body: {},
      }),
  };
  // Where the person is: at the choice of an account, or past it, at the
  // consent for the other account, from which the choice can still change.
  const places = {
    "the choice of an account": async (browser, { email }) =>
      browser.prove(await browser.open("/login"), email),
    "the consent for the other account": async (browser, { email, did }) => {
      const { page } = await startAuthorization(browser);
      const choice = await browser.prove(page, email);
      const consent = await browser.open("/auth/select", {
        ...browser.hidden(choice.text),
        did,
      });
      assert.match(consent.text, /action="\/auth\/consent"/);
      return consent;
    },
  };
  for (const [point, stopAt] of Object.entries(places))
    for (const [name, close] of [
      ["nothing", undefined],
      ...Object.entries(closers),
    ])
      await t.test(`${name}, at ${point}`, async () => {
        const { inside, outside, userId } = await twoAccounts();
        const browser = newBrowser();
        const page = await stopAt(browser, outside);
        const sessions = await sessionsOf(userId);
        assert.ok(sessions > 0);
        if (close) assert.equal((await close(inside)).status, 200);
        await browser.open("/auth/select", {
          ...browser.hidden(page.text),
          did: inside.did,
        });
        assert.equal(await browser.reaches(inside), !close);
        assert.equal(await sessionsOf(userId), sessions);
        // The person starts again, and gets to the other account.
        if (close) await browser.signIn(outside.email, outside.did);
        if (close) assert.ok(await browser.reaches(outside));
      });
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq, isNotNull } from "drizzle-orm";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { ADMIN_SESSION_COOKIE } from "../../dist/src/features/admin/auth.js";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import {
  bearer,
  createProtocolWorld,
  password,
} from "../support/protocol-world.mjs";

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
  session = await store.createSession({
    did: ADMINISTRATOR,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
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

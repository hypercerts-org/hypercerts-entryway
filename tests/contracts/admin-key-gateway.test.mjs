import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { newAdminKey } from "../../dist/src/database/admin-key-digest.js";
import { createAdminKeyStore } from "../../dist/src/database/drizzle/admin-keys.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { createChangeProbes } from "../support/change-probes.mjs";
import { createProtocolWorld } from "../support/protocol-world.mjs";

// Delegated admin keys on the stock methods of the real application. What the
// store decides is in `admin-keys.test.mjs`, and that no other route takes a
// key is in `xrpc-security.test.mjs`.

const ADMIN = "org.hypercerts.entryway.admin.";
const FLEET = "did:plc:administratoraaaaaaaaaaa";
const UNKNOWN = "did:plc:nobodynobodynobodynobody";
const [HERE, ELSEWHERE] = ["pds1", "pds2"];
const DAY = 24 * 60 * 60_000;

const NOT_YOURS = {
  status: 403,
  body: {
    error: "Forbidden",
    message: "This account is not on a PDS you administer",
  },
};
const REFUSED = {
  status: 401,
  body: {
    error: "AuthRequired",
    message: "Administrator credentials required",
  },
};
const NOT_ALLOWED = {
  status: 403,
  body: {
    error: "Forbidden",
    message: "This key does not allow that method",
  },
};

let world, admins, groups, keys;
let forgetRequests, auditOf, everything, watchPds, place, interrupted;
let counter = 0;
before(async () => {
  world = await createProtocolWorld();
  ({ forgetRequests, auditOf, everything, watchPds, place, interrupted } =
    createChangeProbes(world));
  admins = createAdminStore(world.db);
  groups = createOperatorGroupStore(world.db);
  keys = createAdminKeyStore(world.db);
  await admins.addAdmin(FLEET, null);
});
after(async () => {
  await world?.close();
});

const newAccount = async () => {
  await forgetRequests();
  return world.signUp(`keyed${(counter += 1)}`);
};
const run = (name, body) =>
  world.succeeds(`${ADMIN}${name}`, { ...world.asAdmin(), body });
const basic = (password) =>
  `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
/** What a request answers, without its headers. */
const ask = async (password, { nsid, ...options }) => {
  const { status, body } = await world.call(nsid, {
    ...options,
    authorization: basic(password),
  });
  return { status, body };
};
/** A key that the shared password creates, for all methods when no preset is
 * named. */
const newKey = async ({ hostId = HERE, preset = "full" } = {}) => {
  const { key, secret } = await run("createAdminKey", {
    hostId,
    label: "a tool",
    preset,
    expiresAt: Date.now() + DAY,
  });
  return { ...key, secret };
};
/** A key made in the browser session of `did`. */
const newKeyOf = async (did) => {
  const session = await admins.createSession({ did });
  const { key, secret } = await world.succeeds(`${ADMIN}createAdminKey`, {
    headers: {
      cookie: `entryway_admin_session=${session.id}`,
      "x-admin-csrf": session.csrf,
    },
    body: {
      hostId: HERE,
      label: "a tool",
      preset: "full",
      expiresAt: Date.now() + DAY,
    },
  });
  return { ...key, secret };
};
/** An operator of `HERE`, alone in a group. */
const newOperator = async () => {
  const did = `did:plc:operator${(counter += 1)}`;
  const { id: group } = await groups.create(
    { name: did, description: null },
    null,
  );
  await groups.addMember(group, did, null);
  await groups.grantHost(group, HERE, null);
  return { did, group };
};

const subject = (did) => ({ $type: "com.atproto.admin.defs#repoRef", did });
const accountRow = async (did) =>
  (
    await world.db.read("accounts", {
      where: eq(world.db.tables.accounts.did, did),
    })
  )[0];
const codesOf = async (did) =>
  (await world.db.list("entryway:invites"))
    .map(({ value }) => value)
    .filter(({ forAccount }) => forAccount === did);

/** Every stock method that takes a key, as a request about an account. `isDone`
 * tells whether the request took effect. `by` are the presets besides `full`
 * that allow it. */
const requests = {
  "status read": {
    about: (did) => ({
      nsid: "com.atproto.admin.getSubjectStatus",
      query: { did },
    }),
    by: ["read", "moderation"],
  },
  takedown: {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: subject(did), takedown: { applied: true, ref: "c-1" } },
    }),
    by: ["moderation"],
    record: "admin-takedown",
    isDone: async ({ did }) =>
      (await accountRow(did)).takedown_ref === "c-1" &&
      world.stock.accounts.get(did).takedown.applied,
  },
  deactivation: {
    about: (did) => ({
      nsid: "com.atproto.admin.updateSubjectStatus",
      body: { subject: subject(did), deactivated: { applied: true } },
    }),
    by: ["moderation"],
    record: "admin-deactivate",
    isDone: async ({ did }) =>
      (await accountRow(did)).status === "deactivated" &&
      !world.stock.accounts.get(did).active,
  },
  "email change": {
    about: (account) => ({
      nsid: "com.atproto.admin.updateAccountEmail",
      body: { account, email: "changed.by.key@example.com" },
    }),
    by: ["account-write"],
    record: "admin-email-change",
    isDone: async ({ did }) =>
      (await accountRow(did)).email === "changed.by.key@example.com",
  },
  "password set": {
    about: (did) => ({
      nsid: "com.atproto.admin.updateAccountPassword",
      body: { did, password: "a password that a key set" },
    }),
    by: ["account-write"],
    record: "admin-password-set",
    isDone: async ({ did }) =>
      (
        await world.call("com.atproto.server.createSession", {
          body: { identifier: did, password: "a password that a key set" },
        })
      ).status === 200,
  },
  mail: {
    about: (recipientDid) => ({
      nsid: "com.atproto.admin.sendEmail",
      body: { recipientDid, senderDid: FLEET, content: "A notice by key" },
    }),
    by: ["account-write"],
    record: "admin-mail",
    isDone: async ({ email }) =>
      world.mails.some(
        ({ recipient, text }) =>
          recipient === email && text.includes("A notice by key"),
      ),
  },
  deletion: {
    about: (did) => ({
      nsid: "com.atproto.admin.deleteAccount",
      body: { did },
    }),
    by: ["account-write"],
    record: "admin-delete",
    isDone: async ({ did }) =>
      (await accountRow(did)).status === "deleted" &&
      !world.stock.accounts.has(did),
  },
  "invite code": {
    about: (forAccount) => ({
      nsid: "com.atproto.server.createInviteCode",
      body: { useCount: 1, forAccount },
    }),
    by: ["invite"],
    isDone: async ({ did }) =>
      (await codesOf(did)).map(({ hostId }) => hostId).join() === HERE,
  },
};
const changes = Object.entries(requests).filter(([, { isDone }]) => isDone);
/** Two accounts cannot have the address that the email change sets. */
const releaseAddress = async (did) => {
  if ((await accountRow(did)).email === "changed.by.key@example.com")
    await run("updateAccountEmail", {
      did,
      email: `released${(counter += 1)}@example.com`,
    });
};

test("a key does each thing to an account of its PDS, and the record names the key", async (t) => {
  const operator = await newOperator();
  for (const [creator, key] of [
    [null, await newKey()],
    [operator.did, await newKeyOf(operator.did)],
  ])
    for (const [name, { about, isDone, record }] of Object.entries(requests))
      await t.test(`${name}, key of ${creator ?? "the password"}`, async () => {
        const account = await newAccount();
        const answer = await ask(key.secret, about(account.did));
        assert.equal(answer.status, 200, JSON.stringify(answer.body));
        if (isDone) assert.ok(await isDone(account));
        const by = {
          actorDid: creator,
          actorRole: "delegated-key",
          keyId: key.id,
        };
        const records = (await auditOf(account.did)).map(
          ({ type, actorDid, actorRole, keyId }) => ({
            type,
            actorDid,
            actorRole,
            keyId,
          }),
        );
        assert.deepEqual(records, record ? [{ type: record, ...by }] : []);
        if (name === "invite code") {
          const [code] = await codesOf(account.did);
          assert.deepEqual(
            [code.createdByDid, code.createdByRole, code.createdByKeyId],
            [creator, by.actorRole, key.id],
          );
          const { codes } = await world.succeeds(`${ADMIN}listInviteCodes`, {
            ...world.asAdmin(),
            query: { hostId: HERE },
          });
          const listed = codes.find(
            ({ forAccount }) => forAccount === account.did,
          );
          assert.equal(listed.createdByKeyId, key.id);
        }
        if (name === "email change") await releaseAddress(account.did);
      });
});

test("an account elsewhere and an unknown one get one refusal from a key, and nothing changes", async (t) => {
  const key = await newKey();
  for (const [name, { about }] of Object.entries(requests))
    await t.test(name, async (sub) => {
      const { did, handle } = await newAccount();
      await place(did, ELSEWHERE);
      const calls = watchPds(sub);
      const before = await everything();
      const names = [did, UNKNOWN];
      if (name === "email change") names.push(handle, "nobody.example.test");
      for (const named of names)
        assert.deepEqual(await ask(key.secret, about(named)), NOT_YOURS, named);
      assert.deepEqual(calls, []);
      assert.deepEqual(await everything(), before);
      // The shared password still learns that the account does not exist.
      const unknown = await ask(world.config.adminPassword, about(UNKNOWN));
      assert.equal(unknown.body.error, "AccountNotFound");
      assert.deepEqual(await everything(), before);
    });
});

test("a code by a key for no account is bound to the key's PDS, and one by the password to none", async () => {
  const { secret } = await newKey({ preset: "invite" });
  const create = async (password) => {
    const { status, body } = await ask(password, {
      nsid: "com.atproto.server.createInviteCode",
      body: { useCount: 1 },
    });
    assert.equal(status, 200);
    return world.db.get("entryway:invites", body.code);
  };
  assert.equal((await create(secret)).hostId, HERE);
  assert.equal((await create(world.config.adminPassword)).hostId, null);
});

test("a key is refused for each method that its capabilities do not cover", async (t) => {
  for (const preset of ["read", "account-write", "moderation", "invite"])
    await t.test(preset, async () => {
      const { secret } = await newKey({ preset });
      const allowed = [];
      for (const [name, { about, by }] of Object.entries(requests)) {
        const account = await newAccount();
        const before = await everything();
        const answer = await ask(secret, about(account.did));
        if (by.includes(preset)) {
          assert.equal(answer.status, 200, name);
          allowed.push(name);
          if (name === "email change") await releaseAddress(account.did);
          const { did } = await newAccount();
          await place(did, ELSEWHERE);
          const untouched = await everything();
          assert.deepEqual(await ask(secret, about(did)), NOT_YOURS, name);
          assert.deepEqual(await everything(), untouched, name);
          continue;
        }
        assert.deepEqual(answer, NOT_ALLOWED, name);
        // The same for an account that the key could not reach either.
        assert.deepEqual(await ask(secret, about(UNKNOWN)), NOT_ALLOWED, name);
        assert.deepEqual(await everything(), before, name);
      }
      assert.ok(allowed.length > 0);
    });
});

/** Each way in which a key ends, or an account leaves its PDS. `prepare`
 * answers with a new key and what takes its right away. */
const losses = {
  "a revoked key": async () => {
    const key = await newKey();
    return { key, lose: () => run("revokeAdminKey", { keyId: key.id }) };
  },
  "an expired key": async () => {
    const key = await newKey();
    const table = world.db.tables.delegated_admin_keys;
    return {
      key,
      lose: () =>
        world.db.update(
          "delegated_admin_keys",
          { expires_at: 1 },
          eq(table.id, key.id),
        ),
    };
  },
  "a revoked grant": async () => {
    const { did, group } = await newOperator();
    return {
      key: await newKeyOf(did),
      lose: () => groups.revokeHost(group, HERE, null),
    };
  },
  "a removed member": async () => {
    const { did, group } = await newOperator();
    return {
      key: await newKeyOf(did),
      lose: () => groups.removeMember(group, did, null),
    };
  },
  "a deleted group": async () => {
    const { did, group } = await newOperator();
    return { key: await newKeyOf(did), lose: () => groups.remove(group, null) };
  },
  "a removed fleet administrator": async () => {
    const did = `did:plc:formeradmin${(counter += 1)}`;
    await admins.addAdmin(did, null);
    return {
      key: await newKeyOf(did),
      lose: () => admins.removeAdmin(did, null),
    };
  },
  "a fleet administrator who is only an operator now": async () => {
    const { did } = await newOperator();
    await admins.addAdmin(did, null);
    return {
      key: await newKeyOf(did),
      lose: () => admins.removeAdmin(did, null),
    };
  },
  "an account that moves to another PDS": async (did) => ({
    key: await newKey(),
    lose: () => place(did, ELSEWHERE),
    restore: () => place(did, HERE),
    refusal: NOT_YOURS,
  }),
};
const admitted = ["deactivation", "email change", "password set", "deletion"];
for (const [loss, prepare] of Object.entries(losses))
  test(`${loss} stops a key at its next request, and during one before the change is made`, async (t) => {
    for (const [name, { about, isDone, record }] of changes)
      await t.test(name, async (sub) => {
        const account = await newAccount();
        const { did } = account;
        const calls = watchPds(sub);
        const before = await everything();
        // What is stored to admit a change is not the change yet.
        const isMade = async () =>
          record
            ? (await auditOf(did)).some(({ type }) => type === record)
            : isDone(account);
        let refusals = 0;
        let answer;
        for (let position = 1; ; position += 1) {
          const { key, lose, restore, refusal = REFUSED } = await prepare(did);
          let made = false;
          answer = await interrupted(
            position,
            async () => {
              made = await isMade();
              if (!made) await lose();
            },
            () => ask(key.secret, about(did)),
          );
          if (answer === undefined || made) break;
          assert.deepEqual(answer, refusal, `before transaction ${position}`);
          assert.deepEqual(await ask(key.secret, about(did)), refusal);
          await restore?.();
          await keys.revoke(key.id, null);
          assert.deepEqual(calls, []);
          assert.deepEqual(await everything(), before);
          refusals += 1;
        }
        // Before the use of the key was written, before the change, and for a
        // change that is admitted first, before and after its admission.
        const moments = admitted.includes(name) ? 4 : 2;
        assert.ok(refusals >= moments, `${refusals} refusals`);
        // The last request, which nothing interrupted in time, made the change.
        assert.ok(await isDone(account));
        if (name === "email change") await releaseAddress(did);
      });
  });

test("a refused key gets the answer of a wrong password, whatever is wrong with it", async () => {
  await forgetRequests();
  const { did } = await newAccount();
  const { about } = requests["status read"];
  const key = await newKey();
  assert.equal((await ask(key.secret, about(did))).status, 200);
  const other = newAdminKey();
  const wrongSecret = key.secret.replace(/[^.]+$/, other.secret);
  await run("revokeAdminKey", { keyId: key.id });
  for (const password of [
    key.secret,
    wrongSecret,
    other.key,
    key.id,
    `${key.secret}x`,
    "wrong",
    world.hosts[0].adminPassword,
  ])
    assert.deepEqual(await ask(password, about(did)), REFUSED);
  // The user name is part of the credential.
  const unnamed = await newKey();
  for (const user of ["", "root"]) {
    const credentials = `${user}:${unnamed.secret}`;
    const { status } = await world.call("com.atproto.admin.getSubjectStatus", {
      query: { did },
      authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
    });
    assert.equal(status, 401, user);
  }
});

test("the whole command of a method opens that method only", async () => {
  const { secret } = await run("createAdminKey", {
    hostId: HERE,
    label: "a mailer",
    capabilities: ["/atproto/admin/account/write/send-email"],
    expiresAt: Date.now() + DAY,
  });
  const { did } = await newAccount();
  assert.equal((await ask(secret, requests.mail.about(did))).status, 200);
  for (const name of ["password set", "email change", "deletion"])
    assert.deepEqual(
      await ask(secret, requests[name].about(did)),
      NOT_ALLOWED,
      name,
    );
});

test("many refused keys from one address are not looked up any more, and other requests are not counted", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  await forgetRequests();
  const { about } = requests["status read"];
  const { secret } = await newKey();
  const { read } = world.db;
  let lookups = 0;
  world.db.read = (table, ...rest) => {
    if (table === "delegated_admin_keys") lookups += 1;
    return read.call(world.db, table, ...rest);
  };
  t.after(() => {
    world.db.read = read;
  });
  const status = async (password, request = about(did)) =>
    (await ask(password, request)).status;
  // Neither what a key may do nor what it may not counts as a refused key.
  for (let turn = 0; turn < 31; turn += 1) {
    assert.equal(await status(secret), 200);
    assert.equal(await status(secret, about(UNKNOWN)), 403);
  }
  for (let turn = 0; turn < 60; turn += 1)
    assert.equal(await status(newAdminKey().key), 401);
  lookups = 0;
  const limited = await world.call("com.atproto.admin.getSubjectStatus", {
    query: { did },
    authorization: basic(secret),
  });
  const wait = Number(limited.headers["retry-after"]);
  assert.ok(wait > 0 && wait <= 15 * 60, limited.headers["retry-after"]);
  // One count for all the methods, and one answer for good keys and bad ones.
  for (const { about: ofMethod } of Object.values(requests))
    for (const password of [newAdminKey().key, secret])
      assert.deepEqual(await ask(password, ofMethod(did)), {
        status: 429,
        body: {
          error: "RateLimitExceeded",
          message: "Too many refused admin keys; try again later",
        },
      });
  assert.equal(lookups, 0);
  assert.equal(await status(world.config.adminPassword), 200);
  assert.equal(await status("wrong"), 401);
});

test("many requests at once with a good key are not refused, also when their clients give up", async (t) => {
  await forgetRequests();
  t.after(forgetRequests);
  const { did } = await newAccount();
  const { about } = requests["status read"];
  const { secret } = await newKey();
  const { read } = world.db;
  t.after(() => {
    world.db.read = read;
  });
  /** Starts 80 requests, holds each where its key is looked up until all are
   * open, and runs `meanwhile` before they go on. */
  const openAll = async (start, meanwhile) => {
    const waiting = [];
    let isHeld = true;
    world.db.read = async (table, ...rest) => {
      if (isHeld && table === "delegated_admin_keys")
        await new Promise((resolve) => waiting.push(resolve));
      return read.call(world.db, table, ...rest);
    };
    const started = Array.from({ length: 80 }, start);
    // One that is refused before the lookup is answered without being held.
    let answered = 0;
    const count = () => (answered += 1);
    for (const request of started) request.then(count, count);
    while (waiting.length + answered < started.length)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await meanwhile?.(started);
    isHeld = false;
    for (const proceed of waiting) proceed();
    return Promise.allSettled(started);
  };
  const status = async () => (await ask(secret, about(did))).status;

  const answers = await openAll(status);
  assert.deepEqual(new Set(answers.map(({ value }) => value)), new Set([200]));

  const client = new AbortController();
  const { nsid, query } = about(did);
  const abandoned = await openAll(
    () =>
      world.request(`/xrpc/${nsid}?${new URLSearchParams(query)}`, {
        headers: { authorization: basic(secret) },
        signal: client.signal,
      }),
    (started) => {
      client.abort();
      return Promise.allSettled(started);
    },
  );
  assert.ok(abandoned.every((request) => request.status === "rejected"));
  assert.equal(await status(), 200);

  // The refused ones count, although all of them were open at once.
  const refused = await openAll(
    async () => (await ask(newAdminKey().key, about(did))).status,
  );
  assert.deepEqual(new Set(refused.map(({ value }) => value)), new Set([401]));
  assert.equal(await status(), 429);
});

test("the use of a key shows in the list", async () => {
  const { did } = await newAccount();
  const key = await newKey();
  assert.equal(key.lastUsedAt, null);
  await ask(key.secret, requests["status read"].about(did));
  const [listed] = (await keys.listForHost(HERE)).filter(
    ({ id }) => id === key.id,
  );
  assert.ok(listed.lastUsedAt >= key.createdAt);
});

test("a move that takes the account elsewhere keeps its takedown from a key", async () => {
  const { did } = await newAccount();
  const transferId = randomUUID();
  // It stops before anything is written: the PDSes here share their accounts.
  await world.refused(`${ADMIN}moveAccount`, {
    ...world.asAdmin(),
    body: { did, targetHostId: ELSEWHERE, transferId },
  });
  const { secret } = await newKey();
  const { about } = requests.takedown;
  const before = await everything();
  const refused = await ask(secret, about(did));
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "MigrationPending");
  assert.deepEqual(await everything(), before);
  await run("cancelAccountMove", { did, transferId });
  assert.equal((await ask(secret, about(did))).status, 200);
});

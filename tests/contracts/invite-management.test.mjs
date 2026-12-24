import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  createInvites,
  readInviteHost,
} from "../../dist/src/features/account-registration/invites.mjs";
import { createAdminInvites } from "../../dist/src/compose-admin-accounts.mjs";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { openTestDatabase } from "../support/database-fixture.mjs";
import {
  createProtocolWorld,
  otpIn,
  password,
} from "../support/protocol-world.mjs";

const INVITES = "entryway:invites";
const RESERVATIONS = "entryway:invite-reservations";
const ADMINISTRATOR = {
  did: "did:plc:administratoraaaaaaaaaaa",
  role: "fleet-admin",
};
const ONE = "did:plc:accountonetwothreefouraa";
const TWO = "did:plc:accounttwotwothreefouraa";
const REFUSED = {
  error: "InvalidInviteCode",
  message: "Invite code is invalid",
};

const rows = new Map([
  [
    ONE,
    { did: ONE, status: "active", pdsId: "one", email: "one@example.test" },
  ],
  [
    TWO,
    { did: TWO, status: "active", pdsId: "two", email: "two@example.test" },
  ],
  ["did:plc:gone", { did: "did:plc:gone", status: "deleted", pdsId: "one" }],
]);

async function fixture(
  t,
  { inviteCodeRequired = true, unfinished = async () => false } = {},
) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const invites = await createInvites({
    db,
    config: { inviteCodeRequired },
    accounts: {
      get: async (did) => rows.get(did),
      storage: {
        listByEmail: async (email) =>
          [...rows.values()].filter((row) => row.email === email),
        hasUnfinishedCreation: unfinished,
      },
    },
  });
  const create = async (input = {}) =>
    (
      await invites.createInviteCodes({
        useCount: 1,
        actor: ADMINISTRATOR,
        ...input,
      })
    ).codes.flatMap(({ codes }) => codes);
  const stored = (code) => db.get(INVITES, code);
  return { db, invites, create, stored };
}

test("a batch creates its codes for each account, bound and signed by who asked", async (t) => {
  const { db, invites, stored } = await fixture(t);
  const { codes } = await invites.createInviteCodes({
    codeCount: 3,
    useCount: 2,
    forAccounts: ["admin", ONE],
    hostId: "one",
    actor: ADMINISTRATOR,
  });
  assert.deepEqual(
    codes.map(({ account, codes: created }) => [account, created.length]),
    [
      ["admin", 3],
      [ONE, 3],
    ],
  );
  const all = codes.flatMap(({ codes: created }) => created);
  assert.equal(new Set(all).size, 6);
  assert.equal((await db.list(INVITES)).length, 6);
  const { createdAt, ...invite } = await stored(codes[1].codes[0]);
  assert.ok(Date.parse(createdAt));
  assert.deepEqual(invite, {
    code: codes[1].codes[0],
    available: 2,
    remaining: 2,
    disabled: false,
    forAccount: ONE,
    createdBy: "admin",
    uses: [],
    hostId: "one",
    createdByDid: ADMINISTRATOR.did,
    createdByRole: "fleet-admin",
  });
});

test("a batch that is out of bounds or names an unfit account creates nothing", async (t) => {
  const { db, create } = await fixture(t);
  const many = Array.from(
    { length: 11 },
    (_, index) => `did:plc:owner${index}`,
  );
  for (const input of [
    { useCount: 0 },
    { useCount: 1001 },
    { useCount: "1" },
    { codeCount: 0 },
    { codeCount: 101 },
    { codeCount: 1.5 },
    { forAccounts: [] },
    { forAccounts: "admin" },
    { forAccounts: Array.from({ length: 101 }, () => "admin") },
    { codeCount: 100, forAccounts: many },
    { codeCount: 100, forAccounts: ["admin", "admin"] },
    { codeCount: 34, forAccounts: [ONE, "admin", ONE, ONE] },
  ])
    await assert.rejects(create(input), {
      error: "InvalidRequest",
      status: 400,
    });
  // The first account is fit, so its codes must not survive the second.
  for (const input of [
    { forAccounts: ["admin", "did:plc:unknown"] },
    { forAccounts: ["admin", "did:plc:gone"] },
    { forAccounts: [ONE, TWO], hostId: "one" },
  ])
    await assert.rejects(create(input), { error: "AccountNotFound" });
  assert.deepEqual(await db.list(INVITES), []);
  // An account may be named again within the limit of one account.
  const shared = await create({
    codeCount: 50,
    forAccounts: [ONE, "admin", ONE],
  });
  assert.equal(shared.length, 150);
});

test("an account sees the stock fields of its codes and nothing else", async (t) => {
  const { invites, create } = await fixture(t);
  const [code] = await create({ forAccounts: [ONE], hostId: "one" });
  await invites.reserveInvite(code, "user@example.test", { hostId: "one" });
  await invites.completeInvite({ email: "user@example.test", did: TWO });
  const { codes } = await invites.getAccountInviteCodes(rows.get(ONE));
  assert.equal(codes.length, 1);
  assert.deepEqual(Object.keys(codes[0]).sort(), [
    "available",
    "code",
    "createdAt",
    "createdBy",
    "disabled",
    "forAccount",
    "uses",
  ]);
  assert.deepEqual(Object.keys(codes[0].uses[0]).sort(), ["usedAt", "usedBy"]);
});

test("a bound code admits onto its host only, and the refusal is that of an unknown code", async (t) => {
  const { db, invites, create, stored } = await fixture(t);
  const [bound] = await create({ useCount: 2, hostId: "one" });
  const [spent] = await create({ hostId: "one" });
  await invites.reserveInvite(spent, "spent@example.test", { hostId: "one" });
  const email = "user@example.test";
  await assert.rejects(
    invites.reserveInvite("spike-unknown", email, { hostId: "two" }),
    REFUSED,
  );
  for (const code of [bound, spent])
    for (const options of [{ hostId: "two" }, {}, undefined])
      await assert.rejects(
        invites.reserveInvite(code, email, options),
        REFUSED,
      );
  assert.equal((await stored(bound)).remaining, 2);
  assert.equal(await db.get(RESERVATIONS, email), null);

  await invites.reserveInvite(bound, email, { hostId: "one" });
  assert.equal((await stored(bound)).remaining, 1);

  // A value of the previous release has none of the new fields.
  const [old] = await create({ useCount: 3 });
  const { hostId, createdByDid, createdByRole, ...before } = await stored(old);
  await db.set(INVITES, old, before);
  for (const [index, host] of ["one", "two", undefined].entries())
    await invites.reserveInvite(old, `old${index}@example.test`, {
      hostId: host,
    });
  assert.equal((await stored(old)).remaining, 0);
  assert.equal(await readInviteHost(db, old), null);
  const listed = (await invites.listInviteCodes({})).codes.find(
    ({ code }) => code === old,
  );
  assert.deepEqual(
    [listed.hostId, listed.createdByDid, listed.createdByKeyId],
    [null, null, null],
  );
});

test("a reservation made with a bound code is not reused for another host", async (t) => {
  const { invites, create, stored } = await fixture(t);
  const [bound] = await create({ hostId: "one" });
  const email = "user@example.test";
  await invites.reserveInvite(bound, email, { hostId: "one" });
  for (const code of [undefined, bound])
    await assert.rejects(
      invites.reserveInvite(code, email, { hostId: "two" }),
      REFUSED,
    );
  await invites.reserveInvite(undefined, email, { hostId: "one" });
  assert.equal((await stored(bound)).remaining, 0);
});

test("codes are disabled by code, by account and within one host, and the answer never tells which", async (t) => {
  const { invites, create, stored } = await fixture(t);
  const [listed] = await create({ hostId: "one" });
  const [elsewhere] = await create({ hostId: "two" });
  const [unbound] = await create();
  const [owned] = await create({ forAccounts: [ONE] });
  const [kept] = await create({ forAccounts: [TWO] });
  const disable = (input) =>
    invites.disableInviteCodes({ actor: ADMINISTRATOR, ...input });

  await assert.rejects(disable({ accounts: [ONE, "admin"] }), {
    error: "InvalidRequest",
    status: 400,
  });
  assert.equal((await stored(owned)).disabled, false);

  assert.deepEqual(
    await disable({
      codes: [listed, elsewhere, unbound, "spike-unknown", "a\0b"],
      hostIds: ["one"],
    }),
    {},
  );
  assert.equal((await stored(listed)).disabled, true);
  assert.equal((await stored(listed)).disabledByDid, ADMINISTRATOR.did);
  await assert.rejects(
    invites.reserveInvite(listed, "a@example.test", { hostId: "one" }),
    REFUSED,
  );
  await invites.reserveInvite(elsewhere, "b@example.test", { hostId: "two" });
  await invites.reserveInvite(unbound, "c@example.test", { hostId: "two" });
  assert.equal(await stored("spike-unknown"), null);

  assert.deepEqual(await disable({ accounts: [ONE] }), {});
  assert.equal((await stored(owned)).disabled, true);
  assert.equal((await stored(kept)).disabled, false);

  // The record keeps who stopped the code first.
  await disable({ codes: [listed], actor: { ...ADMINISTRATOR, did: null } });
  assert.equal((await stored(listed)).disabledByDid, ADMINISTRATOR.did);
});

test("a caller who may not use the host creates nothing, and is asked before an account is looked up", async (t) => {
  const { db, create } = await fixture(t);
  const asked = [];
  const refusal = new Error("not this host");
  const authorizeHosts = async (...args) => {
    asked.push(args);
    await db.set("test:authorize", "written", true);
    throw refusal;
  };
  for (const input of [
    { hostId: "one" },
    { hostId: "one", forAccounts: ["did:plc:unknown"] },
    {},
  ])
    await assert.rejects(
      create({ ...input, authorizeHosts }),
      (error) => error === refusal,
    );
  assert.deepEqual(asked, [
    [["one"], "pds"],
    [["one"], "pds"],
    [[undefined], "pds"],
  ]);
  assert.deepEqual(await db.list(INVITES), []);
  // It was asked inside the transaction of the change.
  assert.deepEqual(await db.list("test:authorize"), []);
});

test("a host-scoped caller without its check creates and disables no code", async (t) => {
  const { db, invites, create } = await fixture(t);
  await create();
  const before = await db.list(INVITES);
  const administration = createAdminInvites({
    db,
    protocolOperations: invites,
  });
  const authorizeChange = async () => {};
  for (const authority of [
    { actor: ADMINISTRATOR, hostScoped: true },
    { actor: { ...ADMINISTRATOR, role: "pds-operator" } },
    { actor: ADMINISTRATOR, authorizeChange },
  ])
    for (const request of [
      () => administration.create(authority, { useCount: 1 }),
      () => administration.disable(authority, { accounts: ["admin"] }),
    ])
      await assert.rejects(request, { status: 403, error: "Forbidden" });
  assert.deepEqual(await db.list(INVITES), before);
});

/** Rows as a creation stores them, without creating them one by one. */
const seedInvites = (db, count, name, fields) =>
  db.setMany(
    INVITES,
    Array.from({ length: count }, (_, index) => {
      const code = `${name}-${index}`;
      return {
        key: code,
        value: {
          code,
          available: 1,
          remaining: 1,
          disabled: false,
          forAccount: "admin",
          createdBy: "admin",
          createdAt: new Date().toISOString(),
          uses: [],
          ...fields,
        },
      };
    }),
  );
const FULL = {
  error: "OperationConflict",
  message:
    "A PDS can have 10000 invite codes that nobody has used, disabled ones included, and this request goes beyond that. Hand out the codes that exist, or ask a fleet administrator, who can create more",
};

test("a caller limited to a host brings it to 10000 unused codes, and a fleet administrator beyond", async (t) => {
  const { db, invites, create } = await fixture(t);
  const operator = {
    actor: { did: "did:plc:operator", role: "pds-operator" },
    hostScoped: true,
    authorizeHosts: async () => {},
  };
  const uses = [{ usedBy: TWO, usedAt: new Date().toISOString() }];
  await seedInvites(db, 5000, "open", { hostId: "one" });
  await seedInvites(db, 4996, "disabled", { hostId: "one", disabled: true });
  await seedInvites(db, 20, "used", { hostId: "one", remaining: 0, uses });
  await seedInvites(db, 20, "unbound", { hostId: null });
  const add = (input) => create({ ...operator, hostId: "one", ...input });
  const total = async () => (await db.list(INVITES)).length;
  const before = await total();
  // The number asked for counts, for each account it is asked for.
  const refused = { ...FULL, status: 409 };
  await assert.rejects(add({ codeCount: 5 }), refused);
  await assert.rejects(
    add({ codeCount: 3, forAccounts: ["admin", ONE] }),
    refused,
  );
  assert.equal(await total(), before);
  const [code] = await add({ codeCount: 2, forAccounts: ["admin", ONE] });
  await assert.rejects(add(), refused);
  assert.equal(await total(), before + 4);

  assert.equal((await add({ hostId: "two" })).length, 1);
  assert.equal((await create({ hostId: "one" })).length, 1);
  await assert.rejects(add(), refused);
  // Two codes used make room for one: the administrator is one beyond.
  for (const used of [code, "open-0"])
    await db.set(INVITES, used, { ...(await db.get(INVITES, used)), uses });
  assert.equal((await add()).length, 1);
  await assert.rejects(add(), refused);
  await invites.disableInviteCodes({
    codes: ["open-1"],
    actor: ADMINISTRATOR,
  });
  await assert.rejects(add(), refused);
});

test("of two creations at once for the last place, one is refused", async (t) => {
  const { db, create } = await fixture(t);
  await seedInvites(db, 9999, "open", { hostId: "one" });
  const add = () =>
    create({
      hostId: "one",
      actor: { did: "did:plc:operator", role: "pds-operator" },
      hostScoped: true,
      authorizeHosts: async () => {},
    });
  const results = await Promise.allSettled([add(), add()]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  const { reason } = results.find(({ status }) => status === "rejected");
  assert.equal(reason.error, "OperationConflict");
  assert.equal((await db.list(INVITES)).length, 10_000);
});

test("the list is newest first and keeps its place while codes are added", async (t) => {
  const { db, invites, create, stored } = await fixture(t);
  const at = async (code, minute) =>
    db.set(INVITES, code, {
      ...(await stored(code)),
      createdAt: new Date(Date.UTC(2030, 0, 1, 0, minute)).toISOString(),
    });
  const [oldest] = await create({ hostId: "two" });
  await at(oldest, 1);
  // One batch: equal times, so only the tie-break orders them.
  const batch = await create({ codeCount: 5, hostId: "one" });
  for (const code of batch) await at(code, 2);
  const [newest] = await create();
  await at(newest, 3);

  const whole = (await invites.listInviteCodes({})).codes;
  assert.equal(whole[0].code, newest);
  assert.equal(whole.at(-1).code, oldest);
  assert.deepEqual(
    [whole[0].hostId, whole[1].hostId, whole[1].createdByDid],
    [null, "one", ADMINISTRATOR.did],
  );

  const seen = [];
  let cursor;
  do {
    const page = await invites.listInviteCodes({
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    seen.push(...page.codes.map(({ code }) => code));
    ({ cursor } = page);
    if (cursor) {
      for (const code of page.codes) assert.ok(!cursor.includes(code.code));
      const [added] = await create();
      await at(added, 10 + seen.length);
    }
  } while (cursor);
  assert.deepEqual(
    seen,
    whole.map(({ code }) => code),
  );

  const bound = await invites.listInviteCodes({ hostIds: ["one"], limit: 5 });
  assert.deepEqual(
    bound.codes.map(({ code }) => code).sort(),
    [...batch].sort(),
  );
  assert.equal(bound.cursor, undefined);

  for (const query of [
    { cursor: "" },
    { cursor: "1" },
    { cursor: newest },
    { cursor: `1_${"g".repeat(64)}` },
    { limit: 0 },
    { limit: 501 },
  ])
    await assert.rejects(invites.listInviteCodes(query), {
      error: "InvalidRequest",
      status: 400,
    });
});

const HELD_BY = "user@example.test";
/** A code that an earlier sign-up for host one left reserved, spoiled so that
 * it cannot serve another sign-up there. */
const spoiled = {
  disabled: {
    spoil: ({ invites }, code) =>
      invites.disableInviteCodes({ codes: [code], actor: ADMINISTRATOR }),
  },
  missing: { spoil: ({ db }, code) => db.delete(INVITES, code) },
  "bound to another host": { spoil: async () => {}, hostId: "two" },
};
async function leftover(f, { spoil, hostId = "one" }) {
  const [held] = await f.create({ hostId });
  await f.invites.reserveInvite(held, HELD_BY, { hostId });
  await spoil(f, held);
  return held;
}
const onHostOne = { hostId: "one", operationId: "sign-up" };

for (const [cause, options] of Object.entries(spoiled)) {
  test(`a held code that is ${cause} gives way to a different valid code and gets its use back`, async (t) => {
    const f = await fixture(t);
    const { db, invites, create, stored } = f;
    const held = await leftover(f, options);
    // A second code that does not admit changes nothing.
    const [elsewhere] = await create({ hostId: "two" });
    for (const code of ["spike-unknown", elsewhere, held, undefined])
      await assert.rejects(
        invites.reserveInvite(code, HELD_BY, onHostOne),
        REFUSED,
      );
    assert.equal((await db.get(RESERVATIONS, HELD_BY)).code, held);
    if (cause !== "missing") assert.equal((await stored(held)).remaining, 0);
    assert.equal((await stored(elsewhere)).remaining, 1);

    const [other] = await create({ useCount: 2 });
    await invites.reserveInvite(other, HELD_BY, onHostOne);
    assert.equal((await db.get(RESERVATIONS, HELD_BY)).code, other);
    assert.equal((await stored(other)).remaining, 1);
    if (cause === "missing") assert.equal(await stored(held), null);
    else assert.equal((await stored(held)).remaining, 1);
    // The new code is held like any other.
    await invites.completeInvite({ email: HELD_BY, did: ONE });
    assert.equal((await stored(other)).uses.length, 1);
  });

  test(`a held code that is ${cause} does not stop a sign-up without a code where none is required`, async (t) => {
    const f = await fixture(t, { inviteCodeRequired: false });
    const held = await leftover(f, options);
    await f.invites.reserveInvite(undefined, HELD_BY, onHostOne);
    assert.equal(await f.db.get(RESERVATIONS, HELD_BY), null);
    if (cause !== "missing") assert.equal((await f.stored(held)).remaining, 1);
  });
}

test("a held code stays with a sign-up that can finish, and with an account that used it", async (t) => {
  const asked = [];
  let unfinished = true;
  const f = await fixture(t, {
    inviteCodeRequired: false,
    unfinished: async (...args) => {
      asked.push(args);
      return unfinished;
    },
  });
  const { db, invites, create, stored } = f;
  const held = await leftover(f, spoiled.disabled);
  const [other] = await create();
  const refusedAll = async () => {
    for (const code of [other, undefined])
      await assert.rejects(invites.reserveInvite(code, HELD_BY, onHostOne), {
        error: "InvalidInviteCode",
      });
    assert.equal((await db.get(RESERVATIONS, HELD_BY)).code, held);
    assert.equal((await stored(held)).remaining, 0);
    assert.equal((await stored(other)).remaining, 1);
  };
  await refusedAll();
  assert.deepEqual(asked, Array(2).fill([HELD_BY, "sign-up"]));

  unfinished = false;
  await db.set(RESERVATIONS, HELD_BY, {
    ...(await db.get(RESERVATIONS, HELD_BY)),
    did: ONE,
  });
  await refusedAll();
});

test("a held code that still serves refuses a different one", async (t) => {
  const f = await fixture(t);
  const held = await leftover(f, { spoil: async () => {} });
  const [other] = await f.create();
  await assert.rejects(f.invites.reserveInvite(other, HELD_BY, onHostOne), {
    message: "Signup already reserved another invite",
  });
  assert.equal((await f.stored(held)).remaining, 0);
  assert.equal((await f.stored(other)).remaining, 1);
});

test("of two different codes at once, one replaces the held code and the other keeps its use", async (t) => {
  const f = await fixture(t);
  const held = await leftover(f, spoiled.disabled);
  const codes = await f.create({ codeCount: 2 });
  const settled = await Promise.allSettled(
    codes.map((code) => f.invites.reserveInvite(code, HELD_BY, onHostOne)),
  );
  assert.deepEqual(settled.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  const winner = settled.findIndex(({ status }) => status === "fulfilled");
  assert.equal((await f.db.get(RESERVATIONS, HELD_BY)).code, codes[winner]);
  assert.equal((await f.stored(held)).remaining, 1);
  assert.equal((await f.stored(codes[winner])).remaining, 0);
  assert.equal((await f.stored(codes[1 - winner])).remaining, 1);
});

/** The real application, with the calls that a sign-up with a code needs. */
async function invitingWorld(t, { inviteCodeRequired = true } = {}) {
  const world = await createProtocolWorld({
    configuration: { inviteCodeRequired },
  });
  t.after(world.close);
  const bound = async (hostId, useCount = 5) => {
    const { codes } = await world.succeeds(
      "org.hypercerts.entryway.admin.createInviteCodes",
      { headers: world.asAdmin(), body: { useCount, hostId } },
    );
    return codes[0].codes[0];
  };
  const signUp = async (extra, label = `u${randomUUID().slice(0, 8)}`) => {
    const email = `${label}@example.com`;
    const since = world.mails.length;
    await world.succeeds("org.hypercerts.entryway.signup.requestCode", {
      body: { email },
    });
    const verificationCode = otpIn(await world.mailAfter(since, email));
    const { status, body } = await world.call(
      "com.atproto.server.createAccount",
      {
        body: {
          email,
          handle: `${label}.example.test`,
          password,
          verificationCode,
          ...extra,
        },
      },
    );
    return { status, body, label };
  };
  const outcome = ({ status, body }) => ({
    status,
    error: body.error,
    message: body.message,
  });
  const hostOf = async (did) =>
    (
      await world.succeeds("org.hypercerts.entryway.admin.getAccount", {
        headers: world.asAdmin(),
        query: { did },
      })
    ).hostId;
  const uses = async (code) => (await world.db.get(INVITES, code)).remaining;
  /** A sign-up that reserves `inviteCode` and then loses its handle to another
   * account, which ends it and leaves the code behind. */
  const loseHandleRace = async (inviteCode) => {
    const label = `u${randomUUID().slice(0, 8)}`;
    const { answer } = world.stock;
    world.stock.answer = async (request) => {
      world.stock.answer = answer;
      assert.equal(
        request.method,
        "com.atproto.server.reserveSigningKey",
        "the first call of a sign-up",
      );
      await world.db.insert("accounts", {
        did: `did:plc:${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        email: `other-${label}@example.com`,
        handle: `${label}.example.test`,
        pds_id: "pds1",
        status: "active",
        data: "{}",
        sequence: Date.now(),
      });
      return answer.call(world.stock, request);
    };
    const lost = await signUp({ inviteCode }, label);
    assert.notEqual(lost.status, 200);
    const email = `${label}@example.com`;
    const reservation = await world.db.get(RESERVATIONS, email);
    assert.deepEqual(
      [reservation.code, reservation.did],
      [inviteCode, undefined],
    );
    return {
      email,
      again: (extra) =>
        signUp({ handle: `${label}x.example.test`, ...extra }, label),
    };
  };
  const disable = (code) =>
    world.succeeds("org.hypercerts.entryway.admin.disableInviteCodes", {
      headers: world.asAdmin(),
      body: { codes: [code] },
    });
  return {
    world,
    bound,
    signUp,
    outcome,
    hostOf,
    uses,
    loseHandleRace,
    disable,
  };
}

test("through the application, a bound code places its account and never leaves its host", async (t) => {
  const { world, bound, signUp, outcome, hostOf, uses } =
    await invitingWorld(t);
  assert.equal(world.stock.accounts.size, 0);

  const second = await bound("pds2");
  const wrong = await signUp({ inviteCode: second, pdsId: "pds1" });
  const unknown = await signUp({ inviteCode: "spike-unknown", pdsId: "pds1" });
  assert.equal(wrong.status, 400);
  assert.deepEqual(outcome(wrong), outcome(unknown));
  assert.equal(wrong.body.error, "InvalidInviteCode");
  assert.equal(await uses(second), 5);
  assert.equal(world.stock.accounts.size, 0);
  assert.equal((await world.db.read("accounts")).length, 0);

  // The first try chose the default host; a corrected code still decides.
  const typo = await signUp({ inviteCode: "spike-typo" });
  assert.equal(typo.status, 400);
  const placed = await signUp({ inviteCode: second }, typo.label);
  assert.equal(placed.status, 200, placed.body.message);
  assert.equal(await hostOf(placed.body.did), "pds2");
  assert.equal(world.stock.accounts.get(placed.body.did).host, "pds2");
  assert.equal(await uses(second), 4);

  const unbound = await world.succeeds("com.atproto.server.createInviteCode", {
    headers: world.asAdmin(),
    body: { useCount: 1 },
  });
  const anywhere = await signUp({ inviteCode: unbound.code });
  assert.equal(await hostOf(anywhere.body.did), "pds1");

  // The code does not make its host take accounts.
  await world.setHostHealth(false);
  const ineligible = await signUp({ inviteCode: second });
  assert.equal(ineligible.body.error, "PdsLifecycleIneligible");
  assert.equal(await uses(second), 4);
});

test("a sign-up without a code uses the one an earlier attempt left for its address, on that code's host", async (t) => {
  const { bound, uses, hostOf, loseHandleRace } = await invitingWorld(t);
  const code = await bound("pds2");
  const { again } = await loseHandleRace(code);
  const placed = await again({});
  assert.equal(placed.status, 200, placed.body.message);
  assert.equal(await hostOf(placed.body.did), "pds2");
  assert.equal(await uses(code), 4);
});

test("a disabled code left by a lost sign-up does not lock its address out", async (t) => {
  const { world, bound, uses, hostOf, loseHandleRace, disable } =
    await invitingWorld(t);
  const held = await bound("pds2");
  const other = await bound("pds2");
  const required = await loseHandleRace(held);
  await disable(held);
  const refused = await required.again({});
  assert.equal(refused.body.error, "InvalidInviteCode");
  assert.equal(await uses(held), 4);
  const replaced = await required.again({ inviteCode: other });
  assert.equal(replaced.status, 200, replaced.body.message);
  assert.equal(await hostOf(replaced.body.did), "pds2");
  assert.deepEqual([await uses(held), await uses(other)], [5, 4]);

  world.config.inviteCodeRequired = false;
  const optional = await loseHandleRace(other);
  await disable(other);
  assert.equal(await uses(other), 3);
  const without = await optional.again({});
  assert.equal(without.status, 200, without.body.message);
  assert.equal(await hostOf(without.body.did), "pds1");
  assert.equal(await uses(other), 4);
  assert.equal(await world.db.get(RESERVATIONS, optional.email), null);
});

test("a pending sign-up keeps its disabled code, and finishes with it", async (t) => {
  const { world, bound, signUp, uses, disable } = await invitingWorld(t);
  const [held, other] = [await bound("pds2"), await bound("pds2")];
  world.stock.failNext("com.atproto.server.reserveSigningKey");
  const lost = await signUp({ inviteCode: held });
  assert.notEqual(lost.status, 200);
  await disable(held);
  const email = `${lost.label}@example.com`;
  // Another workflow of the same address, such as an arrival, asks.
  const invites = await createInvites({
    db: world.db,
    config: { inviteCodeRequired: true },
    accounts: { storage: createAccountStorage(world.db) },
  });
  await assert.rejects(
    invites.reserveInvite(other, email, {
      hostId: "pds2",
      operationId: "another",
    }),
    { error: "InvalidInviteCode" },
  );
  const retried = await signUp({ inviteCode: other }, lost.label);
  assert.notEqual(retried.status, 200);
  assert.equal((await world.db.get(RESERVATIONS, email)).code, held);
  assert.deepEqual([await uses(held), await uses(other)], [4, 5]);

  const ownership = createOperationOwnershipStore(world.db);
  const attempt = await ownership.pendingExternal(`email:${email}`);
  await ownership.approveRecovery({
    operationId: attempt.operationId,
    externalAttemptId: attempt.id,
    executionAttemptId: attempt.executionAttemptId,
    target: attempt.target,
    dispatcherIsolationReference: "case-1/isolated",
    upstreamDrainReference: "case-1/drained",
    action: "retry-if-safe",
  });
  const finished = await signUp({}, lost.label);
  assert.equal(finished.status, 200, finished.body.message);
  const spent = await world.db.get(INVITES, held);
  assert.deepEqual(
    [spent.remaining, spent.uses.map(({ usedBy }) => usedBy)],
    [4, [finished.body.did]],
  );
});

test("a change of whether an account gets codes is stored with its record or not at all", async (t) => {
  const { db, invites } = await fixture(t);
  const state = async () => [
    await db.get("entryway:invites-disabled", ONE),
    (await db.list("security:events")).length,
  ];
  const change = (disabled) =>
    invites.setAccountInvitesDisabled({
      did: ONE,
      disabled,
      note: "a note",
      actor: ADMINISTRATOR,
    });
  const { set } = db;
  for (const disabled of [true, false]) {
    const before = await state();
    db.set = async (namespace, ...rest) => {
      if (namespace === "security:events") throw new Error("no record");
      return set.call(db, namespace, ...rest);
    };
    await assert.rejects(change(disabled), /no record/);
    db.set = set;
    assert.deepEqual(await state(), before);
    await change(disabled);
    const [entry, records] = await state();
    assert.equal(entry !== null, disabled);
    assert.equal(records, before[1] + 1);
  }
});

/** The stock administrator methods, with the shared password and with a key for
 * `pds1` that covers invites and reading accounts. */
async function administeredWorld(t) {
  const world = await createProtocolWorld({
    configuration: { inviteCodeRequired: true },
  });
  t.after(world.close);
  const basic = (secret) => {
    const credentials = Buffer.from(`admin:${secret}`).toString("base64");
    return { authorization: `Basic ${credentials}` };
  };
  const { secret } = await world.succeeds(
    "org.hypercerts.entryway.admin.createAdminKey",
    {
      ...world.asAdmin(),
      body: {
        hostId: "pds1",
        label: "an invite tool",
        capabilities: ["/atproto/admin/invite", "/atproto/admin/read"],
        expiresAt: Date.now() + 60 * 60_000,
      },
    },
  );
  const callers = { password: world.asAdmin(), key: basic(secret) };
  const ask = async (who, name, options) => {
    const { status, body } = await world.call(`com.atproto.${name}`, {
      ...callers[who],
      ...options,
    });
    return { status, body };
  };
  const run = async (...request) => {
    const { status, body } = await ask(...request);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  const signUp = async (inviteCode) => {
    const label = `u${randomUUID().slice(0, 8)}`;
    const email = `${label}@example.com`;
    const since = world.mails.length;
    await world.succeeds("org.hypercerts.entryway.signup.requestCode", {
      body: { email },
    });
    const { body } = await world.call("com.atproto.server.createAccount", {
      body: {
        email,
        handle: `${label}.example.test`,
        password,
        verificationCode: otpIn(await world.mailAfter(since, email)),
        inviteCode,
      },
    });
    return body;
  };
  /** A code that the console creates, bound to a PDS or to none. */
  const codeFor = async (hostId, extra) =>
    (
      await world.succeeds("org.hypercerts.entryway.admin.createInviteCodes", {
        ...world.asAdmin(),
        body: { useCount: 5, ...(hostId ? { hostId } : {}), ...extra },
      })
    ).codes[0].codes[0];
  const stored = (code) => world.db.get(INVITES, code);
  return { world, ask, run, signUp, codeFor, stored };
}

test("codes that a key creates are bound to its PDS, and none is made for an account elsewhere", async (t) => {
  const { world, ask, run, signUp, codeFor, stored } =
    await administeredWorld(t);
  const here = await signUp(await codeFor("pds1"));
  const elsewhere = await signUp(await codeFor("pds2"));
  const create = "server.createInviteCodes";
  const forAccounts = ["admin", here.did];
  for (const [who, hostId, listed] of [
    ["key", "pds1", forAccounts],
    ["password", null, [...forAccounts, elsewhere.did]],
  ]) {
    const { codes } = await run(who, create, {
      body: { codeCount: 2, useCount: 3, forAccounts: listed },
    });
    assert.deepEqual(
      codes.map(({ account, codes: made }) => [account, made.length]),
      listed.map((account) => [account, 2]),
    );
    for (const code of codes.flatMap(({ codes: made }) => made))
      assert.equal((await stored(code)).hostId, hostId);
  }
  const before = await world.db.list(INVITES);
  const refusals = [];
  for (const did of [elsewhere.did, "did:plc:nobodynobodynobodynobody"])
    refusals.push(
      await ask("key", create, {
        body: { codeCount: 1, useCount: 1, forAccounts: [here.did, did] },
      }),
    );
  assert.deepEqual(refusals[0], {
    status: 403,
    body: {
      error: "Forbidden",
      message: "This account is not on a PDS you administer",
    },
  });
  assert.deepEqual(refusals[1], refusals[0]);
  // An ignored field would make a code that admits onto any PDS.
  for (const who of ["key", "password"])
    for (const extra of [
      { hostId: "pds2" },
      { forAccounts: ["alice.example.test"] },
      { forAccounts: here.did },
      { useCount: 0 },
    ]) {
      const { status, body } = await ask(who, create, {
        body: { codeCount: 1, useCount: 1, ...extra },
      });
      assert.deepEqual([status, body.error], [400, "InvalidRequest"]);
    }
  // The method for one code ignores what the stock one does not have, but not
  // what was meant to limit the code.
  const createOne = "server.createInviteCode";
  for (const who of ["key", "password"]) {
    for (const hostId of ["pds1", "pds2", null]) {
      const { status, body } = await ask(who, createOne, {
        body: { useCount: 1, hostId },
      });
      assert.deepEqual([status, body.error], [400, "InvalidRequest"]);
      assert.match(body.message, /hostId/);
    }
    const { status, body } = await ask(who, createOne, {
      body: { useCount: 1, forAccount: here.handle },
    });
    assert.deepEqual([status, body.error], [400, "InvalidRequest"]);
  }
  assert.deepEqual(await world.db.list(INVITES), before);
  for (const who of ["key", "password"])
    for (const forAccount of ["admin", here.did]) {
      const { code } = await run(who, createOne, {
        body: { useCount: 1, forAccount, note: "ignored" },
      });
      assert.equal((await stored(code)).forAccount, forAccount);
    }
});

test("a key and an operator create no code for a full PDS, by any method, and the password does", async (t) => {
  const { world, ask, run, codeFor } = await administeredWorld(t);
  await seedInvites(world.db, 10_000, "open", { hostId: "pds1" });
  const operator = "did:plc:operatorofpdsone";
  const groups = createOperatorGroupStore(world.db);
  const { id } = await groups.create({ name: "one", description: null }, null);
  await groups.addMember(id, operator, null);
  await groups.grantHost(id, "pds1", null);
  const session = await createAdminStore(world.db).createSession({
    did: operator,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });
  const refused = { status: 409, body: FULL };
  for (const [name, body] of [
    ["server.createInviteCode", { useCount: 1 }],
    ["server.createInviteCodes", { useCount: 1, codeCount: 1 }],
  ]) {
    assert.deepEqual(await ask("key", name, { body }), refused, name);
    await run("password", name, { body });
  }
  const { status, body } = await world.call(
    "org.hypercerts.entryway.admin.createInviteCodes",
    {
      headers: {
        cookie: `entryway_admin_session=${session.id}`,
        "x-admin-csrf": session.csrf,
      },
      body: { useCount: 1, hostId: "pds1" },
    },
  );
  assert.deepEqual({ status, body }, refused);
  assert.ok(await codeFor("pds1"));
});

test("a key lists and disables the codes of its PDS only, in both orders", async (t) => {
  const { run, ask, signUp, codeFor, stored } = await administeredWorld(t);
  const codes = [];
  for (let index = 0; index < 5; index += 1) codes.push(await codeFor("pds1"));
  const elsewhere = await codeFor("pds2");
  const unbound = await codeFor();
  for (const code of [codes[3], codes[1], codes[3], elsewhere])
    await signUp(code);
  const readAll = async (who, sort) => {
    const seen = [];
    let cursor;
    do {
      const page = await run(who, "admin.getInviteCodes", {
        query: { sort, limit: "2", ...(cursor ? { cursor } : {}) },
      });
      seen.push(...page.codes);
      ({ cursor } = page);
      for (const { code } of page.codes) assert.ok(!cursor?.includes(code));
    } while (cursor);
    return seen;
  };
  for (const sort of ["recent", "usage"]) {
    const own = await readAll("key", sort);
    assert.deepEqual(own.map(({ code }) => code).sort(), codes.toSorted());
    assert.deepEqual(Object.keys(own[0]).sort(), [
      "available",
      "code",
      "createdAt",
      "createdBy",
      "disabled",
      "forAccount",
      "hostId",
      "uses",
    ]);
    assert.deepEqual(
      (await readAll("password", sort)).map(({ code }) => code).sort(),
      [...codes, elsewhere, unbound].sort(),
    );
  }
  assert.deepEqual(
    (await readAll("key", "usage")).map(({ uses }) => uses.length),
    [2, 1, 0, 0, 0],
  );
  const created = (await readAll("key", "recent")).map(({ createdAt }) =>
    Date.parse(createdAt),
  );
  assert.deepEqual(
    created,
    created.toSorted((a, b) => b - a),
  );
  for (const query of [{ sort: "size" }, { limit: "501" }, { cursor: "x" }])
    assert.equal(
      (await ask("key", "admin.getInviteCodes", { query })).status,
      400,
    );

  const disable = "admin.disableInviteCodes";
  const body = { codes: [codes[0], elsewhere, unbound, "spike-unknown"] };
  assert.deepEqual(await run("key", disable, { body }), {});
  const disabled = async () => {
    const all = [...codes, elsewhere, unbound];
    const rows = await Promise.all(all.map(stored));
    return all.filter((_, index) => rows[index].disabled);
  };
  assert.deepEqual(await disabled(), [codes[0]]);
  assert.match((await stored(codes[0])).disabledByKeyId, /^[\w-]{22}$/);
  // The code of the other PDS still admits.
  assert.ok((await signUp(elsewhere)).did);
  for (const wrong of [
    { codes: codes[1] },
    { accounts: ["admin"] },
    { codes: [codes[1]], hostId: "pds2" },
  ])
    assert.equal((await ask("key", disable, { body: wrong })).status, 400);
  assert.deepEqual(await disabled(), [codes[0]]);
  await run("password", disable, { body });
  assert.deepEqual(await disabled(), [codes[0], elsewhere, unbound]);
});

test("an account whose invites are disabled gets no new code, and keeps those it has", async (t) => {
  const { world, ask, run, signUp, codeFor, stored } =
    await administeredWorld(t);
  const { did } = await signUp(await codeFor("pds1"));
  const other = await signUp(await codeFor("pds1"));
  const own = await codeFor("pds1", { forAccounts: [did] });
  const flagOf = () => world.db.get("entryway:invites-disabled", did);
  const isShown = async () =>
    (await run("key", "admin.getAccountInfo", { query: { did } }))
      .invitesDisabled;
  assert.equal(await isShown(), false);

  const note = "Sold its codes";
  assert.deepEqual(
    await run("key", "admin.disableAccountInvites", {
      body: { account: did, note },
    }),
    {},
  );
  const { at, keyId, ...flag } = await flagOf();
  assert.ok(Date.parse(at));
  assert.match(keyId, /^[\w-]{22}$/);
  assert.deepEqual(flag, {
    disabled: true,
    note,
    actorDid: null,
    actorRole: "delegated-key",
  });
  assert.equal(await isShown(), true);

  const before = await world.db.list(INVITES);
  const refusal = {
    status: 400,
    body: {
      error: "InvalidRequest",
      message: "Invites are disabled for this account",
    },
  };
  for (const who of ["key", "password"]) {
    assert.deepEqual(
      await ask(who, "server.createInviteCode", {
        body: { useCount: 1, forAccount: did },
      }),
      refusal,
    );
    // The accounts before it in the list get none either.
    assert.deepEqual(
      await ask(who, "server.createInviteCodes", {
        body: { codeCount: 1, useCount: 1, forAccounts: [other.did, did] },
      }),
      refusal,
    );
  }
  assert.deepEqual(
    await world.refused("org.hypercerts.entryway.admin.createInviteCodes", {
      ...world.asAdmin(),
      body: { useCount: 1, forAccounts: [did] },
    }),
    { status: 400, error: "InvalidRequest" },
  );
  assert.deepEqual(await world.db.list(INVITES), before);

  assert.ok((await signUp(own)).did);
  assert.equal((await stored(own)).uses.length, 1);

  await run("key", "admin.enableAccountInvites", { body: { account: did } });
  assert.equal(await flagOf(), null);
  assert.equal(await isShown(), false);
  await run("key", "server.createInviteCode", {
    body: { useCount: 1, forAccount: did },
  });
  for (const body of [
    {},
    { account: "a.example.test" },
    { account: did, note: 1 },
  ])
    assert.equal(
      (await ask("key", "admin.disableAccountInvites", { body })).status,
      400,
    );
});

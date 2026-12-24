import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountDirectory } from "../../dist/src/database/drizzle/account-directory.js";
import {
  browserSession,
  testDatabaseConfiguration,
  verifiedUser,
} from "../support/database-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";

const HOUR = 60 * 60_000;
const didOf = (name) => `did:plc:${name.padEnd(24, "a")}`;

async function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-account-directory-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(() => db.close());
  let sequence = 0;
  // Inserts one account, newer than every earlier one, and returns its DID.
  const add = async (name, columns = {}) => {
    const did = didOf(name);
    await db.insert("accounts", {
      did,
      email: `${name}@example.test`,
      handle: `${name}.x.test`,
      pds_id: "one",
      status: "active",
      data: "{}",
      sequence: ++sequence,
      ...columns,
    });
    return did;
  };
  // Leaves an unfinished operation admitted on `resource`.
  const admit = async (resource) => {
    const id = `operation:${resource}`;
    const now = await db.databaseTime();
    await db.insert("authority_operations", {
      id,
      kind: "fixture",
      request_digest: "fixture",
      state: "running",
      fence: 1,
      attempt_count: 1,
      pending: true,
      phase: "fixture",
      created_at: now,
      updated_at: now,
    });
    await db.insert("operation_admissions", { resource, operation_id: id });
  };
  const transfer = (did, kind) =>
    db.insert("active_did_transfers", {
      did,
      operation_id: `transfer:${did}`,
      transfer_kind: kind,
    });
  return {
    db,
    directory: createAccountDirectory(db),
    add,
    admit,
    transfer,
  };
}

const didsOf = (page) => page.accounts.map((account) => account.did);

const seedHosts = (db) =>
  seedRegistry(db, [
    { id: "one", did: "did:web:one.test", url: "https://one.test" },
    { id: "two", did: "did:web:two.test", url: "https://two.test" },
  ]);

test("pages return every account once, newest first, while accounts are added", async (t) => {
  const { directory, add } = await openFixture(t);
  const oldestFirst = [];
  for (const name of ["a", "b", "c", "d", "e", "f", "g"])
    oldestFirst.push(await add(name));
  const newestFirst = oldestFirst.toReversed();

  const first = await directory.list({ limit: 3 });
  assert.deepEqual(didsOf(first), newestFirst.slice(0, 3));
  assert.ok(first.next);

  const late = await add("late");
  const second = await directory.list({ limit: 3, before: first.next });
  assert.deepEqual(didsOf(second), newestFirst.slice(3, 6));
  assert.ok(second.next);
  const third = await directory.list({ limit: 3, before: second.next });
  assert.deepEqual(didsOf(third), newestFirst.slice(6));
  assert.equal(third.next, null);

  // A last page that is exactly full does not promise another one.
  const full = await directory.list({ limit: 4, before: first.next });
  assert.deepEqual(didsOf(full), newestFirst.slice(3));
  assert.equal(full.next, null);

  assert.equal(didsOf(await directory.list({ limit: 1 }))[0], late);
});

test("the host and status filters combine", async (t) => {
  const { directory, add } = await openFixture(t);
  const activeOne = await add("activeone");
  const activeTwo = await add("activetwo", { pds_id: "two" });
  const departedOne = await add("departedone", { status: "departed" });
  await add("departedtwo", { pds_id: "two", status: "departed" });

  const list = async (query) =>
    didsOf(await directory.list({ limit: 10, ...query }));
  assert.deepEqual(await list({ hostId: "one" }), [departedOne, activeOne]);
  assert.deepEqual(await list({ status: "active" }), [activeTwo, activeOne]);
  assert.deepEqual(await list({ hostId: "one", status: "departed" }), [
    departedOne,
  ]);
  assert.deepEqual(await list({ hostId: "absent" }), []);
});

test("a set of hosts limits the list, its searches and its pages, and an empty set matches nothing", async (t) => {
  const { directory, add } = await openFixture(t);
  const email = "shared@example.test";
  const one = await add("alpha", { email });
  const two = await add("alphb", { pds_id: "two", email });
  const three = await add("alphc", { pds_id: "three", email });
  const newest = await add("alphd");

  const list = async (query) =>
    didsOf(await directory.list({ limit: 10, ...query }));
  assert.deepEqual(await list({ hostIds: ["one"] }), [newest, one]);
  assert.deepEqual(await list({ hostIds: ["one", "three"] }), [
    newest,
    three,
    one,
  ]);
  for (const query of [
    {},
    { hostId: "one" },
    { status: "active" },
    { search: { by: "did", did: one } },
  ])
    assert.deepEqual(await list({ ...query, hostIds: [] }), []);
  assert.deepEqual(await list({ hostId: "two", hostIds: ["one"] }), []);
  for (const [search, expected] of [
    [{ by: "did", did: two }, []],
    [{ by: "didPrefix", prefix: "did:plc:alph" }, [newest, one]],
    [{ by: "email", email }, [one]],
    [{ by: "emailPrefix", prefix: "shared@" }, [one]],
    [{ by: "handle", prefix: "alph" }, [newest, one]],
    // Must not let the "or" of its two terms escape the hosts.
    [{ by: "handleOrEmail", prefix: "alph" }, [newest, one]],
  ])
    assert.deepEqual(
      await list({ search, hostIds: ["one"] }),
      expected,
      search.by,
    );

  // Pages can name the last account shown instead of its position.
  const first = await directory.list({ limit: 1, hostIds: ["one", "two"] });
  assert.deepEqual(didsOf(first), [newest]);
  assert.deepEqual(await list({ hostIds: ["one", "two"], beforeDid: newest }), [
    two,
    one,
  ]);
  // The position of an account on another host is not told from no account.
  for (const beforeDid of [three, didOf("stranger")])
    await assert.rejects(
      () => list({ hostIds: ["one", "two"], beforeDid }),
      /^Error: AccountCursorNotFound$/,
    );
});

test("a set of hosts limits the accounts that can be read and those that share an address", async (t) => {
  const { directory, add } = await openFixture(t);
  const email = "shared@example.test";
  const did = await add("subject", { email });
  const near = await add("near", { email });
  const far = await add("far", { email, pds_id: "two" });
  for (let index = 0; index < 50; index++)
    await add(`crowd${index}`, { email, pds_id: "three" });
  const siblings = async (options) => {
    const { sharedEmailAccounts, sharedEmailMore } = await directory.read(
      did,
      options,
    );
    return {
      dids: sharedEmailAccounts.map((account) => account.did),
      more: sharedEmailMore,
    };
  };
  assert.equal((await siblings()).more, true);
  assert.deepEqual(await siblings({ hostIds: ["one"] }), {
    dids: [near],
    more: false,
  });
  assert.deepEqual(await siblings({ hostIds: ["one", "two"] }), {
    dids: [near, far],
    more: false,
  });
  // An account elsewhere is not told from no account.
  for (const [subject, hostIds] of [
    [far, ["one"]],
    [did, []],
    [didOf("nobody"), ["one"]],
  ])
    assert.equal(await directory.read(subject, { hostIds }), null);
});

test("each attention filter returns its own accounts and each row lists its own states", async (t) => {
  const { db, directory, add, admit, transfer } = await openFixture(t);
  await seedHosts(db);
  const now = await db.databaseTime();
  const hold = async (did, hostingGeneration) =>
    db.insert(
      "account_departure_holds",
      await departureHold(db, { did, source: "one", now, hostingGeneration }),
    );

  const plain = await add("plain");
  const takenDown = await add("takendown", { takedown_ref: "case-1" });
  const takedownPending = await add("pending", { takedown_sync_pending: true });
  const held = await add("held", { hosting_generation: 2 });
  await hold(held, 2);
  const returned = await add("returned", { hosting_generation: 2 });
  await hold(returned, 1);
  const moving = await add("moving");
  await transfer(moving, "managed");
  const arriving = await add("arriving", { status: "provisioning" });
  await transfer(arriving, "incoming");
  const operating = await add("operating");
  await admit(operating);
  const several = await add("several", {
    takedown_ref: "case-2",
    takedown_sync_pending: true,
  });
  await admit(several);
  // An arrival's operation is admitted under `arrival:<did>`.
  const arrivalOperating = await add("arrivaloperating", {
    status: "provisioning",
  });
  await admit(`arrival:${arrivalOperating}`);
  // Admissions of a DID without an account and of no DID flag no account.
  await admit(`arrival:${didOf("stranger")}`);
  await admit("email:plain@example.test");

  const { accounts } = await directory.list({ limit: 100 });
  assert.deepEqual(
    Object.fromEntries(accounts.map((row) => [row.did, row.attention])),
    {
      [plain]: [],
      [takenDown]: ["takenDown"],
      [takedownPending]: ["takedownPending"],
      [held]: ["departureHold"],
      // Its hold belongs to an earlier hosting generation.
      [returned]: [],
      [moving]: ["transfer"],
      [arriving]: ["arrival"],
      [operating]: ["operation"],
      [several]: ["takenDown", "takedownPending", "operation"],
      [arrivalOperating]: ["operation"],
    },
  );
  for (const [attention, expected] of Object.entries({
    takenDown: [several, takenDown],
    takedownPending: [several, takedownPending],
    departureHold: [held],
    transfer: [moving],
    arrival: [arriving],
    operation: [arrivalOperating, several, operating],
  }))
    assert.deepEqual(
      didsOf(await directory.list({ limit: 100, attention })),
      expected,
      attention,
    );
});

test("search matches a DID and an email exactly and a handle by its start", async (t) => {
  const { directory, add } = await openFixture(t);
  const email = "shared@example.test";
  const alice = await add("alice", { email });
  // Rows written before addresses and handles were normalized keep their case.
  const albert = await add("albert", {
    email: "Shared@Example.test",
    handle: "ALbert.x.test",
  });
  const malice = await add("malice", { email });
  await add("other", { email: "shared@example.test2" });
  await add("prefixed", { email: "unshared@example.test" });

  const search = async (term) =>
    didsOf(await directory.list({ limit: 10, search: term }));
  assert.deepEqual(await search({ by: "did", did: alice }), [alice]);
  assert.deepEqual(await search({ by: "email", email }), [
    malice,
    albert,
    alice,
  ]);
  assert.deepEqual(await search({ by: "handle", prefix: "al" }), [
    albert,
    alice,
  ]);
  assert.deepEqual(await search({ by: "handle", prefix: "alice.x.test" }), [
    alice,
  ]);
});

test("a search for several DIDs finds those that exist on the hosts asked for", async (t) => {
  const { directory, add } = await openFixture(t);
  const one = await add("one");
  await add("other");
  const two = await add("two", { pds_id: "two" });
  const dids = [one, two, didOf("absent")];
  const list = async (query) =>
    didsOf(
      await directory.list({
        limit: 10,
        search: { by: "dids", dids },
        ...query,
      }),
    );
  assert.deepEqual(await list(), [two, one]);
  assert.deepEqual(await list({ hostIds: ["one"] }), [one]);
  assert.deepEqual(await list({ search: { by: "dids", dids: [] } }), []);
});

test("a search keeps its filters and position across pages", async (t) => {
  const { directory, add } = await openFixture(t);
  const email = "shared@example.test";
  const oldest = await add("oldest", { email });
  await add("unrelated");
  await add("elsewhere", { email, pds_id: "two" });
  const middle = await add("middle", { email });
  const newest = await add("newest", { email });

  const query = { limit: 2, hostId: "one", search: { by: "email", email } };
  const first = await directory.list(query);
  assert.deepEqual(didsOf(first), [newest, middle]);
  const second = await directory.list({ ...query, before: first.next });
  assert.deepEqual(didsOf(second), [oldest]);
  assert.equal(second.next, null);
});

test("an account's detail reports each part of its authority state", async (t) => {
  const { db, directory, add, admit, transfer } = await openFixture(t);
  await seedHosts(db);
  assert.equal(await directory.read(didOf("nobody")), null);

  const email = "owner@example.test";
  const siblingOne = await add("siblingone", { email, pds_id: "two" });
  const did = await add("owner", {
    email,
    hosting_generation: 2,
    takedown_ref: "case-3",
    takedown_sync_pending: true,
    data: JSON.stringify({
      emailVerified: false,
      deleteAfter: "2030-01-02T03:04:05.000Z",
      passwordHash: "hash-that-stays-here",
    }),
  });
  const siblingTwo = await add("siblingtwo", {
    email,
    pds_id: "two",
    status: "deactivated",
  });
  await verifiedUser(db, "owner-user", email);
  await db.insert("account_bindings", { did, user_id: "owner-user" });
  await db.insert("backup_emails", {
    email: "backup@example.test",
    did,
    created_at: new Date().toISOString(),
  });
  const now = await db.databaseTime();
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did,
      source: "one",
      now,
      hostingGeneration: 2,
      reason: "source-pds-not-deactivated",
    }),
  );
  await transfer(did, "incoming");
  await admit(did);

  assert.deepEqual(await directory.read(did), {
    did,
    handle: "owner.x.test",
    email,
    emailConfirmed: false,
    signInBound: true,
    hostId: "one",
    status: "active",
    takedown: { applied: true, ref: "case-3", confirmed: false },
    deleteAfter: "2030-01-02T03:04:05.000Z",
    backupEmails: ["backup@example.test"],
    sharedEmailAccounts: [
      {
        did: siblingOne,
        handle: "siblingone.x.test",
        hostId: "two",
        status: "active",
      },
      {
        did: siblingTwo,
        handle: "siblingtwo.x.test",
        hostId: "two",
        status: "deactivated",
      },
    ],
    sharedEmailMore: false,
    transfer: { kind: "incoming" },
    departureHold: {
      sourceHostId: "one",
      reason: "source-pds-not-deactivated",
      createdAt: now,
    },
    operationPending: true,
    browserSessions: 0,
  });

  const unbound = await directory.read(siblingOne);
  assert.equal(unbound.signInBound, false);
  assert.equal(unbound.browserSessions, 0);
  assert.equal(unbound.emailConfirmed, true);
  assert.deepEqual(unbound.takedown, {
    applied: false,
    ref: null,
    confirmed: true,
  });
  assert.equal(unbound.deleteAfter, null);
  assert.equal(unbound.transfer, null);
  assert.equal(unbound.departureHold, null);
  assert.equal(unbound.operationPending, false);

  await admit(`arrival:${siblingOne}`);
  assert.equal((await directory.read(siblingOne)).operationPending, true);
  assert.equal((await directory.read(siblingTwo)).operationPending, false);
});

test("an account's detail lists at most 50 accounts that share its address", async (t) => {
  const { directory, add } = await openFixture(t);
  const email = "shared@example.test";
  const did = await add("owner", { email });
  const siblings = [];
  for (let index = 0; index < 50; index++)
    siblings.push(await add(`sibling${index}x`, { email }));

  const full = await directory.read(did);
  assert.deepEqual(
    full.sharedEmailAccounts.map((sibling) => sibling.did),
    siblings,
  );
  assert.equal(full.sharedEmailMore, false);

  await add("onemore", { email });
  const capped = await directory.read(did);
  assert.equal(capped.sharedEmailAccounts.length, 50);
  assert.equal(capped.sharedEmailMore, true);
});

test("an account's detail counts live browser sessions and returns no token", async (t) => {
  const { db, directory, add } = await openFixture(t);
  const did = await add("owner");
  await verifiedUser(db, "owner-user", "owner@example.test");
  await verifiedUser(db, "other-user", "other@example.test");
  await db.insert("account_bindings", { did, user_id: "owner-user" });
  const now = Date.now();
  const session = (id, userId, expiresAt) =>
    browserSession(db, id, userId, now - 2 * HOUR, expiresAt);
  await session("live-session-token", "owner-user", now + HOUR);
  await session("expired-session-token", "owner-user", now - HOUR);
  await session("other-session-token", "other-user", now + HOUR);

  const detail = await directory.read(did);
  assert.equal(detail.browserSessions, 1);
  assert.doesNotMatch(JSON.stringify(detail), /session-token/);
});

test("the email filter separates the unconfirmed addresses from all others", async (t) => {
  const { directory, add } = await openFixture(t);
  const data = (emailVerified) => ({ data: JSON.stringify({ emailVerified }) });
  // Rows without the field count as confirmed, as everywhere else.
  const silent = await add("silent");
  const unconfirmed = await add("unconfirmed", data(false));
  const confirmed = await add("confirmed", data(true));
  const elsewhere = await add("elsewhere", { ...data(false), pds_id: "two" });
  const newest = await add("newest", data(false));

  const list = async (query) =>
    didsOf(await directory.list({ limit: 10, ...query }));
  assert.deepEqual(await list({ emailConfirmed: false }), [
    newest,
    elsewhere,
    unconfirmed,
  ]);
  assert.deepEqual(await list({ emailConfirmed: true }), [confirmed, silent]);

  const query = { limit: 1, hostId: "one", emailConfirmed: false };
  const first = await directory.list(query);
  assert.deepEqual(didsOf(first), [newest]);
  assert.equal(first.accounts[0].emailConfirmed, false);
  const second = await directory.list({ ...query, before: first.next });
  assert.deepEqual(didsOf(second), [unconfirmed]);
  assert.equal(second.next, null);
});

test("the start of an email address or a DID matches itself only, without wildcards", async (t) => {
  const { directory, add } = await openFixture(t);
  const underscore = await add("underscore", { email: "a_b@x.test" });
  const letter = await add("letter", { email: "axb@x.test" });
  const mixed = await add("mixed", { email: "A_B@Y.test" });
  const upper = "did:web:Example.test";
  await add("upper", { did: upper });
  await add("lower", { did: "did:web:example.test" });

  const search = async (by, prefix) =>
    didsOf(await directory.list({ limit: 10, search: { by, prefix } }));
  assert.deepEqual(await search("emailPrefix", "a_b@"), [mixed, underscore]);
  assert.deepEqual(await search("emailPrefix", "ax"), [letter]);
  assert.deepEqual(await search("emailPrefix", "a%"), []);
  assert.deepEqual(await search("emailPrefix", "b@x"), []);
  assert.deepEqual(await search("didPrefix", "did:web:Exam"), [upper]);
  assert.deepEqual(await search("didPrefix", didOf("letter").slice(0, 14)), [
    letter,
  ]);
  assert.deepEqual(await search("didPrefix", "did:plc:%"), []);
});

test("a bare term finds an account by handle or by email once, across pages", async (t) => {
  const { directory, add } = await openFixture(t);
  const byHandle = await add("alfa", { email: "other@example.test" });
  const byBoth = await add("alba");
  await add("unrelated");
  const byEmail = await add("bravo", { email: "al@example.test" });

  const query = { limit: 2, search: { by: "handleOrEmail", prefix: "al" } };
  const first = await directory.list(query);
  assert.deepEqual(didsOf(first), [byEmail, byBoth]);
  const second = await directory.list({ ...query, before: first.next });
  assert.deepEqual(didsOf(second), [byHandle]);
  assert.equal(second.next, null);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { openTestDatabase } from "../support/database-fixture.mjs";

const ADMIN = "did:plc:seedadmin123456789012345";
const ALICE = "did:plc:operatoralice12345678901";
const BOB = "did:plc:operatorbob1234567890123";
const UNKNOWN_GROUP = "00000000-0000-4000-8000-000000000000";

async function openFixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  await db.insert(
    "pds_hosts",
    ["pds-a", "pds-b", "pds-c"].map((id, index) => ({
      id,
      revision: 1,
      configured_order: index,
      association: "associated",
      lifecycle: "enabled",
      lifecycle_version: 1,
      active_revision: 1,
      staged_revision: 1,
    })),
  );
  const store = createOperatorGroupStore(db);
  const create = (name, description = null) =>
    store.create({ name, description }, ADMIN);
  return { db, store, create };
}

test("a group is created, listed with its counts, read and renamed", async (t) => {
  const { store, create } = await openFixture(t);
  assert.deepEqual(await store.list(), []);

  const ops = await create("ops", "Runs the\nEuropean hosts");
  const empty = await store.create(
    { name: "Archive", description: null },
    null,
  );
  assert.equal(ops.createdByDid, ADMIN);
  assert.equal(empty.createdByDid, null);
  await store.addMember(ops.id, ALICE, ADMIN);
  await store.addMember(ops.id, BOB, null);
  await store.grantHost(ops.id, "pds-a", ADMIN);

  const listed = await store.list();
  assert.deepEqual(
    listed.map(({ name, members, hosts }) => ({ name, members, hosts })),
    [
      { name: "Archive", members: 0, hosts: 0 },
      { name: "ops", members: 2, hosts: 1 },
    ],
  );
  const detail = await store.read(ops.id);
  assert.equal(detail.description, "Runs the\nEuropean hosts");
  assert.deepEqual(
    new Map(detail.members.map(({ did, addedByDid }) => [did, addedByDid])),
    new Map([
      [ALICE, ADMIN],
      [BOB, null],
    ]),
  );
  assert.deepEqual(
    detail.hosts.map(({ hostId, grantedByDid }) => [hostId, grantedByDid]),
    [["pds-a", ADMIN]],
  );

  const renamed = await store.update(ops.id, {
    name: "Europe",
    description: null,
  });
  assert.deepEqual(renamed, await store.read(ops.id));
  assert.deepEqual(
    [renamed.name, renamed.description, renamed.members.length],
    ["Europe", null, 2],
  );
  assert.equal(renamed.createdAt, ops.createdAt);
  assert.equal(await store.read(UNKNOWN_GROUP), null);
});

test("a group name is taken whatever its case, except by the group itself", async (t) => {
  const { store, create } = await openFixture(t);
  const ops = await create("ops");
  const other = await create("other");
  const taken = { message: "OperatorGroupNameTaken" };
  await assert.rejects(create("Ops"), taken);
  await assert.rejects(
    store.update(other.id, { name: "OPS", description: null }),
    taken,
  );
  assert.equal((await store.read(other.id)).name, "other");
  for (const name of ["ops", "Ops"])
    assert.equal(
      (await store.update(ops.id, { name, description: null })).name,
      name,
    );

  const raced = await Promise.allSettled([create("Night"), create("night")]);
  assert.deepEqual(raced.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(
    raced.find(({ status }) => status === "rejected").reason.message,
    "OperatorGroupNameTaken",
  );
  assert.equal((await store.list()).length, 3);
});

test("deleting a group deletes its members and grants and no others", async (t) => {
  const { db, store, create } = await openFixture(t);
  const [gone, kept] = [await create("gone"), await create("kept")];
  for (const { id } of [gone, kept]) {
    await store.addMember(id, ALICE, ADMIN);
    await store.grantHost(id, "pds-a", ADMIN);
  }
  await store.remove(gone.id, ADMIN);
  for (const table of ["operator_group_members", "operator_group_pds_grants"])
    assert.deepEqual(
      (await db.read(table)).map((row) => row.group_id),
      [kept.id],
      table,
    );
  assert.equal(await store.read(gone.id), null);
  assert.equal((await db.read("pds_hosts")).length, 3);
});

test("a write that cannot apply is refused with its own code", async (t) => {
  const { store, create } = await openFixture(t);
  const { id } = await create("ops");
  await store.addMember(id, ALICE, ADMIN);
  await store.grantHost(id, "pds-a", ADMIN);
  const before = await store.read(id);
  for (const [write, message] of [
    [() => store.addMember(id, ALICE, null), "OperatorGroupMemberExists"],
    [() => store.removeMember(id, BOB, ADMIN), "OperatorGroupMemberNotFound"],
    [() => store.grantHost(id, "pds-a", null), "OperatorGroupGrantExists"],
    [() => store.revokeHost(id, "pds-b", ADMIN), "OperatorGroupGrantNotFound"],
    [() => store.grantHost(id, "pds-unknown", ADMIN), "NotFound"],
    ...[
      (group) => store.update(group, { name: "new", description: null }),
      (group) => store.remove(group, ADMIN),
      (group) => store.addMember(group, BOB, ADMIN),
      (group) => store.removeMember(group, ALICE, ADMIN),
      (group) => store.grantHost(group, "pds-b", ADMIN),
      (group) => store.revokeHost(group, "pds-a", ADMIN),
    ].map((unknown) => [() => unknown(UNKNOWN_GROUP), "OperatorGroupNotFound"]),
  ])
    await assert.rejects(write, { message }, String(write));
  assert.deepEqual(await store.read(id), before);
  assert.equal((await store.list()).length, 1);
});

test("an operator's hosts are those of all its groups, as the caller's transaction sees them", async (t) => {
  const { db, store, create } = await openFixture(t);
  const hostsOf = async (did) =>
    (await store.resolveOperatorHostIds(did)).sort();
  const [one, two] = [await create("one"), await create("two")];
  for (const { id } of [one, two]) await store.addMember(id, ALICE, ADMIN);
  await store.addMember(two.id, BOB, ADMIN);
  assert.deepEqual(await hostsOf(ALICE), []);
  for (const [group, hostId] of [
    [one, "pds-a"],
    [one, "pds-b"],
    [two, "pds-b"],
    [two, "pds-c"],
  ])
    await store.grantHost(group.id, hostId, ADMIN);
  assert.deepEqual(await hostsOf(ALICE), ["pds-a", "pds-b", "pds-c"]);
  assert.deepEqual(await hostsOf(BOB), ["pds-b", "pds-c"]);
  assert.deepEqual(await hostsOf(ADMIN), []);

  let inside;
  await assert.rejects(
    db.transact(async () => {
      await store.revokeHost(one.id, "pds-a", ADMIN);
      inside = await hostsOf(ALICE);
      throw new Error("rolled back");
    }),
    { message: "rolled back" },
  );
  assert.deepEqual(inside, ["pds-b", "pds-c"]);
  assert.deepEqual(await hostsOf(ALICE), ["pds-a", "pds-b", "pds-c"]);
  assert.deepEqual(await db.snapshot(() => hostsOf(BOB)), ["pds-b", "pds-c"]);

  await store.removeMember(two.id, ALICE, ADMIN);
  assert.deepEqual(await hostsOf(ALICE), ["pds-a", "pds-b"]);
  await store.revokeHost(one.id, "pds-a", ADMIN);
  await store.revokeHost(one.id, "pds-b", ADMIN);
  assert.deepEqual(await hostsOf(ALICE), []);
  assert.deepEqual(await hostsOf(BOB), ["pds-b", "pds-c"]);
  await store.remove(two.id, ADMIN);
  assert.deepEqual(await hostsOf(BOB), []);
});

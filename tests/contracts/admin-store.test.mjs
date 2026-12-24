import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const SEED_DID = "did:plc:seedadmin123456789012345";
const SECOND_DID = "did:plc:secondadmin1234567890123";
const OTHER_DID = "did:plc:notanadmin12345678901234";
const FLEET_ADMIN = { role: "fleet-admin", allowedHostIds: "all" };
const operatorOf = (...hostIds) => ({
  role: "pds-operator",
  allowedHostIds: new Set(hostIds),
});

/** A session of the DID, which Entryway signed in. Who else can do so is in
 * `admin-sign-in.test.mjs`. */
const signIn = (store, did, handle) =>
  store.createSession({
    did,
    handle,
    byEntryway: true,
    pdsUrl: "https://pds-a.example.org/",
  });

const adminDids = async (store) =>
  (await store.listAdmins()).map((row) => row.did);

async function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-admin-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(config);
  t.after(() => db.close());
  return { db, store: createAdminStore(db), config };
}

/** An administrator, and two operator groups: one with pds-a and pds-b, one
 * with pds-b and pds-c. */
async function openGroupFixture(t) {
  const { db, store } = await openFixture(t);
  await store.seedInitialAdmin(SEED_DID);
  await db.insert(
    "pds_hosts",
    ["pds-a", "pds-b", "pds-c", "pds-d"].map((id, index) => ({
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
  const groups = createOperatorGroupStore(db);
  const add = async (name, hostIds) => {
    const { id } = await groups.create({ name, description: null }, SEED_DID);
    for (const hostId of hostIds) await groups.grantHost(id, hostId, SEED_DID);
    return id;
  };
  return {
    db,
    store,
    groups,
    first: await add("first", ["pds-a", "pds-b"]),
    second: await add("second", ["pds-b", "pds-c"]),
    empty: await add("empty", []),
  };
}

test("seedInitialAdmin seeds once and stays removed across restarts", async (t) => {
  const { store } = await openFixture(t);
  assert.deepEqual(await store.listAdmins(), []);

  const first = await store.seedInitialAdmin(SEED_DID);
  assert.equal(first.seeded, true);
  assert.deepEqual(await store.scopeOf(SEED_DID), FLEET_ADMIN);

  // Idempotent repeat seeding does nothing.
  const second = await store.seedInitialAdmin(SEED_DID);
  assert.equal(second.seeded, false);

  // Add second admin and remove the seed DID.
  const added = await store.addAdmin(SECOND_DID, SEED_DID);
  assert.equal(added.did, SECOND_DID);
  assert.equal(added.addedByDid, SEED_DID);

  const removed = await store.removeAdmin(SEED_DID, SECOND_DID);
  assert.deepEqual(removed, { removed: true, remaining: 1 });
  assert.equal(await store.scopeOf(SEED_DID), null);

  // Simulating a restart with ADMIN_SEED_DID still set must NOT re-add it.
  const afterRestart = await store.seedInitialAdmin(SEED_DID);
  assert.equal(afterRestart.seeded, false);
  assert.equal(await store.scopeOf(SEED_DID), null);
  assert.deepEqual(await adminDids(store), [SECOND_DID]);
});

test("removeAdmin rejects removing the last remaining admin atomically", async (t) => {
  const { store } = await openFixture(t);
  await store.seedInitialAdmin(SEED_DID);
  await assert.rejects(
    () => store.removeAdmin(SEED_DID, SECOND_DID),
    /LastAdminCannotBeRemoved/,
  );
  assert.deepEqual(await store.scopeOf(SEED_DID), FLEET_ADMIN);
  await assert.rejects(
    () => store.removeAdmin(OTHER_DID, SECOND_DID),
    /AdminNotFound/,
  );
  await assert.rejects(
    () => store.addAdmin(SEED_DID, SEED_DID),
    /AdminAlreadyExists/,
  );
  await assert.rejects(
    () => store.addAdmin("not-a-did", SEED_DID),
    /InvalidAdminDid/,
  );
});

test("a DID's scope is its administrator role, or the hosts of all its groups", async (t) => {
  const { store, groups, first, second, empty } = await openGroupFixture(t);
  assert.deepEqual(await store.scopeOf(SEED_DID), FLEET_ADMIN);
  assert.equal(await store.scopeOf(OTHER_DID), null);

  // A group without a PDS gives no role.
  assert.equal(await store.consoleRoleOf(OTHER_DID), null);
  await groups.addMember(empty, OTHER_DID, SEED_DID);
  assert.equal(await store.scopeOf(OTHER_DID), null);
  await assert.rejects(() => signIn(store, OTHER_DID), /AdminNotAuthorized/);
  // It protects the account all the same.
  assert.equal(await store.consoleRoleOf(OTHER_DID), "pds-operator");
  assert.equal(await store.consoleRoleOf(SEED_DID), "fleet-admin");
  await groups.addMember(first, OTHER_DID, SEED_DID);
  await groups.addMember(second, OTHER_DID, SEED_DID);
  assert.deepEqual(
    await store.scopeOf(OTHER_DID),
    operatorOf("pds-a", "pds-b", "pds-c"),
  );

  await groups.addMember(first, SEED_DID, SEED_DID);
  assert.deepEqual(await store.scopeOf(SEED_DID), FLEET_ADMIN);
  assert.equal(await store.scopeOf("not-a-did"), null);
});

test("an operator's session follows each grant and ends with the last one", async (t) => {
  const { db, store, groups, first, second } = await openGroupFixture(t);
  await assert.rejects(() => signIn(store, OTHER_DID), /AdminNotAuthorized/);
  await groups.addMember(first, OTHER_DID, SEED_DID);
  await groups.addMember(second, OTHER_DID, SEED_DID);
  const session = await signIn(store, OTHER_DID);
  assert.deepEqual(session.scope, operatorOf("pds-a", "pds-b", "pds-c"));
  const scope = async () => (await store.readSession(session.id)).scope;

  // pds-b stays granted through the other group.
  await groups.revokeHost(first, "pds-b", SEED_DID);
  assert.deepEqual(await scope(), operatorOf("pds-a", "pds-b", "pds-c"));
  await groups.revokeHost(first, "pds-a", SEED_DID);
  assert.deepEqual(await scope(), operatorOf("pds-b", "pds-c"));
  await groups.grantHost(first, "pds-d", SEED_DID);
  assert.deepEqual(await scope(), operatorOf("pds-b", "pds-c", "pds-d"));
  await groups.remove(second, SEED_DID);
  assert.deepEqual(await scope(), operatorOf("pds-d"));

  await groups.removeMember(first, OTHER_DID, SEED_DID);
  assert.equal(await store.readSession(session.id), "no-role");
  assert.deepEqual(await db.read("admin_sessions"), []);
  assert.equal(await store.readSession(session.id), null);
});

test("a removed administrator who is an operator keeps the session with the lower role", async (t) => {
  const { store, groups, first } = await openGroupFixture(t);
  await store.addAdmin(OTHER_DID, SEED_DID);
  await groups.addMember(first, OTHER_DID, SEED_DID);
  const session = await signIn(store, OTHER_DID);
  assert.deepEqual(session.scope, FLEET_ADMIN);
  await store.removeAdmin(OTHER_DID, SECOND_DID);
  assert.deepEqual(await store.readSession(session.id), {
    ...session,
    scope: operatorOf("pds-a", "pds-b"),
  });
});

test("a stored session does not come back with a role that its DID gets again", async (t) => {
  const { db, store, groups, first, empty } = await openGroupFixture(t);
  const stored = async () =>
    (await db.read("admin_sessions")).map(({ did }) => did).sort();
  const seed = await signIn(store, SEED_DID);

  // No request uses a session between the loss of a role and its return.
  await store.addAdmin(OTHER_DID, SEED_DID);
  const removed = await signIn(store, OTHER_DID);
  await store.removeAdmin(OTHER_DID, SECOND_DID);
  await store.addAdmin(OTHER_DID, SEED_DID);
  assert.equal(await store.readSession(removed.id), null);

  // A promotion needs a new sign-in, also from the role of an operator.
  const demoted = await signIn(store, OTHER_DID);
  await groups.addMember(first, OTHER_DID, SEED_DID);
  await store.removeAdmin(OTHER_DID, SECOND_DID);
  await store.addAdmin(OTHER_DID, SEED_DID);
  assert.equal(await store.readSession(demoted.id), null);
  await store.removeAdmin(OTHER_DID, SECOND_DID);

  const member = await signIn(store, OTHER_DID);
  await groups.removeMember(first, OTHER_DID, SEED_DID);
  await groups.addMember(first, OTHER_DID, SEED_DID);
  assert.equal(await store.readSession(member.id), null);

  // The only grant is revoked and given again. Members with a role elsewhere,
  // and DIDs outside the group, keep their sessions.
  await groups.grantHost(empty, "pds-d", SEED_DID);
  await groups.addMember(empty, SECOND_DID, SEED_DID);
  await groups.addMember(empty, OTHER_DID, SEED_DID);
  const only = await signIn(store, SECOND_DID);
  const both = await signIn(store, OTHER_DID);
  await groups.revokeHost(empty, "pds-d", SEED_DID);
  await groups.grantHost(empty, "pds-d", SEED_DID);
  assert.equal(await store.readSession(only.id), null);
  assert.equal((await store.readSession(both.id)).did, OTHER_DID);
  assert.equal((await store.readSession(seed.id)).did, SEED_DID);

  // Another group for a DID that has a role changes no session, and a change
  // that is refused ends none.
  await groups.addMember(empty, SEED_DID, SEED_DID);
  await assert.rejects(
    () => store.addAdmin(SEED_DID, SEED_DID),
    /AdminAlreadyExists/,
  );
  assert.deepEqual(await stored(), [OTHER_DID, SEED_DID].sort());
});

test("an operator who is seeded as the first administrator signs in again", async (t) => {
  const { db, store } = await openFixture(t);
  await db.insert("pds_hosts", {
    id: "pds-a",
    revision: 1,
    configured_order: 0,
    association: "associated",
    lifecycle: "enabled",
    lifecycle_version: 1,
    active_revision: 1,
    staged_revision: 1,
  });
  const groups = createOperatorGroupStore(db);
  const { id } = await groups.create({ name: "ops", description: null }, null);
  await groups.grantHost(id, "pds-a", null);
  await groups.addMember(id, SEED_DID, null);
  const session = await signIn(store, SEED_DID);
  await store.seedInitialAdmin(SEED_DID);
  assert.equal(await store.readSession(session.id), null);
});

test("admin sessions require active admin membership and end after admin removal", async (t) => {
  const { store } = await openFixture(t);
  await store.seedInitialAdmin(SEED_DID);
  await store.addAdmin(SECOND_DID, SEED_DID);

  await assert.rejects(
    () => signIn(store, OTHER_DID, "other.test"),
    /AdminNotAuthorized/,
  );

  const session = await signIn(store, SEED_DID, "seed.test");
  assert.equal(session.did, SEED_DID);
  assert.equal(session.handle, "seed.test");
  assert.ok(session.csrf.length >= 32);

  const loaded = await store.readSession(session.id);
  assert.deepEqual(loaded, session);

  // The first read after the removal says why the session ended.
  await store.removeAdmin(SEED_DID, SECOND_DID);
  assert.equal(await store.readSession(session.id), "no-role");
  assert.equal(await store.readSession(session.id), null);

  // Logout deletes the session cleanly.
  const secondSession = await signIn(store, SECOND_DID);
  await store.deleteSession(secondSession.id);
  assert.equal(await store.readSession(secondSession.id), null);
});

test("the oauth state store keeps, replaces, deletes and expires entries", async (t) => {
  const { store } = await openFixture(t);
  const states = store.oauthStateStore(60_000);

  await states.set("k1", { verifier: "abc" });
  assert.deepEqual(await states.get("k1"), { verifier: "abc" });

  await states.set("k1", { verifier: "updated" });
  assert.deepEqual(await states.get("k1"), { verifier: "updated" });

  await states.del("k1");
  assert.equal(await states.get("k1"), undefined);

  await store.oauthStateStore(-1).set("k1", { verifier: "expired" });
  assert.equal(await states.get("k1"), undefined);
});

test("tokens that an earlier release stored are not read, and are deleted when they expire", async (t) => {
  const { db, store } = await openFixture(t);
  const now = await db.databaseTime();
  for (const [key, expires_at] of [
    ["expired", now - 1],
    ["current", now + 60_000],
  ])
    await db.insert("admin_oauth_store", {
      kind: "session",
      key,
      value: "{}",
      expires_at,
    });
  const states = store.oauthStateStore();
  assert.equal(await states.get("current"), undefined);
  await states.set("k1", {});
  assert.deepEqual(
    (await db.read("admin_oauth_store")).map(({ key }) => key).sort(),
    ["current", "k1"],
  );
});

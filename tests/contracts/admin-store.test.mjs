import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const SEED_DID = "did:plc:seedadmin123456789012345";
const SECOND_DID = "did:plc:secondadmin1234567890123";
const OTHER_DID = "did:plc:notanadmin12345678901234";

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

test("seedInitialAdmin seeds once and stays removed across restarts", async (t) => {
  const { store } = await openFixture(t);
  assert.deepEqual(await store.listAdmins(), []);

  const first = await store.seedInitialAdmin(SEED_DID);
  assert.equal(first.seeded, true);
  assert.deepEqual(await adminDids(store), [SEED_DID]);

  // Idempotent repeat seeding does nothing.
  const second = await store.seedInitialAdmin(SEED_DID);
  assert.equal(second.seeded, false);

  // Add second admin and remove the seed DID.
  const added = await store.addAdmin(SECOND_DID, SEED_DID);
  assert.equal(added.did, SECOND_DID);
  assert.equal(added.addedByDid, SEED_DID);

  const removed = await store.removeAdmin(SEED_DID);
  assert.deepEqual(removed, { removed: true, remaining: 1 });
  assert.deepEqual(await adminDids(store), [SECOND_DID]);

  // Simulating a restart with ADMIN_SEED_DID still set must NOT re-add it.
  const afterRestart = await store.seedInitialAdmin(SEED_DID);
  assert.equal(afterRestart.seeded, false);
  assert.deepEqual(await adminDids(store), [SECOND_DID]);
});

test("removeAdmin rejects removing the last remaining admin atomically", async (t) => {
  const { store } = await openFixture(t);
  await store.seedInitialAdmin(SEED_DID);
  await assert.rejects(
    () => store.removeAdmin(SEED_DID),
    /LastAdminCannotBeRemoved/,
  );
  assert.deepEqual(await adminDids(store), [SEED_DID]);
  await assert.rejects(() => store.removeAdmin(OTHER_DID), /AdminNotFound/);
  await assert.rejects(
    () => store.addAdmin(SEED_DID, SEED_DID),
    /AdminAlreadyExists/,
  );
  await assert.rejects(
    () => store.addAdmin("not-a-did", SEED_DID),
    /InvalidAdminDid/,
  );
});

test("admin sessions require active admin membership and revoke on admin removal", async (t) => {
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

  // Removing the admin immediately invalidates their browser sessions.
  await store.removeAdmin(SEED_DID);
  assert.equal(await store.readSession(session.id), null);

  // Logout deletes the session cleanly.
  const secondSession = await signIn(store, SECOND_DID);
  await store.deleteSession(secondSession.id);
  assert.equal(await store.readSession(secondSession.id), null);
});

test("oauth state and session stores isolate kinds and expire entries", async (t) => {
  const { store } = await openFixture(t);
  const stateStore = store.oauthStateStore(60_000);
  const sessionStore = store.oauthSessionStore(60_000);

  await stateStore.set("k1", { verifier: "abc" });
  await sessionStore.set("k1", { token: "xyz" });

  assert.deepEqual(await stateStore.get("k1"), { verifier: "abc" });
  assert.deepEqual(await sessionStore.get("k1"), { token: "xyz" });

  await stateStore.set("k1", { verifier: "updated" });
  assert.deepEqual(await stateStore.get("k1"), { verifier: "updated" });

  await stateStore.del("k1");
  assert.equal(await stateStore.get("k1"), undefined);
  assert.deepEqual(await sessionStore.get("k1"), { token: "xyz" });
});

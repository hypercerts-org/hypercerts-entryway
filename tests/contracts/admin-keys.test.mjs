import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { fleetAdmin } from "../../dist/src/accounts/admin-audit.js";
import {
  adminKeyDigest,
  newAdminKey,
  parseAdminKey,
} from "../../dist/src/database/admin-key-digest.js";
import { createAdminKeyStore } from "../../dist/src/database/drizzle/admin-keys.js";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";

const ADMIN = "did:plc:seedadmin123456789012345";
const OTHER_ADMIN = "did:plc:secondadmin1234567890123";
const ALICE = "did:plc:operatoralice12345678901";
const BOB = "did:plc:operatorbob1234567890123";
const DAY = 24 * 60 * 60_000;

const operator = (did) => ({ did, role: "pds-operator" });
/** Alice and Bob sign in as operators, and everybody else as an administrator. */
const actorOf = (did) =>
  [ALICE, BOB].includes(did) ? operator(did) : fleetAdmin(did);

/** Two served PDSes, two administrators, and Alice and Bob in one group with
 * both PDSes. Alice is in a second group with pds-a as well. */
async function openFixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const { lifecycle } = await seedRegistry(
    db,
    ["pds-a", "pds-b"].map((id) => ({
      id,
      did: `did:web:${id}.example`,
      url: `https://${id}.example/`,
    })),
  );
  const store = createAdminKeyStore(db);
  const admins = createAdminStore(db);
  await admins.seedInitialAdmin(ADMIN);
  await admins.addAdmin(OTHER_ADMIN, ADMIN);
  const groups = createOperatorGroupStore(db);
  const addGroup = async (name, hostIds, dids) => {
    const { id } = await groups.create({ name, description: null }, ADMIN);
    for (const did of dids) await groups.addMember(id, did, ADMIN);
    for (const hostId of hostIds) await groups.grantHost(id, hostId, ADMIN);
    return id;
  };
  const shared = await addGroup("shared", ["pds-a", "pds-b"], [ALICE, BOB]);
  /** Creates a key, and answers with what its holder has. */
  const create = async (
    did,
    hostId = "pds-a",
    overrides = {},
    actor = actorOf(did),
  ) => {
    const credential = newAdminKey();
    const key = await store.create(
      {
        id: credential.id,
        label: "a tool",
        hostId,
        capabilities: ["/atproto/admin"],
        expiresAt: Date.now() + DAY,
        secretDigest: adminKeyDigest(credential),
        ...overrides,
      },
      actor,
    );
    return { ...credential, stored: key };
  };
  const works = async (credential) =>
    (await store.authenticate(credential.id, adminKeyDigest(credential))) !==
    null;
  const rewrite = (id, fields) =>
    db.update(
      "delegated_admin_keys",
      fields,
      eq(db.tables.delegated_admin_keys.id, id),
    );
  const stored = async (id) =>
    (await db.read("delegated_admin_keys")).find((row) => row.id === id);
  return {
    db,
    lifecycle,
    store,
    admins,
    groups,
    addGroup,
    shared,
    create,
    works,
    rewrite,
    stored,
  };
}

test("only the text of a key is read as one", () => {
  const { id, secret, key } = newAdminKey();
  assert.deepEqual(parseAdminKey(key), { id, secret });
  for (const other of [
    "",
    `${key} `,
    `x${key}`,
    `${key}\n`,
    key.replace("ewk1", "ewk2"),
    `ewk1.${secret}.${id}`,
    `ewk1.${id}`,
  ])
    assert.equal(parseAdminKey(other), null, other);
});

test("a key authenticates with its secret only, and the secret is not stored", async (t) => {
  const f = await openFixture(t);
  const credential = await f.create(ADMIN);
  const { id, secret, key, stored } = credential;
  const row = await f.stored(id);
  for (const text of [key, secret]) {
    assert.ok(!JSON.stringify(row).includes(text));
    assert.ok(!JSON.stringify(stored).includes(text));
  }
  // Another digest would end every key that is in use.
  assert.equal(
    row.secret_hash,
    createHash("sha256")
      .update(JSON.stringify(["admin-key", 1, id, secret]))
      .digest("base64"),
  );
  const digest = adminKeyDigest(credential);
  assert.ok(!JSON.stringify(stored).includes(digest.toString("base64")));
  assert.deepEqual(await f.store.authenticate(id, digest), stored);

  // One answer, whatever the reason.
  const other = newAdminKey();
  const refused = [
    [id, adminKeyDigest({ id, secret: other.secret })],
    [other.id, adminKeyDigest(other)],
    [other.id, digest],
    [other.id, Buffer.alloc(32)],
  ];
  for (const attempt of refused)
    assert.equal(await f.store.authenticate(...attempt), null);
  // The database's clock decides, so the row's time is moved and not this one.
  await f.rewrite(id, { expires_at: (await f.db.databaseTime()) - 1 });
  assert.equal(await f.works(credential), false);
  await assert.rejects(f.store.assertUsable(id), {
    message: "AdminKeyUnusable",
  });
  await f.rewrite(id, { expires_at: (await f.db.databaseTime()) + DAY });
  assert.equal(await f.works(credential), true);
  await f.store.revoke(id, actorOf(ADMIN));
  assert.equal(await f.works(credential), false);
  await assert.rejects(f.store.assertUsable(other.id), {
    message: "AdminKeyUnusable",
  });
});

test("a key of another kind has no secret that authenticates", async (t) => {
  const f = await openFixture(t);
  const credential = await f.create(ADMIN);
  await f.rewrite(credential.id, {
    secret_hash: null,
    audience_did: "did:key:zDelegate",
  });
  for (const digest of [adminKeyDigest(credential), Buffer.alloc(32)])
    assert.equal(await f.store.authenticate(credential.id, digest), null);
});

test("whether a key is usable is read on the caller's transaction", async (t) => {
  const f = await openFixture(t);
  const { id } = await f.create(ADMIN);
  await assert.rejects(
    f.db.transact(async () => {
      await f.store.assertUsable(id);
      await f.store.revoke(id, actorOf(ADMIN));
      await f.store.assertUsable(id);
    }),
    { message: "AdminKeyUnusable" },
  );
  await f.store.assertUsable(id);
});

test("a key belongs to the right that its creator has when it is made", async (t) => {
  const f = await openFixture(t);
  const second = await f.addGroup("second", ["pds-a"], [ALICE]);
  const groupOf = async (did, hostId) =>
    (await f.create(did, hostId)).stored.groupId;
  assert.equal(await groupOf(null), null);
  assert.equal(await groupOf(ADMIN), null);
  assert.equal(await groupOf(ALICE), [f.shared, second].sort()[0]);
  assert.equal(await groupOf(ALICE, "pds-b"), f.shared);

  const refused = { message: "PdsNotAdministered" };
  await f.groups.revokeHost(f.shared, "pds-b", ADMIN);
  for (const [did, hostId] of [
    [BOB, "pds-b"],
    // No sign that this PDS does not exist.
    [BOB, "pds-unknown"],
    ["did:plc:nobodynobodynobodynobody", "pds-a"],
  ])
    await assert.rejects(f.create(did, hostId), refused);
  await assert.rejects(f.create(ADMIN, "pds-unknown"), { message: "NotFound" });

  // Who is an administrator no more, but an operator, gets an operator's key.
  await f.admins.removeAdmin(OTHER_ADMIN, ADMIN);
  await assert.rejects(f.create(OTHER_ADMIN), refused);
  await f.groups.addMember(f.shared, OTHER_ADMIN, ADMIN);
  const ofOperator = await f.create(OTHER_ADMIN);
  assert.equal(ofOperator.stored.groupId, f.shared);

  // It does not depend on a role that they get and lose later.
  await f.admins.addAdmin(OTHER_ADMIN, ADMIN);
  const ofAdministrator = await f.create(OTHER_ADMIN);
  await f.admins.removeAdmin(OTHER_ADMIN, ADMIN);
  assert.equal(await f.works(ofAdministrator), false);
  assert.equal(await f.works(ofOperator), true);
});

/** Each change that takes a right to a PDS, the names of the keys that end with
 * it, and the change that gives the right back. */
const cascades = {
  "a revoked grant": {
    lose: (f) => f.groups.revokeHost(f.shared, "pds-a", ADMIN),
    ends: ["alice on a", "bob on a"],
    restore: (f) => f.groups.grantHost(f.shared, "pds-a", ADMIN),
  },
  "a removed member": {
    lose: (f) => f.groups.removeMember(f.shared, ALICE, ADMIN),
    ends: ["alice on a", "alice on b"],
    restore: (f) => f.groups.addMember(f.shared, ALICE, ADMIN),
  },
  "a deleted group": {
    lose: (f) => f.groups.remove(f.shared, ADMIN),
    ends: ["alice on a", "alice on b", "bob on a"],
  },
  "a removed administrator": {
    lose: (f) => f.admins.removeAdmin(OTHER_ADMIN, ADMIN),
    ends: ["other administrator on a"],
    restore: (f) => f.admins.addAdmin(OTHER_ADMIN, ADMIN),
  },
  "an administrator who becomes an operator": {
    prepare: (f) => f.groups.addMember(f.shared, OTHER_ADMIN, ADMIN),
    lose: (f) => f.admins.removeAdmin(OTHER_ADMIN, ADMIN),
    ends: ["other administrator on a"],
    restore: (f) => f.admins.addAdmin(OTHER_ADMIN, ADMIN),
  },
  "a retired PDS": {
    prepare: (f) =>
      f.lifecycle.transition("pds-a", "drain", 1, 1, "drain pds-a"),
    lose: (f) =>
      f.lifecycle.transition("pds-a", "retire", 1, 2, "retire pds-a"),
    ends: [
      "administrator on a",
      "alice on a",
      "alice's other group",
      "bob on a",
      "other administrator on a",
      "shared password on a",
    ],
    // The transition does not know who asked for it.
    by: null,
  },
};
for (const [
  cause,
  { prepare, lose, ends, restore, by = ADMIN },
] of Object.entries(cascades))
  test(`${cause} ends the keys that depend on it, in its transaction and for good`, async (t) => {
    const f = await openFixture(t);
    const keys = {
      "shared password on a": await f.create(null),
      "administrator on a": await f.create(ADMIN),
      "administrator on b": await f.create(ADMIN, "pds-b"),
      "other administrator on a": await f.create(OTHER_ADMIN),
      "alice on a": await f.create(ALICE),
      "alice on b": await f.create(ALICE, "pds-b"),
      "bob on a": await f.create(BOB),
    };
    const second = await f.addGroup("second", ["pds-a"], [ALICE]);
    keys["alice's other group"] = await f.create(ALICE);
    await f.rewrite(keys["alice's other group"].id, { group_id: second });
    await prepare?.(f);
    const working = async () => {
      const names = [];
      for (const [name, credential] of Object.entries(keys))
        if (await f.works(credential)) names.push(name);
      return names;
    };
    const all = Object.keys(keys);
    assert.deepEqual(await working(), all);

    await assert.rejects(
      f.db.transact(async () => {
        await lose(f);
        for (const name of ends)
          await assert.rejects(f.store.assertUsable(keys[name].id), {
            message: "AdminKeyUnusable",
          });
        throw new Error("rolled back");
      }),
      { message: "rolled back" },
    );
    assert.deepEqual(await working(), all);

    await lose(f);
    const left = all.filter((name) => !ends.includes(name));
    assert.deepEqual(await working(), left);
    for (const name of all) {
      const row = await f.stored(keys[name].id);
      assert.equal(row.revoked_at !== null, ends.includes(name), name);
      assert.equal(row.revoked_by_did, ends.includes(name) ? by : null, name);
    }
    await restore?.(f);
    assert.deepEqual(await working(), left);
  });

test("a retirement that is refused ends no key, and a retired PDS gets none", async (t) => {
  const f = await openFixture(t);
  const credential = await f.create(null);
  await f.lifecycle.transition("pds-a", "drain", 1, 1, "drain");
  const retire = () =>
    f.lifecycle.transition("pds-a", "retire", 1, 2, "retire");
  await f.db.set("registration:intents", "reserved", { pdsId: "pds-a" });
  await assert.rejects(retire(), {
    message: "PdsEnrollmentReferencesUnmapped",
  });
  assert.equal(await f.works(credential), true);
  await f.db.delete("registration:intents", "reserved");
  await retire();
  assert.equal(await f.works(credential), false);
  await assert.rejects(f.create(null), { message: "AdminKeyHostUnfit" });
});

test("a grant is stored as one key for each root, for the group of its maker, and never as a secret", async (t) => {
  const f = await openFixture(t);
  const input = {
    label: "a signer",
    hostId: "pds-a",
    audienceDid: "did:key:zDelegate",
    expiresAt: Date.now() + DAY,
  };
  const roots = ["one", "two"].map((name) => ({
    cid: `cid-${name}`,
    command: `/atproto/admin/${name}`,
  }));
  const groupsSeen = [];
  const sign = async (groupId) => {
    groupsSeen.push(groupId);
    return roots;
  };
  const created = await f.store.createGrant(input, sign, actorOf(BOB));
  assert.deepEqual(groupsSeen, [f.shared]);
  assert.deepEqual(
    created.map(({ root }) => root),
    roots,
  );
  for (const { key, root } of created) {
    assert.deepEqual(
      [key.id, key.capabilities, key.audienceDid, key.groupId],
      [root.cid, [root.command], input.audienceDid, f.shared],
    );
    assert.deepEqual(await f.store.readGrant(root.cid), key);
    // No secret opens it, not even the one that stands for a missing digest.
    for (const digest of [Buffer.alloc(32), Buffer.alloc(0)])
      assert.equal(await f.store.authenticate(root.cid, digest), null);
  }
  const { id } = await f.create(BOB);
  assert.equal(await f.store.readGrant(id), null);
  assert.equal(await f.store.readGrant("cid-none"), null);

  const [{ key }] = created;
  await f.store.recordUse(key);
  const used = await f.store.readGrant(key.id);
  assert.ok(used.lastUsedAt);
  await f.store.recordUse(used);
  assert.deepEqual(await f.store.readGrant(key.id), used);

  await f.groups.removeMember(f.shared, BOB, ADMIN);
  for (const { cid } of roots) assert.equal(await f.store.readGrant(cid), null);
  await assert.rejects(f.store.createGrant(input, sign, actorOf(BOB)), {
    message: "PdsNotAdministered",
  });
  assert.equal(groupsSeen.length, 1);
});

test("a grant that exceeds the limit of a PDS stores none of its keys", async (t) => {
  const f = await openFixture(t);
  const grant = (names) =>
    f.store.createGrant(
      {
        label: "a signer",
        hostId: "pds-a",
        audienceDid: "did:key:zDelegate",
        expiresAt: Date.now() + DAY,
      },
      async () => names.map((cid) => ({ cid, command: "/atproto/admin/read" })),
      actorOf(null),
    );
  await grant(Array.from({ length: 99 }, (_, index) => `cid-${index}`));
  await assert.rejects(grant(["one", "two"]), {
    message: "AdminKeyLimitReached",
  });
  assert.equal((await f.store.listForHost("pds-a")).length, 99);
  await grant(["one"]);
});

test("a PDS has at most 100 usable keys, and the ended ones make room", async (t) => {
  const f = await openFixture(t);
  const now = await f.db.databaseTime();
  await f.db.insert(
    "delegated_admin_keys",
    Array.from({ length: 101 }, (_, index) => ({
      id: `key-${index}`,
      label: "a tool",
      host_id: "pds-a",
      capabilities: "[]",
      secret_hash: "digest",
      created_at: now,
      expires_at: now + DAY,
      // Neither of these two counts.
      ...(index === 0 ? { revoked_at: now } : {}),
      ...(index === 1 ? { expires_at: now - 1 } : {}),
    })),
  );
  const refused = { message: "AdminKeyLimitReached" };
  // Of two at once, one gets the last place.
  const raced = await Promise.allSettled([f.create(ADMIN), f.create(ALICE)]);
  assert.deepEqual(raced.map(({ status }) => status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(
    raced.find(({ status }) => status === "rejected").reason.message,
    refused.message,
  );
  await assert.rejects(f.create(null), refused);
  assert.ok(await f.create(ADMIN, "pds-b"));
  // Who may not create one is not told how many there are.
  await assert.rejects(f.create("did:plc:nobodynobodynobodynobody"), {
    message: "PdsNotAdministered",
  });

  await f.store.revoke("key-2", actorOf(ADMIN));
  await f.create(ADMIN);
  await assert.rejects(f.create(ADMIN), refused);
  await f.rewrite("key-3", { expires_at: now - 1 });
  await f.create(ADMIN);
  await assert.rejects(f.create(ADMIN), refused);
});

test("a key is revoked once, by who may, and the others learn nothing", async (t) => {
  const f = await openFixture(t);
  const [first, second] = [
    await f.create(ALICE, "pds-b"),
    await f.create(ADMIN, "pds-b"),
  ];
  const revoked = await f.store.revoke(first.id, actorOf(BOB));
  assert.equal(revoked.revokedByDid, BOB);
  assert.deepEqual(await f.store.revoke(first.id, actorOf(ADMIN)), revoked);

  await f.groups.revokeHost(f.shared, "pds-b", ADMIN);
  const unknown = newAdminKey().id;
  for (const id of [second.id, unknown])
    await assert.rejects(f.store.revoke(id, actorOf(BOB)), {
      message: "PdsNotAdministered",
    });
  await assert.rejects(f.store.revoke(unknown, actorOf(ADMIN)), {
    message: "AdminKeyNotFound",
  });
  assert.equal(await f.works(second), true);
  assert.equal(
    (await f.store.revoke(second.id, actorOf(null))).revokedByDid,
    null,
  );

  assert.deepEqual(
    (await f.store.listForHost("pds-b")).map(({ id }) => id).sort(),
    [first.id, second.id].sort(),
  );
  assert.deepEqual(await f.store.listForHost("pds-a"), []);
});

test("an operator who was made a fleet administrator since the sign-in makes and ends no key", async (t) => {
  const f = await openFixture(t);
  const [here, elsewhere] = [
    await f.create(BOB),
    await f.create(ADMIN, "pds-b"),
  ];
  await f.groups.revokeHost(f.shared, "pds-b", ADMIN);
  const promoted = operator(ALICE);
  const signed = [];
  const attempts = [
    () => f.create(ALICE, "pds-a", {}, promoted),
    () => f.create(ALICE, "pds-b", {}, promoted),
    () =>
      f.store.createGrant(
        {
          label: "a signer",
          hostId: "pds-a",
          audienceDid: "did:key:zDelegate",
          expiresAt: Date.now() + DAY,
        },
        async (groupId) => {
          signed.push(groupId);
          return [{ cid: "cid-one", command: "/atproto/admin/read" }];
        },
        promoted,
      ),
    () => f.store.revoke(here.id, promoted),
    () => f.store.revoke(elsewhere.id, promoted),
    () => f.store.revoke(newAdminKey().id, promoted),
  ];
  await f.admins.addAdmin(ALICE, ADMIN);
  const before = await f.db.read("delegated_admin_keys");
  for (const attempt of attempts)
    await assert.rejects(attempt(), { message: "PdsNotAdministered" });
  assert.deepEqual(signed, []);
  assert.deepEqual(await f.db.read("delegated_admin_keys"), before);

  // Signed in again, the same person can.
  const again = fleetAdmin(ALICE);
  const made = await f.create(ALICE, "pds-b", {}, again);
  assert.equal(made.stored.groupId, null);
  assert.equal((await f.store.revoke(elsewhere.id, again)).revokedByDid, ALICE);
});

test("the use of a key is written once per window, and never after its end", async (t) => {
  const f = await openFixture(t);
  const credential = await f.create(ADMIN);
  const { transact } = f.db;
  let writes = 0;
  f.db.transact = (operation) => {
    writes += 1;
    return transact.call(f.db, operation);
  };
  t.after(() => {
    f.db.transact = transact;
  });
  const usedAt = async () => (await f.stored(credential.id)).last_used_at;
  for (let attempt = 0; attempt < 3; attempt += 1)
    assert.ok(await f.works(credential));
  assert.equal(writes, 1);
  const first = await usedAt();
  assert.ok(Math.abs(first - (await f.db.databaseTime())) < 60_000);

  const earlier = first - 5 * 60_000;
  await f.rewrite(credential.id, { last_used_at: earlier + 30_000 });
  assert.ok(await f.works(credential));
  assert.equal(writes, 1);
  await f.rewrite(credential.id, { last_used_at: earlier });
  // Two requests at once write it once.
  assert.deepEqual(
    await Promise.all([f.works(credential), f.works(credential)]),
    [true, true],
  );
  assert.ok((await usedAt()) >= first);

  await f.rewrite(credential.id, { last_used_at: earlier });
  await f.store.revoke(credential.id, actorOf(ADMIN));
  assert.equal(await f.works(credential), false);
  assert.equal(await usedAt(), earlier);
});

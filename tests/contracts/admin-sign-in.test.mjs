import assert from "node:assert/strict";
import test from "node:test";
import { createAdminStore } from "../../dist/src/database/drizzle/admin-store.js";
import { createOperatorGroupStore } from "../../dist/src/database/drizzle/operator-groups.js";
import { ADMIN_SESSION_COOKIE } from "../../dist/src/features/admin/auth.js";
import {
  ROGUE,
  createSignInNetwork,
  signInToConsole,
} from "../support/console-sign-in.mjs";
import { openTestDatabase } from "../support/database-fixture.mjs";

// Who can sign in to the console, with the console's real OAuth client. The
// pages around it are in `admin-interface.test.mjs`.

const ENTRYWAY = "https://entryway.example.org";
const FLEET_PDS = "https://pds-a.example.org";
const OUTSIDE_PDS = "https://pds.example.net";
const config = {
  issuer: ENTRYWAY,
  plcUrl: "https://plc.example.org",
  adminPassword: "unused",
};
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_DID = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const HANDLE = "admin.example.org";
const REFUSED = {
  status: 403,
  error: "AdminSignInElsewhere",
  message:
    "This account belongs to a PDS of this Entryway, so only Entryway can sign it in here. Another sign-in server was named for it, so you were not signed in.",
};

/** An Entryway with one PDS, `pds-a`, and an administrator who is `DID`.
 * `urls` are the public URLs of the revisions of the PDS, the active one last. */
async function fixture(t, { host = {}, urls = [FLEET_PDS] } = {}) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  await db.insert("pds_hosts", {
    id: "pds-a",
    revision: 1,
    configured_order: 0,
    association: "associated",
    lifecycle: "enabled",
    lifecycle_version: 1,
    active_revision: urls.length,
    staged_revision: urls.length,
    ...host,
  });
  await db.insert(
    "pds_host_revisions",
    urls.map((url, index) => ({
      host_id: "pds-a",
      revision: index + 1,
      service_did: "did:web:pds-a.example.org",
      public_url: `${url}/`,
      internal_url: "https://pds-a.internal.example.org/",
      configured_order: 0,
    })),
  );
  const adminStore = createAdminStore(db);
  await adminStore.addAdmin(DID, null);
  const network = createSignInNetwork(config);
  const { accounts } = db.tables;
  const f = {
    db,
    adminStore,
    network,
    /** Stores the account of the DID with this status, or changes it. */
    async hold(status, did = DID) {
      const [row] = await db.read("accounts");
      if (row) return db.update("accounts", { status });
      return db.insert("accounts", {
        did,
        email: "admin@example.org",
        handle: HANDLE,
        pds_id: "pds-a",
        status,
        data: "{}",
        sequence: 1,
      });
    },
    takeDown: () =>
      db.update("accounts", { [accounts.takedown_ref.name]: "case-1" }),
    /** The DID document names the PDS, which names the server. */
    publish(pds, server) {
      network.documents.set(DID, pds);
      network.namedBy.set(pds, server);
    },
    signIn: (store = adminStore, handle) =>
      signInToConsole({ network, config, adminStore: store, did: DID, handle }),
    sessions: () => db.read("admin_sessions"),
    async assertRefused(signIn = f.signIn()) {
      await assert.rejects(signIn, REFUSED);
      assert.deepEqual(await f.sessions(), []);
      assert.deepEqual(
        (await db.read("admin_oauth_store")).filter(
          ({ kind }) => kind === "session",
        ),
        [],
      );
    },
    async assertSignedIn(signIn = f.signIn()) {
      const { authorized, session, cookies } = await signIn;
      assert.equal(authorized, true);
      assert.equal(session.did, DID);
      assert.equal(cookies.get(ADMIN_SESSION_COOKIE), session.id);
      assert.equal((await f.sessions()).length, 1);
      await adminStore.deleteSession(session.id);
    },
  };
  // The page of the rogue server looks like one of Entryway to the check at the
  // start of a sign-in, which only spares the person that page.
  network.pages.set(ROGUE, ENTRYWAY);
  return f;
}

test("a server that the PDS of an account names cannot sign it in, and Entryway can", async (t) => {
  for (const status of ["active", "deactivated", "taken down", "deleted"])
    await t.test(status, async (sub) => {
      const f = await fixture(sub);
      await f.hold(status === "taken down" ? "active" : status);
      if (status === "taken down") await f.takeDown();
      f.publish(FLEET_PDS, ROGUE);
      await f.assertRefused();
      assert.deepEqual(f.network.revoked, []);

      // Also when the document names a PDS outside: the account decides first.
      f.publish(OUTSIDE_PDS, ROGUE);
      await f.assertRefused();

      f.publish(FLEET_PDS, ENTRYWAY);
      await f.assertSignedIn();
    });
});

test("the rule holds for an operator as for a fleet administrator", async (t) => {
  const f = await fixture(t);
  await f.adminStore.addAdmin(OTHER_DID, null);
  await f.adminStore.removeAdmin(DID, null);
  const groups = createOperatorGroupStore(f.db);
  const { id } = await groups.create({ name: "ops", description: null }, null);
  await groups.addMember(id, DID, null);
  await groups.grantHost(id, "pds-a", null);
  await f.hold("active");
  f.publish(FLEET_PDS, ROGUE);
  await f.assertRefused();
  f.publish(FLEET_PDS, ENTRYWAY);
  await f.assertSignedIn();
});

test("a person is not sent to the page of another server for an account of Entryway", async (t) => {
  const f = await fixture(t);
  f.network.pages.clear();
  await f.hold("active");
  f.publish(FLEET_PDS, ROGUE);
  let tokens = 0;
  f.network.beforeToken = () => (tokens += 1);
  await f.assertRefused();
  await f.assertRefused(f.signIn(f.adminStore, HANDLE));
  assert.equal(tokens, 0);
});

test("a handle that a deleted account had does not stop the DID that has it now", async (t) => {
  const f = await fixture(t);
  f.network.pages.clear();
  await f.hold("deleted", OTHER_DID);
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  await f.assertSignedIn(f.signIn(f.adminStore, HANDLE));
});

test("an administrator with an account elsewhere signs in there", async (t) => {
  const f = await fixture(t);
  f.network.pages.clear();
  // The PDS is its own server, or names one.
  for (const server of [OUTSIDE_PDS, "https://sign-in.example.net"]) {
    f.publish(OUTSIDE_PDS, server);
    await f.assertSignedIn();
  }
});

test("a DID without a role is signed out of any server and gets no session", async (t) => {
  const f = await fixture(t);
  await f.adminStore.addAdmin(OTHER_DID, null);
  await f.adminStore.removeAdmin(DID, null);
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  const { authorized, did } = await f.signIn();
  assert.deepEqual([authorized, did], [false, DID]);
  assert.deepEqual(await f.sessions(), []);
  assert.deepEqual(f.network.revoked, [`${OUTSIDE_PDS} for ${DID}`]);
});

test("the DID document decides for an arrival, for an account that left and for a DID that Entryway does not know", async (t) => {
  for (const status of ["provisioning", "departed", null])
    await t.test(String(status), async (sub) => {
      const f = await fixture(sub);
      if (status) await f.hold(status);
      f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
      await f.assertSignedIn();
      // The document names the PDS here before an arrival is finished.
      f.publish(FLEET_PDS, ROGUE);
      await f.assertRefused();
    });
});

test("a PDS signs its accounts in itself before its association and after its retirement", async (t) => {
  for (const host of [
    { association: "unassociated", active_revision: null },
    { lifecycle: "retired" },
  ])
    await t.test(JSON.stringify(host), async (sub) => {
      const f = await fixture(sub, { host });
      f.publish(FLEET_PDS, FLEET_PDS);
      await f.assertSignedIn();
    });
});

test("a PDS that was staged by mistake and corrected is not one of this Entryway", async (t) => {
  const f = await fixture(t, { urls: [OUTSIDE_PDS, FLEET_PDS] });
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  await f.assertSignedIn();
  f.publish(FLEET_PDS, ROGUE);
  await f.assertRefused();
});

test("an account that arrives or leaves during the sign-in is judged when the session is stored", async (t) => {
  // Right before the transaction that stores the session.
  const meanwhile = (f, status) => ({
    ...f.adminStore,
    createSession: async (input) => {
      await f.hold(status);
      return f.adminStore.createSession(input);
    },
  });
  await t.test("arrives", async (sub) => {
    const f = await fixture(sub);
    await f.hold("provisioning");
    f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
    await f.assertRefused(f.signIn(meanwhile(f, "active")));
  });
  await t.test("leaves", async (sub) => {
    const f = await fixture(sub);
    await f.hold("active");
    // As for the rogue server, so that the sign-in gets to its end.
    f.network.pages.set(OUTSIDE_PDS, ENTRYWAY);
    f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
    await f.assertSignedIn(f.signIn(meanwhile(f, "departed")));
  });
});

test("a server that is refused gets no request after the refusal", async (t) => {
  const f = await fixture(t);
  await f.hold("active");
  f.publish(FLEET_PDS, ROGUE);
  await f.assertRefused(
    f.signIn({
      ...f.adminStore,
      async createSession(input) {
        assert.ok(f.network.requested.includes(ROGUE));
        f.network.requested.length = 0;
        return f.adminStore.createSession(input);
      },
    }),
  );
  assert.deepEqual(f.network.requested, []);
  // Nor when the DID signs in again: that revokes the tokens that are stored.
  f.publish(FLEET_PDS, ENTRYWAY);
  await f.assertSignedIn();
  assert.ok(!f.network.requested.includes(ROGUE));
});

test("a callback from another browser leaves no tokens, so its server gets no request when the DID signs in", async (t) => {
  const f = await fixture(t);
  await f.hold("active");
  f.publish(FLEET_PDS, ROGUE);
  await assert.rejects(
    signInToConsole({
      network: f.network,
      config,
      adminStore: f.adminStore,
      did: DID,
      sameBrowser: false,
    }),
    { status: 400, error: "InvalidOAuthState" },
  );
  assert.ok(f.network.requested.includes(ROGUE));
  f.network.requested.length = 0;
  f.publish(FLEET_PDS, ENTRYWAY);
  await f.assertSignedIn();
  assert.ok(!f.network.requested.includes(ROGUE));
});

test("a sign-in keeps to its own tokens when another one as the DID replaces them", async (t) => {
  // The client stores one token set for each DID. The other sign-in stores its
  // own right after this one did.
  const others = "tokens of another sign-in";
  const replacedBy = (f, tokens) => ({
    ...f.adminStore,
    oauthSessionStore() {
      const store = f.adminStore.oauthSessionStore();
      return {
        ...store,
        set: (key, value) =>
          store.set(key, {
            ...value,
            tokenSet: { ...value.tokenSet, access_token: others, ...tokens },
          }),
      };
    },
  });
  const assertOthersKept = async (f) => {
    const { tokenSet } = await f.adminStore.oauthSessionStore().get(DID);
    assert.equal(tokenSet.access_token, others);
  };
  for (const [name, status, tokens] of [
    ["of Entryway", "active", { iss: ENTRYWAY }],
    ["of another PDS", "provisioning", { iss: OUTSIDE_PDS, aud: OUTSIDE_PDS }],
    ["of another PDS with the same server", null, { aud: OUTSIDE_PDS }],
  ])
    await t.test(`${name}, and is refused`, async (sub) => {
      const f = await fixture(sub);
      if (status) await f.hold(status);
      f.publish(FLEET_PDS, ROGUE);
      await assert.rejects(f.signIn(replacedBy(f, tokens)), REFUSED);
      assert.deepEqual(await f.sessions(), []);
      assert.deepEqual(f.network.revoked, []);
      await assertOthersKept(f);
    });
  await t.test("and has no role", async (sub) => {
    const f = await fixture(sub);
    await f.adminStore.addAdmin(OTHER_DID, null);
    await f.adminStore.removeAdmin(DID);
    f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
    const { authorized } = await f.signIn(replacedBy(f, { iss: ENTRYWAY }));
    assert.equal(authorized, false);
    assert.deepEqual(f.network.revoked, [`${OUTSIDE_PDS} for ${DID}`]);
    await assertOthersKept(f);
  });
});

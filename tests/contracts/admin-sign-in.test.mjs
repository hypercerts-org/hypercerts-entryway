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
  // However a sign-in ends, its tokens are not stored, not even for a moment.
  const inserts = t.mock.method(db, "insert").mock;
  t.after(() =>
    assert.deepEqual(
      inserts.calls
        .filter(({ arguments: [table] }) => table === "admin_oauth_store")
        .map(({ arguments: [, row] }) => row.kind)
        .filter((kind) => kind !== "state"),
      [],
    ),
  );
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
    signIn: (store = adminStore, options) =>
      signInToConsole({
        network,
        config,
        adminStore: store,
        did: DID,
        ...options,
      }),
    /** Takes the role of the DID away. */
    async dropRole() {
      await adminStore.addAdmin(OTHER_DID, null);
      await adminStore.removeAdmin(DID, null);
    },
    /** A store that runs `before` right before the transaction that stores the
     * session. */
    storeAfter: (before) => ({
      ...adminStore,
      async createSession(input) {
        await before();
        return adminStore.createSession(input);
      },
    }),
    sessions: () => db.read("admin_sessions"),
    async assertRefused(signIn = f.signIn()) {
      await assert.rejects(signIn, REFUSED);
      assert.deepEqual(await f.sessions(), []);
    },
    /** Waits for the revocation that follows a sign-in, and checks that it is
     * the only one since the last check. */
    async assertRevoked(server) {
      await t.waitFor(
        () => assert.deepEqual(network.revoked, [`${server} for ${DID}`]),
        { interval: 5, timeout: 5_000 },
      );
      network.revoked.length = 0;
    },
    /** Also checks that only the tokens of this sign-in are revoked, and at the
     * server that signed the DID in. */
    async assertSignedIn(
      signIn = f.signIn(),
      server = network.namedBy.get(network.documents.get(DID)),
    ) {
      const { authorized, session, cookies } = await signIn;
      assert.equal(authorized, true);
      assert.equal(session.did, DID);
      assert.equal(cookies.get(ADMIN_SESSION_COOKIE), session.id);
      assert.equal((await f.sessions()).length, 1);
      await adminStore.deleteSession(session.id);
      await f.assertRevoked(server);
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

      // Also when the document names a PDS outside: the account decides first.
      f.publish(OUTSIDE_PDS, ROGUE);
      await f.assertRefused();

      f.publish(FLEET_PDS, ENTRYWAY);
      await f.assertSignedIn();
    });
});

test("the rule holds for an operator as for a fleet administrator", async (t) => {
  const f = await fixture(t);
  await f.dropRole();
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
  await f.assertRefused(f.signIn(f.adminStore, { handle: HANDLE }));
  assert.equal(tokens, 0);
});

test("a handle that a deleted account had does not stop the DID that has it now", async (t) => {
  const f = await fixture(t);
  f.network.pages.clear();
  await f.hold("deleted", OTHER_DID);
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  await f.assertSignedIn(f.signIn(f.adminStore, { handle: HANDLE }));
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
  await f.dropRole();
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  const { authorized, did } = await f.signIn();
  assert.deepEqual([authorized, did], [false, DID]);
  assert.deepEqual(await f.sessions(), []);
  await f.assertRevoked(OUTSIDE_PDS);
});

test("a server that is refused does not learn whether the DID has a role", async (t) => {
  for (const status of ["active", null])
    await t.test(String(status), async (sub) => {
      const f = await fixture(sub);
      await f.dropRole();
      if (status) await f.hold(status);
      f.publish(FLEET_PDS, ROGUE);
      await f.assertRefused(
        f.signIn(f.storeAfter(() => (f.network.requested.length = 0))),
      );
      assert.deepEqual(f.network.requested, []);
      // A request that came late would show up here.
      f.publish(FLEET_PDS, ENTRYWAY);
      assert.equal((await f.signIn()).authorized, false);
      await f.assertRevoked(ENTRYWAY);
      assert.ok(!f.network.requested.includes(ROGUE));
    });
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
  const meanwhile = (f, status) => f.storeAfter(() => f.hold(status));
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

test("a sign-in that does not succeed sends nothing more to any server, also while the DID signs in", async (t) => {
  // `isLast` when nothing is left to ask after the other sign-in.
  const cases = {
    "is refused": {
      isLast: true,
      signIn: (f, another) => f.signIn(f.storeAfter(another)),
      error: REFUSED,
    },
    "ends in a database error": {
      isLast: true,
      signIn: (f, another) =>
        f.signIn(
          f.storeAfter(async () => {
            await another();
            throw new Error("AuthorityBusy");
          }),
        ),
      error: { message: "AuthorityBusy" },
    },
    "comes back in another browser": {
      signIn(f, another) {
        f.network.beforeToken = async () => {
          await another();
          f.publish(FLEET_PDS, ROGUE);
        };
        return f.signIn(f.adminStore, { sameBrowser: false });
      },
      error: { status: 400, error: "InvalidOAuthState" },
    },
    // The other sign-in leaves the PDS with Entryway as its server.
    "is rejected by the OAuth client": {
      signIn(f, another) {
        f.network.beforeToken = another;
        return f.signIn();
      },
      error: { status: 400, error: "OAuthCallbackFailed" },
    },
  };
  for (const [name, { isLast, signIn, error }] of Object.entries(cases))
    await t.test(name, async (sub) => {
      const f = await fixture(sub);
      await f.hold("active");
      f.publish(FLEET_PDS, ROGUE);
      const another = async () => {
        f.network.beforeToken = null;
        f.publish(FLEET_PDS, ENTRYWAY);
        await f.assertSignedIn();
        f.network.requested.length = 0;
      };
      await assert.rejects(signIn(f, another), error);
      assert.deepEqual(f.network.revoked, []);
      if (isLast) assert.deepEqual(f.network.requested, []);
      assert.deepEqual(await f.sessions(), []);
      // Nor when the DID signs in again, which also shows a request that is late.
      f.publish(FLEET_PDS, ENTRYWAY);
      f.network.requested.length = 0;
      await f.assertSignedIn();
      assert.ok(!f.network.requested.includes(ROGUE));
    });
});

test("two sign-ins as the DID each revoke their own tokens", async (t) => {
  const f = await fixture(t);
  f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
  await f.assertSignedIn(
    f.signIn(
      f.storeAfter(async () => {
        f.publish(FLEET_PDS, ENTRYWAY);
        await f.assertSignedIn();
      }),
    ),
    OUTSIDE_PDS,
  );
});

test("a server that does not revoke the tokens neither delays nor fails the sign-in", async (t) => {
  for (const [name, beforeRevoked] of [
    ["never answers", () => new Promise(() => {})],
    ["fails", () => Promise.reject(new Error("ConnectionReset"))],
  ])
    await t.test(name, { timeout: 10_000 }, async (sub) => {
      const f = await fixture(sub);
      f.network.beforeRevoked = beforeRevoked;
      f.publish(OUTSIDE_PDS, OUTSIDE_PDS);
      await f.assertSignedIn();
      await f.dropRole();
      assert.equal((await f.signIn()).authorized, false);
      await f.assertRevoked(OUTSIDE_PDS);
    });
});

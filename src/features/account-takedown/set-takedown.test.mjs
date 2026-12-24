import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import express from "express";
import { query } from "../../../tests/support/database-fixture.mjs";
import { fixture, alice } from "../../../tests/support/account-fixture.mjs";
import { createAccountTakedown } from "../../../dist/src/features/account-takedown/set-takedown.js";
import { mountAccountTakedownXrpc } from "../../../dist/src/features/account-takedown/xrpc-routes.mjs";
import { createTakedownClient } from "../../../dist/src/pds/account-takedown.js";
import { assertNoPdsHostReferences } from "../../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import {
  SHARED_PASSWORD_ACTOR,
  fleetAdmin,
} from "../../../dist/src/accounts/admin-audit.js";
import { DomainError } from "../../../dist/src/accounts/errors.js";
import { HttpError } from "../../../dist/src/http/http-error.mjs";
import { installProtocolConformance } from "../../../tests/support/protocol-differences.mjs";

// The two administrator methods are answered by the real route handlers here,
// so every answer must conform to the reference lexicons.
const conformance = await installProtocolConformance(express, [
  "com.atproto.admin.updateSubjectStatus",
  "com.atproto.admin.getSubjectStatus",
]);
after(() => {
  conformance.restore();
  assert.deepEqual(conformance.unexplained(), []);
});

// The fixture replaces fetch for the PDS; the routes are called with the real one.
const realFetch = globalThis.fetch;
const writes = (method) => method === "com.atproto.admin.updateSubjectStatus";
const actor = fleetAdmin("did:plc:administratoraaaaaaaaaaa");

/** The stored audit records, ordered by type, without their time. */
const auditOf = async (f) =>
  (await f.db.list("security:events"))
    .map(({ value }) => value)
    .sort((left, right) => left.type.localeCompare(right.type))
    .map(({ at, ...event }) => {
      assert.ok(at instanceof Date);
      return event;
    });

// The takedown operation over the fixture's controlled PDS transport.
function operation(f, overrides = {}) {
  const { accounts } = f;
  const revoked = [];
  const takedown = createAccountTakedown({
    db: f.db,
    storage: accounts.storage,
    get: (id) => accounts.get(id),
    pdsFor: (row) => accounts.pdsFor(row),
    pds: createTakedownClient({
      placement: accounts.placement,
      registryVerifier: accounts.registryVerifier,
      registryTransport: (url, options) => fetch(url, options),
    }),
    serialized: (did, perform, intent) =>
      accounts.serialized(did, perform, intent),
    assertNoMigration: (did) => accounts.assertNoMigration(did),
    revokeAccount: async (did) => {
      revoked.push(did);
    },
    recordEvent: (event) => f.db.set("security:events", randomUUID(), event),
    ...overrides,
  });
  return { takedown, revoked };
}

test("a takedown applies at Entryway, ends the sessions and reaches the PDS; reversing undoes it", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown, revoked } = operation(f);

  const applied = await takedown.set(account.did, {
    actor,
    applied: true,
    ref: "case-1",
  });
  assert.deepEqual(applied, {
    did: account.did,
    applied: true,
    ref: "case-1",
    confirmed: true,
  });
  assert.deepEqual(revoked, [account.did]);
  assert.equal(f.remote.get(account.did).takedown, true);
  assert.equal(f.remote.get(account.did).takedownRef, "case-1");
  const row = await f.accounts.get(account.did);
  assert.equal(row.takedownRef, "case-1");
  assert.equal(row.takedownSyncPending, undefined);

  // Repeating keeps the first reference and ends no session twice.
  const again = await takedown.set(account.did, {
    actor,
    applied: true,
    ref: "other",
  });
  assert.equal(again.ref, "case-1");
  assert.deepEqual(revoked, [account.did]);

  const reversed = await takedown.set(account.did, { actor, applied: false });
  assert.deepEqual(reversed, {
    did: account.did,
    applied: false,
    ref: null,
    confirmed: true,
  });
  assert.equal(f.remote.get(account.did).takedown, false);
  assert.equal((await f.accounts.get(account.did)).takedownRef, undefined);
});

test("a takedown and its reversal each leave one record that names the administrator", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  const record = {
    did: account.did,
    actorDid: actor.did,
    actorRole: "fleet-admin",
  };

  await takedown.set(account.did, { actor, applied: true, ref: "case-1" });
  const applied = { ...record, type: "admin-takedown", ref: "case-1" };
  assert.deepEqual(await auditOf(f), [applied]);
  // The state is already in force: nothing changed, so nothing is recorded.
  await takedown.set(account.did, { actor, applied: true, ref: "other" });
  assert.deepEqual(await auditOf(f), [applied]);

  await takedown.set(account.did, { actor, applied: false });
  const both = [
    applied,
    { ...record, type: "admin-takedown-reversed", ref: null },
  ];
  assert.deepEqual(await auditOf(f), both);
  await takedown.set(account.did, { actor, applied: false });
  assert.deepEqual(await auditOf(f), both);
});

test("a takedown that cannot end the sessions changes nothing and leaves no record", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const recorded = [];
  const { takedown } = operation(f, {
    recordEvent: async (event) => {
      recorded.push(event.type);
      await f.db.set("security:events", randomUUID(), event);
    },
    revokeAccount: async () => {
      throw new Error("sessions could not be ended");
    },
  });
  await assert.rejects(
    takedown.set(account.did, { actor, applied: true, ref: "case-1" }),
    { message: "sessions could not be ended" },
  );
  // The record was written, and rolled back with the takedown.
  assert.deepEqual(recorded, ["admin-takedown"]);
  const row = await f.accounts.get(account.did);
  assert.equal(row.takedownRef, undefined);
  assert.equal(row.takedownSyncPending, undefined);
  assert.deepEqual(await auditOf(f), []);
});

test("a host-scoped caller without its check changes nothing", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  for (const caller of [
    { actor, hostScoped: true },
    { actor: { ...actor, role: "pds-operator" } },
    { actor, authorizeHosts: async () => {} },
    { actor, currentHostIds: async () => [alice.pdsId] },
    // Without the check for the destination of a move.
    { actor, hostScoped: true, authorizeChange: async () => {} },
  ])
    for (const applied of [true, false])
      await assert.rejects(takedown.set(account.did, { ...caller, applied }), {
        status: 403,
        error: "Forbidden",
      });
  assert.equal((await f.accounts.get(account.did)).takedownRef, undefined);
  assert.deepEqual(await auditOf(f), []);
});

test("a caller who may not act on the account's PDS changes nothing and reaches no PDS", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown, revoked } = operation(f);
  const asked = [];
  const refusal = new Error("not this PDS");
  const authority = {
    actor,
    hostScoped: true,
    authorizeChange: async (...args) => {
      asked.push(args);
      await f.db.set("test:authorize", "written", true);
      throw refusal;
    },
    currentHostIds: async () => [],
  };
  const unknown = "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz";
  for (const [did, applied] of [
    [account.did, true],
    [account.did, false],
    [unknown, true],
  ])
    await assert.rejects(
      takedown.set(did, { ...authority, applied }),
      (error) => error === refusal,
    );
  assert.deepEqual(asked, [
    ["admin-takedown", account.did, alice.pdsId],
    ["admin-takedown-reversed", account.did, alice.pdsId],
    ["admin-takedown", unknown, undefined],
  ]);
  // It was asked inside the transaction of the change.
  assert.deepEqual(await f.db.list("test:authorize"), []);
  const row = await f.accounts.get(account.did);
  assert.equal(row.takedownRef, undefined);
  assert.equal(row.takedownSyncPending, undefined);
  assert.equal(f.remote.get(account.did).takedown, undefined);
  assert.deepEqual(revoked, []);
  assert.deepEqual(await auditOf(f), []);
  assert.deepEqual(await takedown.reconcile(), []);
});

test("a takedown and its finished operation leave the host's reference proof decoding every record", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  // The account lives on pds1, so the proof refuses it as referenced. Anything
  // it cannot decode would instead be PdsEnrollmentReferencesUnmapped.
  const referenced = () =>
    assert.rejects(
      f.db.transact(() => assertNoPdsHostReferences(f.db, alice.pdsId)),
      { message: "PdsEnrollmentReferencesExist" },
    );
  await referenced();
  await takedown.set(account.did, { actor, applied: true, ref: "case-1" });
  await referenced();
  await takedown.set(account.did, { actor, applied: false });
  await referenced();
});

test("a status answer for any subject other than the account's repoRef is refused", async (t) => {
  let subject;
  const f = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.getSubjectStatus")
      return {
        status: 200,
        body: { subject, takedown: { applied: true } },
      };
  });
  const account = await f.accounts.create(alice);
  const client = createTakedownClient({
    placement: f.accounts.placement,
    registryVerifier: f.accounts.registryVerifier,
    registryTransport: (url, options) => fetch(url, options),
  });
  const pds = await f.accounts.pdsFor(account);
  for (const wrong of [
    { $type: "com.atproto.admin.defs#repoBlobRef", did: account.did },
    { did: account.did },
  ]) {
    subject = wrong;
    await assert.rejects(client.read(pds, account.did), {
      status: 502,
    });
  }
  subject = { $type: "com.atproto.admin.defs#repoRef", did: account.did };
  assert.equal(await client.read(pds, account.did), true);
});

test("an unknown account is not found and the status reads Entryway's own row", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await assert.rejects(
    takedown.set("did:plc:zzzzzzzzzzzzzzzzzzzzzzzz", { actor, applied: true }),
    { status: 404, error: "AccountNotFound" },
  );
  await takedown.set(account.did, { actor, applied: true });
  const byHandle = await takedown.status(alice.handle);
  assert.equal(byHandle.did, account.did);
  assert.equal(byHandle.applied, true);
  assert.equal(byHandle.hostId, alice.pdsId);
  assert.equal(byHandle.accountStatus, "active");
  assert.match(byHandle.ref, /^\d{4}-\d\d-\d\dT/);
});

test("with the PDS down the takedown is in force, and the repair pass confirms it later", async (t) => {
  let down = true;
  const f = await fixture(t, ({ method }) => {
    if (down && writes(method))
      return { status: 503, body: { error: "Unavailable" } };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);

  const result = await takedown.set(account.did, {
    actor,
    applied: true,
    ref: "r",
  });
  assert.equal(result.applied, true);
  assert.equal(result.confirmed, false);
  assert.equal(result.error, "UpstreamUnavailable");
  assert.equal(f.remote.get(account.did).takedown, undefined);
  assert.equal((await f.accounts.get(account.did)).takedownSyncPending, true);

  down = false;
  assert.deepEqual(await takedown.reconcile(), [
    { id: `takedown:${account.did}`, status: "complete" },
  ]);
  assert.equal(f.remote.get(account.did).takedown, true);
  assert.equal(
    (await f.accounts.get(account.did)).takedownSyncPending,
    undefined,
  );
  assert.deepEqual(await takedown.reconcile(), []);
});

test("a bare 404 from in front of the PDS is not an absent account and keeps the change pending", async (t) => {
  // A proxy answers 404 without an XRPC error code while the PDS restarts.
  let proxy = true;
  const f = await fixture(t, ({ method }) => {
    if (
      proxy &&
      (writes(method) || method === "com.atproto.admin.getSubjectStatus")
    )
      return { status: 404, body: {} };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);

  const applied = await takedown.set(account.did, {
    actor,
    applied: true,
    ref: "r",
  });
  assert.equal(applied.confirmed, false);
  assert.equal((await f.accounts.get(account.did)).takedownSyncPending, true);
  assert.equal(f.remote.get(account.did).takedown, undefined);

  proxy = false;
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);

  // A reversal behind the same proxy stays pending and reaches the PDS later.
  proxy = true;
  const reversed = await takedown.set(account.did, { actor, applied: false });
  assert.equal(reversed.confirmed, false);
  assert.equal(f.remote.get(account.did).takedown, true);
  proxy = false;
  await takedown.reconcile();
  assert.equal(f.remote.get(account.did).takedown, false);
  assert.equal(
    (await f.accounts.get(account.did)).takedownSyncPending,
    undefined,
  );
});

test("a failing repair is left alone for a while instead of adding an operation per pass", async (t) => {
  let writeCalls = 0;
  const f = await fixture(t, ({ method }) => {
    if (writes(method)) {
      writeCalls += 1;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await takedown.set(account.did, { actor, applied: true });
  const before = writeCalls;
  const [item] = await takedown.reconcile();
  assert.deepEqual(item, {
    id: `takedown:${account.did}`,
    status: "pending",
    error: "UpstreamUnavailable",
  });
  assert.equal(writeCalls, before + 1);
  assert.deepEqual(await takedown.reconcile(), []);
  assert.equal(writeCalls, before + 1);
});

test("a takedown set during a move reaches the PDS on the first pass after it ends, without a row per pass", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  const key = `migrate:${account.did}`;
  await f.db.set("migration:operations", key, { phase: "running" });
  const rows = async () =>
    Number(
      (await query(f.db, "SELECT count(*) AS n FROM authority_operations"))[0]
        .n,
    );

  const result = await takedown.set(account.did, { actor, applied: true });
  assert.equal(result.confirmed, false);
  assert.equal(result.error, "MigrationPending");
  const before = await rows();
  for (let pass = 0; pass < 3; pass += 1)
    assert.equal((await takedown.reconcile())[0].error, "MigrationPending");
  assert.equal(await rows(), before);
  assert.equal(f.remote.get(account.did).takedown, undefined);

  await f.db.set("migration:operations", key, { phase: "complete" });
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);
});

test("a repair pass refused for another account operation adds no pause and confirms once it ends", async (t) => {
  let fail = true;
  const f = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.updateSubjectStatus" && fail) {
      fail = false;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await assert.rejects(f.accounts.setStatus(account.did, "deactivated"));
  await takedown.set(account.did, { actor, applied: true });
  for (let pass = 0; pass < 2; pass += 1)
    assert.equal((await takedown.reconcile())[0].error, "OperationPending");
  await f.recover(account.did);
  await f.accounts.reconcile();
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);
});

test("a takedown set after an earlier failure is not held back by its pause", async (t) => {
  let down = true;
  const f = await fixture(t, ({ method }) => {
    if (down && writes(method))
      return { status: 503, body: { error: "Unavailable" } };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await takedown.set(account.did, { actor, applied: true });
  assert.equal((await takedown.reconcile())[0].status, "pending");
  down = false;
  await takedown.set(account.did, { actor, applied: false });
  const key = `migrate:${account.did}`;
  await f.db.set("migration:operations", key, { phase: "running" });
  await takedown.set(account.did, { actor, applied: true });
  await f.db.set("migration:operations", key, { phase: "complete" });
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);
});

test("a reply lost after the PDS applied the change is confirmed by the next pass", async (t) => {
  let lose = true;
  let f;
  f = await fixture(t, ({ method, body }) => {
    if (lose && writes(method)) {
      lose = false;
      f.remote.get(body.subject.did).takedown = true;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  const result = await takedown.set(account.did, {
    actor,
    applied: true,
    ref: "r",
  });
  assert.equal(result.confirmed, false);
  assert.equal(f.remote.get(account.did).takedown, true);
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(
    (await f.accounts.get(account.did)).takedownSyncPending,
    undefined,
  );
});

test("applying then reversing while the PDS is down leaves the PDS not taken down", async (t) => {
  let down = true;
  const f = await fixture(t, ({ method }) => {
    if (down && writes(method))
      return { status: 503, body: { error: "Unavailable" } };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await takedown.set(account.did, { actor, applied: true });
  const reversed = await takedown.set(account.did, { actor, applied: false });
  assert.equal(reversed.applied, false);
  assert.equal(reversed.confirmed, false);
  down = false;
  await takedown.reconcile();
  assert.equal(f.remote.get(account.did).takedown, false);
  const row = await f.accounts.get(account.did);
  assert.equal(row.takedownRef, undefined);
  assert.equal(row.takedownSyncPending, undefined);
});

test("a takedown applies while another account operation waits, and syncs once it ends", async (t) => {
  let fail = true;
  const f = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.updateSubjectStatus" && fail) {
      fail = false;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  // A status change whose PDS call is uncertain keeps the account locked.
  await assert.rejects(f.accounts.setStatus(account.did, "deactivated"));
  const result = await takedown.set(account.did, { actor, applied: true });
  assert.equal(result.applied, true);
  assert.equal(result.confirmed, false);
  assert.equal(f.remote.get(account.did).takedown, undefined);

  await f.recover(account.did);
  assert.equal((await f.accounts.reconcile())[0].status, "complete");
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);
  assert.equal((await f.accounts.get(account.did)).status, "deactivated");
});

test("a deactivated account returns to deactivated when the takedown is reversed", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  await f.accounts.setStatus(account.did, "deactivated");
  const { takedown } = operation(f);
  await takedown.set(account.did, { actor, applied: true });
  assert.equal((await f.accounts.get(account.did)).status, "deactivated");
  await takedown.set(account.did, { actor, applied: false });
  const row = await f.accounts.get(account.did);
  assert.equal(row.status, "deactivated");
  assert.equal(row.takedownRef, undefined);
  assert.equal(f.remote.get(account.did).active, false);
  assert.equal(f.remote.get(account.did).takedown, false);
});

test("a crash between the transaction and the PDS call is repaired", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  await f.accounts.storage.setTakedown(account.did, "crash", true);
  assert.equal(f.remote.get(account.did).takedown, undefined);
  assert.equal((await takedown.reconcile())[0].status, "complete");
  assert.equal(f.remote.get(account.did).takedown, true);
  assert.equal(f.remote.get(account.did).takedownRef, "crash");
});

// The two stock methods, over a small stand-in for the protocol routing.
async function xrpc(t, takedown, security) {
  const app = express();
  app.use(express.json());
  const route = (verb, name, fn) =>
    app[verb](`/xrpc/com.atproto.${name}`, async (req, res, next) => {
      try {
        req.body ??= {};
        res.json((await fn(req)) ?? {});
      } catch (error) {
        next(error);
      }
    });
  const adminCaller = async (req) => {
    if (req.headers.authorization !== "Basic admin")
      throw new HttpError(
        401,
        "AuthRequired",
        "Administrator credentials required",
      );
    const actorFor = (did) => ({
      did,
      kind: "admin",
      admin: SHARED_PASSWORD_ACTOR,
    });
    return {
      input: req.method === "POST" ? req.body : req.query,
      actorFor,
      authority: { actor: SHARED_PASSWORD_ACTOR },
      whileCallingPds: (work) => work(),
    };
  };
  mountAccountTakedownXrpc({
    accountTakedown: takedown,
    security,
    route,
    adminCaller,
  });
  // eslint-disable-next-line no-unused-vars -- Express requires 4 args.
  app.use((error, _req, res, _next) =>
    res
      .status(error instanceof HttpError ? error.status : 500)
      .json({ error: error.error, message: error.message }),
  );
  const server = app.listen(0);
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/xrpc/`;
  return async (method, body, { auth = true } = {}) => {
    const response = await realFetch(
      base +
        method +
        (method.includes("get") ? `?${new URLSearchParams(body)}` : ""),
      {
        method: method.includes("get") ? "GET" : "POST",
        headers: {
          ...(auth ? { authorization: "Basic admin" } : {}),
          "content-type": "application/json",
        },
        ...(method.includes("get") ? {} : { body: JSON.stringify(body) }),
      },
    );
    return { status: response.status, body: await response.json() };
  };
}

test("updateSubjectStatus and getSubjectStatus follow the stock contract for an account", async (t) => {
  let down = true;
  const f = await fixture(t, ({ method }) => {
    if (down && writes(method))
      return { status: 503, body: { error: "Unavailable" } };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  const call = await xrpc(t, takedown);
  const subject = { $type: "com.atproto.admin.defs#repoRef", did: account.did };
  const update = "com.atproto.admin.updateSubjectStatus";
  const get = "com.atproto.admin.getSubjectStatus";

  assert.equal(
    (
      await call(
        update,
        { subject, takedown: { applied: true } },
        { auth: false },
      )
    ).status,
    401,
  );
  assert.equal(
    (await call(get, { did: account.did }, { auth: false })).status,
    401,
  );

  for (const body of [
    {
      subject: { $type: "com.atproto.repo.strongRef", uri: "at://x", cid: "y" },
      takedown: { applied: true },
    },
    { subject: { ...subject, did: "not-a-did" }, takedown: { applied: true } },
    { subject, takedown: { applied: "yes" } },
    { subject, takedown: { applied: true, ref: "" } },
    { subject, takedown: { applied: true, ref: "x".repeat(257) } },
    { subject },
    { subject, takedown: null },
    { subject, deactivated: null },
    { subject, deactivated: { applied: "yes" } },
    { subject, takedown: { applied: true }, deactivated: { applied: false } },
  ])
    assert.equal((await call(update, body)).status, 400, JSON.stringify(body));
  for (const query of [
    {},
    { did: "nope" },
    { uri: "at://x/y/z" },
    { blob: "bafy" },
  ])
    assert.equal((await call(get, query)).status, 400, JSON.stringify(query));

  const pending = await call(update, {
    subject,
    takedown: { applied: true, ref: "r1" },
  });
  assert.equal(pending.status, 503);
  assert.equal(pending.body.error, "PdsTakedownPending");
  assert.match(pending.body.message, /in force at Entryway/);

  down = false;
  const done = await call(update, {
    subject,
    takedown: { applied: true, ref: "r1" },
  });
  assert.equal(done.status, 200);
  assert.deepEqual(done.body, {
    subject,
    takedown: { applied: true, ref: "r1" },
  });
  assert.deepEqual((await call(get, { did: account.did })).body, {
    subject,
    takedown: { applied: true, ref: "r1" },
    deactivated: { applied: false },
  });
  const reversed = await call(update, {
    subject,
    takedown: { applied: false },
  });
  assert.deepEqual(reversed.body, { subject, takedown: { applied: false } });
  // The shared password names no person, and the subject is not the actor.
  assert.deepEqual(
    (await auditOf(f)).map(({ did, actorDid, actorRole }) => ({
      did,
      actorDid,
      actorRole,
    })),
    [1, 2].map(() => ({
      did: account.did,
      actorDid: null,
      actorRole: "fleet-admin",
    })),
  );
  assert.equal(
    (await call(get, { did: "did:plc:zzzzzzzzzzzzzzzzzzzzzzzz" })).status,
    404,
  );
});

test("updateSubjectStatus changes a takedown, a deactivation or both, the takedown first", async (t) => {
  let down = false;
  const order = [];
  const f = await fixture(t, ({ method, body }) => {
    if (!writes(method)) return;
    if (down) return { status: 503, body: { error: "Unavailable" } };
    order.push(body.takedown ? "takedown" : "deactivated");
  });
  const { did } = await f.accounts.create(alice);
  const { takedown } = operation(f);
  const actors = [];
  const call = await xrpc(t, takedown, {
    adminSetStatus: (principal, input) => {
      actors.push(principal.admin);
      return f.accounts.setStatus(input.did, input.status);
    },
  });
  const subject = { $type: "com.atproto.admin.defs#repoRef", did };
  const update = (body) =>
    call("com.atproto.admin.updateSubjectStatus", { subject, ...body });
  const status = async () => (await f.accounts.get(did)).status;

  // A deactivation alone reports no takedown, and one alone changes no status.
  assert.deepEqual(await update({ deactivated: { applied: true } }), {
    status: 200,
    body: { subject },
  });
  assert.equal(await status(), "deactivated");
  assert.equal(f.remote.get(did).active, false);
  assert.deepEqual(await update({ takedown: { applied: true, ref: "r" } }), {
    status: 200,
    body: { subject, takedown: { applied: true, ref: "r" } },
  });
  assert.equal(await status(), "deactivated");

  order.length = 0;
  assert.deepEqual(
    await update({
      takedown: { applied: false },
      deactivated: { applied: false },
    }),
    { status: 200, body: { subject, takedown: { applied: false } } },
  );
  assert.deepEqual(order, ["takedown", "deactivated"]);
  assert.equal(await status(), "active");
  assert.deepEqual(actors, [SHARED_PASSWORD_ACTOR, SHARED_PASSWORD_ACTOR]);

  // A takedown that the PDS has not confirmed stops before the deactivation.
  down = true;
  const pending = await update({
    takedown: { applied: true },
    deactivated: { applied: true },
  });
  assert.equal(pending.status, 503);
  assert.equal(pending.body.error, "PdsTakedownPending");
  assert.equal(await status(), "active");
  assert.equal(actors.length, 2);
});

test("a PDS reply that does not match leaves the change unconfirmed", async (t) => {
  const f = await fixture(t, ({ method }) => {
    if (writes(method)) return { status: 200, body: {} };
  });
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f);
  // The write was acknowledged but the PDS still reports the old state.
  f.remote.get(account.did).takedown = false;
  const result = await takedown.set(account.did, { actor, applied: true });
  assert.equal(result.confirmed, false);
  assert.equal(result.error, "UpstreamUnavailable");
});

test("an unconfirmed result carries the failure code and never its message", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const { takedown } = operation(f, {
    serialized: async () => {
      throw new DomainError("UpstreamUnavailable", 503, "secret detail");
    },
  });
  const result = await takedown.set(account.did, { actor, applied: true });
  assert.equal(result.error, "UpstreamUnavailable");
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

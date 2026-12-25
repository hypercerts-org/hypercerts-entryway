import { query } from "../../../tests/support/database-fixture.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, alice } from "../../../tests/support/account-fixture.mjs";
import { PlcError } from "../../../dist/src/plc/errors.js";
import { createRuntimeSettingsStore } from "../../../dist/src/database/drizzle/runtime-settings-store.js";

test("handle callback failure is journaled and reconciliation completes without a second PLC mutation", async (t) => {
  let fail = true,
    plcWrites = 0;
  const { accounts, db, recover } = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.updateAccountHandle" && fail)
      return { status: 503, body: { error: "Unavailable" } };
  });
  const a = await accounts.create(alice);
  accounts.plcClient.sendOperation = async () => {
    plcWrites++;
  };
  await assert.rejects(
    accounts.updateHandle(a.did, "renamed.entryway.atmosbox.test"),
  );
  assert.equal(
    (await accounts.get(a.did)).handle,
    "renamed.entryway.atmosbox.test",
  );
  assert.equal(
    (await db.get("operations", `handle:${a.did}`)).phase,
    "pds-pending",
  );
  fail = false;
  assert.equal((await accounts.reconcile())[0].status, "pending");
  await recover(a.did);
  const result = await accounts.reconcile();
  assert.equal(result[0].status, "complete");
  assert.equal(plcWrites, 1);
  assert.equal(
    (await db.get("operations", `handle:${a.did}`)).phase,
    "complete",
  );
  assert.equal(
    await query(
      db,
      "SELECT * FROM handle_claims WHERE handle=?",
      [alice.handle],
      "get",
    ),
    undefined,
  );
});
test("replacing the handle domains does not strand a pending handle change", async (t) => {
  let fail = true;
  const { accounts, db, recover } = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.updateAccountHandle" && fail)
      return { status: 503, body: { error: "Unavailable" } };
  });
  const a = await accounts.create(alice);
  accounts.plcClient.sendOperation = async () => {};
  await assert.rejects(
    accounts.updateHandle(a.did, "renamed.entryway.atmosbox.test"),
  );
  await createRuntimeSettingsStore(db).updateSettings(
    { serviceHandleDomains: [".other.example.org"] },
    null,
  );
  fail = false;
  await recover(a.did);
  assert.equal((await accounts.reconcile())[0].status, "complete");
  assert.equal(
    (await accounts.get(a.did)).handle,
    "renamed.entryway.atmosbox.test",
  );
  // The removed domain no longer admits new handles.
  await assert.rejects(
    accounts.updateHandle(a.did, "again.entryway.atmosbox.test"),
    { error: "InvalidRequest" },
  );
});
test("pending handle claims prevent two users publishing the same hosted handle", async (t) => {
  const { accounts } = await fixture(t);
  const a = await accounts.create(alice);
  const b = await accounts.create({
    ...alice,
    email: "bob@example.com",
    handle: "bob.entryway.atmosbox.test",
  });
  let release;
  const entered = Promise.withResolvers();
  accounts.plcClient.sendOperation = () =>
    new Promise((resolve) => {
      release = resolve;
      entered.resolve();
    });
  const update = accounts.updateHandle(a.did, "shared.entryway.atmosbox.test");
  await entered.promise;
  await assert.rejects(
    accounts.updateHandle(b.did, "shared.entryway.atmosbox.test"),
    {
      status: 409,
    },
  );
  release();
  await update;
});
test("handle and account status changes serialize so stale snapshots cannot restore an old handle", async (t) => {
  const { accounts } = await fixture(t);
  const a = await accounts.create(alice);
  let release;
  const entered = Promise.withResolvers();
  accounts.plcClient.sendOperation = () =>
    new Promise((resolve) => {
      release = resolve;
      entered.resolve();
    });
  const handle = accounts.updateHandle(
    a.did,
    "serialized.entryway.atmosbox.test",
  );
  await entered.promise;
  const status = accounts.setStatus(a.did, "deactivated");
  release();
  await Promise.all([handle, status]);
  const current = await accounts.get(a.did);
  assert.equal(current.handle, "serialized.entryway.atmosbox.test");
  assert.equal(current.status, "deactivated");
});
test("a new handle operation cannot overwrite an unresolved previous callback", async (t) => {
  const { accounts, db } = await fixture(t, ({ method }) =>
    method === "com.atproto.admin.updateAccountHandle"
      ? { status: 503, body: { error: "Unavailable" } }
      : undefined,
  );
  const a = await accounts.create(alice);
  accounts.plcClient.sendOperation = async () => {};
  await assert.rejects(
    accounts.updateHandle(a.did, "pending.entryway.atmosbox.test"),
  );
  await assert.rejects(
    accounts.updateHandle(a.did, "overwrite.entryway.atmosbox.test"),
    {
      status: 409,
      error: "OperationPending",
    },
  );
  assert.equal(
    (await db.get("operations", `handle:${a.did}`)).handle,
    "pending.entryway.atmosbox.test",
  );
});

test("PDS-incompatible handle updates fail before PLC publication", async (t) => {
  const { accounts, db } = await fixture(t);
  const account = await accounts.create(alice);
  let plcWrites = 0;
  accounts.plcClient.sendOperation = async () => {
    plcWrites++;
  };
  for (const label of ["ab", "a".repeat(19), "a.b"]) {
    await assert.rejects(
      accounts.updateHandle(account.did, `${label}.entryway.atmosbox.test`),
      {
        error: "InvalidHandle",
      },
    );
  }
  assert.equal(plcWrites, 0);
  assert.equal((await accounts.get(account.did)).handle, alice.handle);
  assert.equal(await db.get("operations", `handle:${account.did}`), null);
  await accounts.updateHandle(account.did, "abc.entryway.atmosbox.test");
  await accounts.updateHandle(
    account.did,
    `${"a".repeat(18)}.entryway.atmosbox.test`,
  );
  assert.equal(plcWrites, 2);
});

test("handle policy failures and conflicts cause no signing or remote mutation", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const other = await f.accounts.create({
    ...alice,
    email: "bob@example.com",
    handle: "bob.entryway.atmosbox.test",
  });
  let signatures = 0;
  f.accounts.plcSigner.signHandleUpdate = async () => {
    signatures++;
    throw Error("Unexpected signing");
  };
  const before = f.calls.length;
  for (const handle of [null, 123, "-alice.entryway.atmosbox.test"]) {
    await assert.rejects(f.accounts.updateHandle(account.did, handle), {
      status: 400,
      error: "InvalidHandle",
    });
  }
  // A domain outside the hosted ones needs a record that names the account.
  await assert.rejects(
    f.accounts.updateHandle(account.did, "alice.other.test"),
    {
      status: 400,
      error: "InvalidRequest",
    },
  );
  await assert.rejects(f.accounts.updateHandle(account.did, other.handle), {
    status: 409,
    error: "HandleNotAvailable",
  });
  f.config.publicHandles = [alice.handle];
  await assert.rejects(
    f.accounts.updateHandle(account.did, "other.entryway.atmosbox.test"),
    { status: 400, error: "InvalidHandle" },
  );
  assert.equal(
    (await f.accounts.updateHandle(account.did, alice.handle)).handle,
    alice.handle,
  );
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, before);
});

test("handle updates reserve only the administrator's list, not other labels", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  for (const label of ["client", "pds1", "pds2"]) {
    const handle = `${label}.entryway.atmosbox.test`;
    assert.equal(
      (await f.accounts.updateHandle(account.did, handle)).handle,
      handle,
    );
  }
});

test("a change to a reserved handle is refused before signing", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  let signatures = 0;
  f.accounts.plcSigner.signHandleUpdate = async () => {
    signatures++;
    throw Error("Unexpected signing");
  };
  const before = f.calls.length;
  await assert.rejects(
    f.accounts.updateHandle(account.did, "admin.entryway.atmosbox.test"),
    { status: 409, error: "HandleNotAvailable" },
  );
  await assert.rejects(
    f.accounts.updateHandle(account.did, "bounce.entryway.atmosbox.test"),
    { status: 409, error: "HandleNotAvailable" },
  );
  await createRuntimeSettingsStore(f.db).updateSettings(
    { reservedHandles: ["billing"] },
    null,
  );
  await assert.rejects(
    f.accounts.updateHandle(account.did, "billing.entryway.atmosbox.test"),
    { status: 409, error: "HandleNotAvailable" },
  );
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, before);
  assert.equal((await f.accounts.get(account.did)).handle, alice.handle);
});

test("a change that claimed its handle before it was reserved completes on resume", async (t) => {
  let fail = true;
  const { accounts, db, recover } = await fixture(t, ({ method }) => {
    if (method === "com.atproto.admin.updateAccountHandle" && fail)
      return { status: 503, body: { error: "Unavailable" } };
  });
  const a = await accounts.create(alice);
  accounts.plcClient.sendOperation = async () => {};
  await assert.rejects(
    accounts.updateHandle(a.did, "billing.entryway.atmosbox.test"),
  );
  await createRuntimeSettingsStore(db).updateSettings(
    { reservedHandles: ["billing"] },
    null,
  );
  fail = false;
  await recover(a.did);
  assert.equal((await accounts.reconcile())[0].status, "complete");
  assert.equal(
    (await accounts.get(a.did)).handle,
    "billing.entryway.atmosbox.test",
  );
});

test("an account that holds a handle can repeat it after the handle is reserved", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  const label = alice.handle.split(".")[0];
  await createRuntimeSettingsStore(f.db).updateSettings(
    { reservedHandles: [label] },
    null,
  );
  f.accounts.plcClient.sendOperation = async () => {
    throw new Error("Unexpected PLC change");
  };
  assert.equal(
    (await f.accounts.updateHandle(account.did, alice.handle)).handle,
    alice.handle,
  );
});

test("repeating an existing valid handle with no pending change remains a no-op", async (t) => {
  const { accounts, calls, db } = await fixture(t);
  const handle = `${"a".repeat(18)}.entryway.atmosbox.test`;
  const account = await accounts.create({ ...alice, handle });
  const before = calls.length;
  accounts.plcClient.sendOperation = async () => {
    throw new Error("Unexpected PLC change");
  };
  assert.equal(
    (await accounts.updateHandle(account.did, handle)).handle,
    handle,
  );
  assert.equal(calls.length, before);
  assert.equal(await db.get("operations", `handle:${account.did}`), null);
});

test("a DID without Entryway's PLC rotation key refuses the handle change with a stable 409", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  let plcWrites = 0;
  f.accounts.plcClient.sendOperation = async () => {
    plcWrites++;
  };
  f.accounts.plcSigner.signHandleUpdate = async () => {
    throw new PlcError(
      "AuthorityNotDelegated",
      "Entryway signing authority is absent",
    );
  };
  await assert.rejects(
    f.accounts.updateHandle(account.did, "renamed.entryway.atmosbox.test"),
    { status: 409, error: "AuthorityNotDelegated" },
  );
  assert.equal(plcWrites, 0);
  assert.equal((await f.accounts.get(account.did)).handle, alice.handle);
  // The refusal is retryable and does not strand the requested handle.
  await assert.rejects(
    f.accounts.updateHandle(account.did, "renamed.entryway.atmosbox.test"),
    { status: 409, error: "AuthorityNotDelegated" },
  );
  assert.equal(
    await f.accounts.storage.getHandleClaim("renamed.entryway.atmosbox.test"),
    null,
  );
});

test("an administrator's change obeys the owner's rules and cannot name an account that is taken down or gone", async (t) => {
  const f = await fixture(t);
  const account = await f.accounts.create(alice);
  let signatures = 0;
  const sign = f.accounts.plcSigner.signHandleUpdate;
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    signatures++;
    return sign.apply(f.accounts.plcSigner, args);
  };
  const admin = {
    actor: { did: null, role: "fleet-admin" },
    authorize: async () => {},
  };
  const change = (handle, did = account.did) =>
    f.accounts.updateHandle(did, handle, { admin });
  const before = f.calls.length;
  for (const [handle, expected] of [
    ["admin.entryway.atmosbox.test", { error: "HandleNotAvailable" }],
    ["ab.entryway.atmosbox.test", { error: "InvalidHandle" }],
    ["a.b.entryway.atmosbox.test", { error: "InvalidHandle" }],
    [undefined, { error: "InvalidHandle" }],
    ["alice.other.test", { error: "InvalidRequest" }],
  ]) {
    const refusals = [];
    for (const request of [
      () => f.accounts.updateHandle(account.did, handle),
      () => change(handle),
    ])
      await assert.rejects(request(), (error) => {
        refusals.push([error.status, error.error, error.message]);
        return error.error === expected.error;
      });
    assert.deepEqual(refusals[1], refusals[0]);
  }
  const next = "renamed.entryway.atmosbox.test";
  await f.accounts.storage.setTakedown(account.did, "case-1", false);
  await assert.rejects(change(next), {
    status: 409,
    error: "AccountUnavailable",
    message: "Reverse the takedown before changing the handle",
  });
  await f.accounts.storage.setTakedown(account.did, null, false);
  await assert.rejects(change(next, "did:plc:nobodynobodynobodynobody"), {
    status: 404,
    error: "AccountNotFound",
  });
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, before);
  assert.deepEqual(await f.db.list("security:events"), []);

  // A takedown between the start of the change and its signature.
  f.accounts.plcSigner.signHandleUpdate = async (...args) => {
    await f.accounts.storage.setTakedown(account.did, "case-2", false);
    return sign.apply(f.accounts.plcSigner, args);
  };
  await assert.rejects(change(next), { error: "AccountUnavailable" });
  assert.equal(await f.accounts.storage.getHandleClaim(next), null);
  assert.equal((await f.accounts.get(account.did)).handle, alice.handle);
});

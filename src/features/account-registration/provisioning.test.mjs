import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { createCustodyInventoryStorage } from "../../../dist/src/database/drizzle/migration-custody.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createOperationOwnershipStore } from "../../../dist/src/database/drizzle/operation-ownership.js";
import {
  fixture,
  alice,
  insertPlacedAccount,
} from "../../../tests/support/account-fixture.mjs";
import { seedRegistry } from "../../../tests/support/registry-fixture.mjs";
import { createAccountAccess } from "../../../dist/src/accounts/account-access.mjs";
import { createRuntimeSettingsStore } from "../../../dist/src/database/drizzle/runtime-settings-store.js";
import { createSignupForm } from "../../../dist/src/features/account-registration/page.mjs";
import {
  failureTrigger,
  query,
  removeFailureTrigger,
  verifiedUser,
} from "../../../tests/support/database-fixture.mjs";

const createAccountCalls = (calls) =>
  calls.filter((call) => call.method === "com.atproto.server.createAccount");

/** Nothing reached the PDS or PLC: no remote account, PLC head or createAccount call. */
function assertNothingPublished(f) {
  assert.equal(f.remote.size, 0);
  assert.equal(f.plcHeads.size, 0);
  assert.equal(createAccountCalls(f.calls).length, 0);
}

test("verified registration activates and binds the original browser user", async (t) => {
  const { db, accounts } = await fixture(t);
  const userId = "registration-owner";
  await verifiedUser(db, userId, alice.email);

  const row = await accounts.create({
    ...alice,
    registrationIdentity: {
      kind: "better-auth",
      userId,
      email: alice.email,
      emailVerified: true,
    },
  });

  assert.equal(row.status, "active");
  assert.deepEqual(await accounts.storage.getVerifiedBinding(row.did), {
    did: row.did,
    userId,
    email: alice.email,
  });
  assert.equal(await db.get("registration:intents", alice.email), null);
  assert.equal(
    (await db.get("operations", `create:${row.did}`)).registrationIdentity
      .userId,
    userId,
  );
});

test("a handle domain stored in settings applies without rebuilding accounts", async (t) => {
  const { db, accounts } = await fixture(t);
  await createRuntimeSettingsStore(db).updateSettings(
    { serviceHandleDomains: [".new.example.org"] },
    null,
  );
  await assert.rejects(accounts.validateHandle(alice.handle), {
    error: "UnsupportedDomain",
  });
  await accounts.validateHandle("alice.new.example.org");
  const row = await accounts.create({
    ...alice,
    handle: "alice.new.example.org",
  });
  assert.equal(row.handle, "alice.new.example.org");
});

test("registration rereads an account whose arrival activation completes during the pending check", async (t) => {
  const f = await fixture(t);
  const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
  await insertPlacedAccount(f, {
    ...alice,
    did,
    emailVerified: true,
    status: "provisioning",
  });
  // Activation commits after registration read the row and before the guard
  // reads the arrival, so the guard finds nothing pending.
  const { storage } = f.accounts;
  t.mock.method(storage, "hasPendingExternalMigration", async () => {
    await query(
      f.db,
      "UPDATE accounts SET status = 'active' WHERE did = ?",
      [did],
      "run",
    );
    return false;
  });
  const userId = "unrelated-registration-owner";
  await verifiedUser(f.db, userId, alice.email);

  await assert.rejects(
    f.accounts.create({
      ...alice,
      registrationIdentity: {
        kind: "better-auth",
        userId,
        email: alice.email,
        emailVerified: true,
      },
    }),
    { status: 403, error: "AccountMismatch" },
  );
  assertNothingPublished(f);
  assert.equal(await f.db.get("operations", `create:${did}`), null);
});

test("registration cannot acquire an already active unbound row by verified email", async (t) => {
  const f = await fixture(t);
  const unbound = {
    ...alice,
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    emailVerified: true,
    status: "active",
  };
  await insertPlacedAccount(f, unbound);
  const callsBeforeAttempt = f.calls.length;
  const userId = "unrelated-registration-owner";
  await verifiedUser(f.db, userId, alice.email);
  const identity = {
    kind: "better-auth",
    userId,
    email: alice.email,
    emailVerified: true,
  };

  assert.deepEqual(
    await f.accounts.storage.listExternalReservationsByEmail(alice.email),
    [],
  );
  await assert.rejects(
    f.accounts.create({ ...alice, registrationIdentity: identity }),
    { error: "AccountMismatch" },
  );

  assert.equal(f.calls.length, callsBeforeAttempt);
  assert.deepEqual(
    (await f.accounts.storage.listAccounts()).map(({ did }) => did),
    [unbound.did],
  );
  assert.equal((await f.accounts.get(unbound.did)).status, "active");
  assert.equal(await f.accounts.storage.getVerifiedBinding(unbound.did), null);
  const access = createAccountAccess(f.accounts.storage);
  await assert.rejects(access.requireBoundAccount(identity, unbound.did), {
    code: "AccountMismatch",
  });
  await assert.rejects(
    access.requireBoundAccount(
      { ...identity, userId: "different-user" },
      unbound.did,
    ),
    { code: "AccountMismatch" },
  );
});

test("registration never creates a new DID with a departed account's email", async (t) => {
  const f = await fixture(t);
  const departed = {
    ...alice,
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    emailVerified: true,
    status: "active",
  };
  await insertPlacedAccount(f, departed);
  // Settlement alone writes `departed`; the generic writers refuse it.
  await query(
    f.db,
    "UPDATE accounts SET status = 'departed' WHERE did = ?",
    [departed.did],
    "run",
  );
  // The departed owner signs in unbound to return the account; the same
  // verified identity may not register a fresh DID under its email.
  const userId = "departed-owner";
  await verifiedUser(f.db, userId, alice.email);
  const callsBeforeAttempt = f.calls.length;
  for (const input of [
    alice,
    { ...alice, handle: "fresh.entryway.atmosbox.test" },
  ])
    await assert.rejects(
      f.accounts.create({
        ...input,
        registrationIdentity: {
          kind: "better-auth",
          userId,
          email: alice.email,
          emailVerified: true,
        },
      }),
      { status: 409 },
    );
  assert.equal(f.calls.length, callsBeforeAttempt);
  assert.deepEqual(
    (await f.accounts.storage.listAccounts()).map(({ did, status }) => ({
      did,
      status,
    })),
    [{ did: departed.did, status: "departed" }],
  );
  assert.deepEqual(await f.accounts.storage.getEmailClaim(alice.email), {
    did: departed.did,
    purpose: "primary",
  });
  assert.equal(await f.accounts.storage.getVerifiedBinding(departed.did), null);
});

test("a departed email gets the return notice instead of a signup form, even when shared", async (t) => {
  const f = await fixture(t);
  const signupForm = createSignupForm({
    db: f.db,
    accounts: f.accounts,
    config: { handleDomains: [".entryway.atmosbox.test"] },
  });
  const solo = {
    ...alice,
    did: "did:plc:cccccccccccccccccccccccc",
    email: "solo@example.com",
    handle: "solo.entryway.atmosbox.test",
  };
  const shared = [
    { ...alice, did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa" },
    {
      ...alice,
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      email: "sibling@example.com",
      handle: "sibling.entryway.atmosbox.test",
    },
  ];
  for (const account of [solo, ...shared])
    await insertPlacedAccount(f, {
      ...account,
      emailVerified: true,
      status: "active",
    });
  // Whole-PDS joining may leave several DIDs sharing one primary email.
  const [, sibling] = shared;
  await f.db.transact(async () => {
    const row = await f.accounts.get(sibling.did);
    await f.accounts.storage.releaseEmail(
      sibling.email,
      sibling.did,
      "primary",
    );
    await f.accounts.storage.saveAccount({ ...row, email: alice.email });
    await f.accounts.storage.reserveEmail(alice.email, sibling.did, "primary");
  });
  for (const { did } of [solo, ...shared])
    await query(
      f.db,
      "UPDATE accounts SET status = 'departed' WHERE did = ?",
      [did],
      "run",
    );
  assert.equal((await f.accounts.storage.listByEmail(alice.email)).length, 2);
  for (const email of [solo.email, alice.email]) {
    const { title, body: html } = await signupForm(
      { id: "flow", authEmail: email },
      {},
    );
    assert.equal(title, "Return your account");
    assert.match(html, /href="\/incoming"/);
    assert.match(html, /bring that account back with an incoming migration/);
    assert.doesNotMatch(html, /action="\/auth\/account"/);
  }
});

test("ordinary registration fails closed when an email maps to multiple established DIDs", async (t) => {
  const f = await fixture(t);
  const first = await f.accounts.create(alice);
  const sibling = await f.accounts.create({
    ...alice,
    email: "sibling@example.com",
    handle: "sibling.entryway.atmosbox.test",
  });
  await f.db.transact(async () => {
    await f.accounts.storage.releaseEmail(
      sibling.email,
      sibling.did,
      "primary",
    );
    await f.accounts.storage.saveAccount({ ...sibling, email: first.email });
    await f.accounts.storage.reserveEmail(first.email, sibling.did, "primary");
  });

  const established = await f.accounts.storage.listAccounts();
  const establishedDids = established.map(({ did }) => did).sort();
  const pdsCallsBeforeSignup = f.calls.length;
  const plcOperationsBeforeSignup = f.plcHeads.size;
  assert.deepEqual(
    await f.accounts.storage.listExternalReservationsByEmail(first.email),
    [],
  );
  await assert.rejects(f.accounts.create(alice), {
    status: 409,
    error: "AccountExists",
  });
  // A shared email is never a single-account key; callers must list by email.
  await assert.rejects(f.accounts.get(first.email), {
    status: 400,
    error: "InvalidRequest",
  });
  assert.deepEqual(
    (await f.accounts.storage.listByEmail(first.email))
      .map(({ did }) => did)
      .sort(),
    [first.did, sibling.did].sort(),
  );

  assert.equal(f.calls.length, pdsCallsBeforeSignup);
  assert.equal(f.plcHeads.size, plcOperationsBeforeSignup);
  assert.deepEqual(
    (await f.accounts.storage.listAccounts()).map(({ did }) => did).sort(),
    establishedDids,
  );
  for (const { did } of established)
    assert.equal(await f.accounts.storage.getVerifiedBinding(did), null);
});

test("registration reconciliation isolates shared-email intents and processes later registrations", async (t) => {
  let failedSigningKeyReservations = 2;
  const f = await fixture(t, ({ method }) => {
    if (
      method === "com.atproto.server.reserveSigningKey" &&
      failedSigningKeyReservations > 0
    ) {
      failedSigningKeyReservations--;
      return {
        status: 503,
        body: {
          error: "Unavailable",
          message: "Temporary signing-key failure",
        },
      };
    }
  });
  const sharedEmail = "a-shared@example.test";
  const first = {
    ...alice,
    email: sharedEmail,
    handle: "first.entryway.atmosbox.test",
  };
  const later = {
    ...alice,
    email: "z-later@example.test",
    handle: "later.entryway.atmosbox.test",
  };

  for (const input of [first, later]) {
    await assert.rejects(f.accounts.create(input), { error: "Unavailable" });
    await f.recover(`email:${input.email}`);
  }
  for (const [did, handle] of [
    ["did:plc:cccccccccccccccccccccccc", "shared-one.entryway.atmosbox.test"],
    ["did:plc:dddddddddddddddddddddddd", "shared-two.entryway.atmosbox.test"],
  ]) {
    await insertPlacedAccount(f, {
      did,
      email: sharedEmail,
      handle,
      pdsId: "pds1",
      status: "active",
    });
  }

  const results = await f.accounts.reconcile();

  assert.deepEqual(results, [
    {
      id: "create:pre-did",
      status: "pending",
      error: "AccountExists",
    },
    {
      id: `create:${(await f.accounts.storage.listByEmail(later.email))[0].did}`,
      status: "complete",
    },
  ]);
  assert.equal(
    (await f.accounts.storage.listByEmail(later.email))[0].status,
    "active",
  );
});

test("registration reconciliation recognizes a persisted intent account by handle with a shared email", async (t) => {
  let failedSigningKeyReservations = 2;
  const f = await fixture(t, ({ method }) => {
    if (
      method === "com.atproto.server.reserveSigningKey" &&
      failedSigningKeyReservations > 0
    ) {
      failedSigningKeyReservations--;
      return {
        status: 503,
        body: {
          error: "Unavailable",
          message: "Temporary signing-key failure",
        },
      };
    }
  });
  const intended = {
    ...alice,
    email: "a-shared@example.test",
    handle: "persisted.entryway.atmosbox.test",
  };
  await assert.rejects(f.accounts.create(intended), { error: "Unavailable" });
  await f.recover(`email:${intended.email}`);

  const persisted = {
    did: "did:plc:cccccccccccccccccccccccc",
    email: intended.email,
    handle: intended.handle,
    pdsId: "pds1",
    status: "active",
  };
  await insertPlacedAccount(f, persisted);
  await insertPlacedAccount(f, {
    ...persisted,
    did: "did:plc:dddddddddddddddddddddddd",
    handle: "sibling.entryway.atmosbox.test",
  });

  const callsBeforeReconcile = f.calls.length;
  assert.deepEqual(await f.accounts.reconcile(), []);
  assert.equal(f.calls.length, callsBeforeReconcile);
  const matched = await f.accounts.storage.getByHandle(intended.handle);
  assert.equal(matched.did, persisted.did);
  assert.equal(matched.email, intended.email);
});

test("registration reconciliation uses persisted user ID and atomically retries binding after local rollback", async (t) => {
  const f = await fixture(t);
  const userId = "original-registration-owner";
  await verifiedUser(f.db, userId, alice.email);
  const registrationIdentity = {
    kind: "better-auth",
    userId,
    email: alice.email,
    emailVerified: true,
  };
  await failureTrigger(
    f.db,
    "registration_binding_failure",
    "account_bindings",
    "forced binding failure",
  );
  await assert.rejects(
    f.accounts.create({ ...alice, registrationIdentity }),
    /forced binding failure/i,
  );
  await removeFailureTrigger(
    f.db,
    "registration_binding_failure",
    "account_bindings",
  );
  const pending =
    (await f.accounts.storage.listByEmail(alice.email))[0] ?? null;
  assert.equal(pending.status, "provisioning");
  assert.equal(await f.accounts.storage.getVerifiedBinding(pending.did), null);
  assert.equal(
    (await f.db.get("registration:intents", alice.email)).registrationIdentity
      .userId,
    userId,
  );

  await query(
    f.db,
    'UPDATE "user" SET email=? WHERE id=?',
    ["changed@example.com", userId],
    "run",
  );
  await verifiedUser(f.db, "replacement-owner", alice.email);
  const blocked = await f.accounts.reconcile();
  assert.ok(blocked.some((item) => item.status === "pending"));
  assert.equal(await f.accounts.storage.getVerifiedBinding(pending.did), null);
  assert.equal((await f.accounts.get(pending.did)).status, "provisioning");

  await query(
    f.db,
    'DELETE FROM "user" WHERE id=?',
    ["replacement-owner"],
    "run",
  );
  await query(
    f.db,
    'UPDATE "user" SET email=? WHERE id=?',
    [alice.email, userId],
    "run",
  );
  await f.accounts.reconcile();
  assert.equal((await f.accounts.get(pending.did)).status, "active");
  assert.deepEqual(await f.accounts.storage.getVerifiedBinding(pending.did), {
    did: pending.did,
    userId,
    email: alice.email,
  });
  assert.equal(createAccountCalls(f.calls).length, 1);
});

test("registration rejects malformed and oversized email before external work", async (t) => {
  const f = await fixture(t);
  for (const email of [
    "missing-at",
    "a@b..c",
    `${"a".repeat(65)}@example.com`,
    [alice.email],
    { toString: () => alice.email },
    {
      toString() {
        assert.fail("Email must not be coerced");
      },
    },
    "a@@b.c",
    "a@.c",
    "a@b.",
    "a b@c.d",
    `${"a".repeat(10000)}@b.c`,
  ]) {
    await assert.rejects(f.accounts.create({ ...alice, email }), {
      error: "InvalidEmail",
    });
  }
  assert.equal(f.calls.length, 0);
});

test("registration normalizes accepted email and preserves absent and null recovery keys", async (t) => {
  for (const recoveryKey of [undefined, null]) {
    await t.test(`recovery key ${recoveryKey}`, async (t) => {
      const f = await fixture(t);
      const row = await f.accounts.create({
        ...alice,
        email: "  ALICE@Example.COM  ",
        recoveryKey,
      });
      assert.equal(row.email, "alice@example.com");
      assert.equal(row.recoveryKey ?? null, null);
    });
  }
});

test("empty recovery key retains InvalidPlcOperation semantics without remote mutation", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.accounts.create({ ...alice, recoveryKey: "" }), {
    code: "InvalidPlcOperation",
  });
  assert.equal(f.calls.length, 0);
});

test("registration maps malformed fields before signing or PDS mutation", async (t) => {
  const f = await fixture(t);
  let signatures = 0;
  f.accounts.plcSigner.signGenesis = async () => {
    signatures++;
    throw new Error("Unexpected signing");
  };
  for (const [input, error] of [
    [null, "InvalidRequest"],
    [undefined, "InvalidRequest"],
    [[], "InvalidRequest"],
    ["registration", "InvalidRequest"],
    [123, "InvalidRequest"],
    [{ ...alice, email: null }, "InvalidEmail"],
    [{ ...alice, email: 123 }, "InvalidEmail"],
    [{ ...alice, handle: null }, "InvalidHandle"],
    [{ ...alice, handle: 123 }, "InvalidHandle"],
    [{ ...alice, pdsId: null }, "InvalidPds"],
    [{ ...alice, pdsId: "unknown" }, "InvalidPds"],
    [{ ...alice, recoveryKey: {} }, "InvalidRecoveryKey"],
    [{ ...alice, recoveryKey: "not-a-key" }, "InvalidRecoveryKey"],
    [{ ...alice, inviteCode: false }, "InvalidInviteCode"],
    [{ ...alice, unexpected: true }, "InvalidRequest"],
  ]) {
    await assert.rejects(f.accounts.create(input), { status: 400, error });
  }
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, 0);
});

test("registration distinguishes nonobject details from unsupported fields", async (t) => {
  const f = await fixture(t);
  for (const input of [null, undefined, [], "registration", 123, false]) {
    await assert.rejects(f.accounts.create(input), {
      status: 400,
      error: "InvalidRequest",
      message: "Registration details must be provided as an object.",
    });
  }
  await assert.rejects(f.accounts.create({ ...alice, unexpected: true }), {
    status: 400,
    error: "InvalidRequest",
    message: "Registration contains unsupported fields.",
  });
  assert.equal(f.calls.length, 0);
});

test("registration rejects invalid hosted handles before signing or PDS mutation", async (t) => {
  const f = await fixture(t);
  let signatures = 0;
  f.accounts.plcSigner.signGenesis = async () => {
    signatures++;
    throw new Error("Unexpected signing");
  };
  for (const [handle, error] of [
    ["ab.entryway.atmosbox.test", "InvalidHandle"],
    [`${"a".repeat(19)}.entryway.atmosbox.test`, "InvalidHandle"],
    ["a.b.entryway.atmosbox.test", "InvalidHandle"],
    ["Alice.entryway.atmosbox.test", "InvalidHandle"],
    ["-alice.entryway.atmosbox.test", "InvalidHandle"],
    ["alice.other.test", "UnsupportedDomain"],
  ]) {
    await assert.rejects(f.accounts.create({ ...alice, handle }), {
      status: 400,
      error,
    });
  }
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, 0);
});

test("registration accepts boundary labels and reserves only the administrator's list", async (t) => {
  const f = await fixture(t);
  for (const label of ["abc", "a".repeat(18), "client", "pds1", "pds2"]) {
    const handle = `${label}.entryway.atmosbox.test`;
    const row = await f.accounts.create({
      ...alice,
      email: `${label}@example.com`,
      handle,
    });
    assert.equal(row.handle, handle);
  }
});

test("a reserved handle answers 409 before signing, and the setting applies without rebuilding accounts", async (t) => {
  const f = await fixture(t);
  let signatures = 0;
  const sign = f.accounts.plcSigner.signGenesis;
  f.accounts.plcSigner.signGenesis = async (...args) => {
    signatures++;
    return sign.apply(f.accounts.plcSigner, args);
  };
  const refused = (handle) =>
    assert.rejects(f.accounts.create({ ...alice, handle }), {
      status: 409,
      error: "HandleNotAvailable",
    });
  await refused("admin.entryway.atmosbox.test");
  await refused("auth.entryway.atmosbox.test");
  await refused("bounce.entryway.atmosbox.test");
  await refused("entryway.entryway.atmosbox.test");
  await refused("www.entryway.atmosbox.test");
  assert.equal(signatures, 0);
  assert.equal(f.calls.length, 0);
  await createRuntimeSettingsStore(f.db).updateSettings(
    { reservedHandles: ["billing"] },
    null,
  );
  await refused("billing.entryway.atmosbox.test");
  const row = await f.accounts.create({
    ...alice,
    handle: "admin.entryway.atmosbox.test",
  });
  assert.equal(row.handle, "admin.entryway.atmosbox.test");
});

for (const domain of [".entryway.atmosbox.test", "entryway.atmosbox.test"]) {
  test(`registration accepts hosted label boundaries with domain ${domain}`, async (t) => {
    const f = await fixture(t);
    f.config.handleDomains = [domain];
    for (const label of ["abc", "alice", "a".repeat(18)]) {
      const handle = `${label}.entryway.atmosbox.test`;
      const row = await f.accounts.create({
        ...alice,
        email: `${label}@example.com`,
        handle,
      });
      assert.equal(row.handle, handle);
    }
  });

  test(`registration rejects lookalikes and invalid labels with domain ${domain}`, async (t) => {
    const f = await fixture(t);
    f.config.handleDomains = [domain];
    let signatures = 0;
    f.accounts.plcSigner.signGenesis = async () => {
      signatures++;
      throw new Error("Unexpected signing");
    };
    for (const [handle, error] of [
      ["aliceentryway.atmosbox.test", "UnsupportedDomain"],
      ["alice-entryway.atmosbox.test", "UnsupportedDomain"],
      ["entryway.atmosbox.test", "UnsupportedDomain"],
      ["ab.entryway.atmosbox.test", "InvalidHandle"],
      [`${"a".repeat(19)}.entryway.atmosbox.test`, "InvalidHandle"],
      ["a.b.entryway.atmosbox.test", "InvalidHandle"],
      ["alice.entryway.atmosbox.test.other.test", "UnsupportedDomain"],
    ]) {
      await assert.rejects(f.accounts.create({ ...alice, handle }), {
        status: 400,
        error,
      });
    }
    assert.equal(signatures, 0);
    assert.equal(f.calls.length, 0);
  });
}

test("configured public handles remain an additional registration constraint", async (t) => {
  const f = await fixture(t);
  f.config.publicHandles = [alice.handle];
  await assert.rejects(
    f.accounts.create({ ...alice, handle: "other.entryway.atmosbox.test" }),
    { status: 400, error: "InvalidHandle" },
  );
  assert.equal(f.calls.length, 0);
  assert.equal((await f.accounts.create(alice)).handle, alice.handle);
});

test("shared email schema normalizes standard addresses within length bounds", async () => {
  const { accountEmailSchema, registrationInputSchema } =
    await import("../../../dist/src/accounts/input-schema.js");
  const { emailAddress } = await import("../../../dist/src/accounts/input.mjs");
  for (const email of [
    " A+Tag@Example.COM ",
    "user.name+tag@example.co.uk",
    `${"a".repeat(64)}@example.com`,
    `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
  ]) {
    const normalized = email.trim().toLowerCase();
    assert.equal(accountEmailSchema.parse(email), normalized);
    assert.equal(emailAddress(email), normalized);
    assert.equal(
      registrationInputSchema.parse({ ...alice, email }).email,
      normalized,
    );
  }
});

test("shared email schema rejects malformed addresses and nonstrings without coercion", async () => {
  const { accountEmailSchema, registrationInputSchema } =
    await import("../../../dist/src/accounts/input-schema.js");
  const { emailAddress } = await import("../../../dist/src/accounts/input.mjs");
  const { normalizeEmail } =
    await import("../../../dist/src/accounts/security-primitives.mjs");
  assert.equal(normalizeEmail(" ALICE@Example.COM "), alice.email);
  for (const email of [
    undefined,
    null,
    false,
    123,
    {},
    [],
    [alice.email],
    new String(alice.email),
    { toString: () => alice.email },
    {
      toString() {
        assert.fail("Email must not be coerced");
      },
    },
    1n,
    Symbol("email"),
    "",
    "   ",
    "a@b..c",
    "a@b.c",
    ".alice@example.com",
    "alice..name@example.com",
    `${"a".repeat(65)}@example.com`,
    `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`,
    "a@@b.c",
    "a@.c",
    "a@b.",
    "a b@c.d",
    `${"a".repeat(251)}@b.c`,
  ]) {
    assert.equal(accountEmailSchema.safeParse(email).success, false);
    assert.throws(() => normalizeEmail(email), {
      status: 400,
      error: "InvalidEmail",
    });
    assert.throws(() => emailAddress(email), {
      status: 400,
      error: "InvalidEmail",
    });
    assert.equal(
      registrationInputSchema.safeParse({ ...alice, email }).success,
      false,
    );
  }
});

test("email local-part limit reports a meaningful schema issue", async () => {
  const { accountEmailSchema } =
    await import("../../../dist/src/accounts/input-schema.js");
  const result = accountEmailSchema.safeParse(`${"a".repeat(65)}@example.com`);
  assert.equal(result.success, false);
  assert.ok(
    result.error.issues.some(
      ({ message }) =>
        message === "The part before @ must contain at most 64 characters",
    ),
  );
});

test("registration schema rejects undeclared fields without adding field policy", async () => {
  const { registrationInputSchema } =
    await import("../../../dist/src/accounts/input-schema.js");
  assert.equal(
    registrationInputSchema.safeParse({ ...alice, unexpected: true }).success,
    false,
  );
  assert.deepEqual(
    registrationInputSchema.parse({
      ...alice,
      handle: "",
      pdsId: "",
      recoveryKey: null,
      inviteCode: "",
    }),
    { ...alice, handle: "", pdsId: "", recoveryKey: null, inviteCode: "" },
  );
});

test("acknowledged registration activates during transient evidence outage and retains refresh pending", async (t) => {
  const f = await fixture(t);
  const read = f.accounts.plcClient.getAuditableLog;
  f.accounts.plcClient.getAuditableLog = async () => {
    throw Object.assign(new Error("unavailable"), { status: 503 });
  };
  const row = await f.accounts.create(alice);
  assert.equal(row.status, "active");
  const store = createCustodyInventoryStorage(f.db);
  assert.equal(await store.getByDid(row.did), null);
  assert.deepEqual(
    (await store.getHistory(row.did)).map((event) => event.kind),
    ["signed"],
  );
  assert.equal(
    (await f.db.get("custody:refresh-pending", row.did)).error,
    "CustodyEvidenceUnavailable",
  );
  assert.equal(
    (await f.db.get("operations", `create:${row.did}`)).phase,
    "complete",
  );
  assert.equal(await f.db.get("registration:intents", alice.email), null);
  assert.equal((await f.accounts.create(alice)).did, row.did);
  assert.equal(createAccountCalls(f.calls).length, 1);
  f.accounts.plcClient.getAuditableLog = read;
  const results = await f.accounts.reconcile();
  assert.deepEqual(
    results.find((result) => result.id === `custody-refresh:${row.did}`),
    { id: `custody-refresh:${row.did}`, status: "complete" },
  );
  assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
  assert.ok((await store.getByDid(row.did)).observation);
});

for (const code of [
  "CustodyConflict",
  "InvalidCustodyObservation",
  "OperationLeaseLost",
  "UnknownFailure",
]) {
  test(`registration does not activate on ${code} evidence failure`, async (t) => {
    const f = await fixture(t);
    f.accounts.plcClient.getAuditableLog = async () => {
      throw Object.assign(new Error("injected"), { code });
    };
    await assert.rejects(f.accounts.create(alice), { code });
    const row = (await f.accounts.storage.listByEmail(alice.email))[0] ?? null;
    assert.equal(row.status, "provisioning");
    assert.ok(row.op);
    assert.ok(await f.db.get("registration:intents", alice.email));
    assert.equal(await f.db.get("custody:refresh-pending", row.did), null);
    assert.equal(
      await createCustodyInventoryStorage(f.db).getByDid(row.did),
      null,
    );
    assert.equal(
      (await f.db.get("operations", `create:${row.did}`)).phase,
      "pds-pending",
    );
  });
}

test("provisioning retries reuse the persisted DID and signed operation after a PDS failure", async (t) => {
  let failed = false;
  const { db, accounts, calls, recover } = await fixture(t, ({ method }) => {
    if (method === "com.atproto.server.createAccount" && !failed) {
      failed = true;
      return {
        status: 503,
        body: { error: "Unavailable", message: "Injected PDS failure" },
      };
    }
  });
  const keyed = {
    ...alice,
    recoveryKey: (await Secp256k1Keypair.create()).did(),
  };
  await assert.rejects(accounts.create(keyed), { error: "Unavailable" });
  const pending = (await accounts.storage.listByEmail(alice.email))[0] ?? null;
  assert.equal(pending.status, "provisioning");
  assert.ok(pending.op);
  await assert.rejects(accounts.create(keyed), {
    code: "OperationRecoveryRequired",
  });
  await recover(pending.did);
  assert.equal(
    (await accounts.reconcile()).find(
      (result) => result.id === `create:${pending.did}`,
    ).status,
    "complete",
  );
  const recovered = await accounts.get(pending.did);
  assert.equal(recovered.recoveryKey, keyed.recoveryKey);
  assert.equal(recovered.did, pending.did);
  assert.equal(recovered.status, "active");
  const creates = createAccountCalls(calls);
  assert.deepEqual(creates[0].body, creates[1].body);
  assert.equal(
    calls.filter((c) => c.method === "com.atproto.server.reserveSigningKey")
      .length,
    1,
  );
  assert.equal(
    (await db.get("operations", `create:${pending.did}`)).phase,
    "complete",
  );
});
test("a resumed registration refuses a saved reservation that no longer matches the host", async (t) => {
  let failed = false;
  const { db, accounts, calls } = await fixture(t, ({ method }) => {
    if (method === "com.atproto.server.createAccount" && !failed) {
      failed = true;
      return {
        status: 503,
        body: { error: "Unavailable", message: "Injected PDS failure" },
      };
    }
  });
  await assert.rejects(accounts.create(alice), { error: "Unavailable" });
  const before = createAccountCalls(calls).length;
  await query(
    db,
    "UPDATE pds_placement_reservations SET public_target = ?",
    ["https://other.example.test"],
    "run",
  );
  await assert.rejects(accounts.create(alice), {
    error: "PdsLifecycleIneligible",
    message: "The saved PDS configuration is unavailable",
  });
  assert.equal(createAccountCalls(calls).length, before);
});
test("concurrent provisioning coalesces matching requests and rejects conflicting email ownership", async (t) => {
  const { accounts, calls } = await fixture(t);
  const first = accounts.create(alice);
  const duplicate = accounts.create(alice);
  await assert.rejects(
    accounts.create({ ...alice, handle: "other.entryway.atmosbox.test" }),
    {
      status: 409,
    },
  );
  const [a, b] = await Promise.all([first, duplicate]);
  assert.equal(a.did, b.did);
  assert.equal(createAccountCalls(calls).length, 1);
});
test("concurrent accounts cannot acquire the same handle before PDS creation", async (t) => {
  const { accounts, calls } = await fixture(t);
  const results = await Promise.allSettled([
    accounts.create(alice),
    accounts.create({ ...alice, email: "other@example.com" }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.filter((r) => r.status === "rejected")[0].reason.status,
    409,
  );
  assert.equal(createAccountCalls(calls).length, 1);
});

test("pre-DID registration binds public recovery custody while matching requests still coalesce", async (t) => {
  const firstKey = (await Secp256k1Keypair.create()).did();
  const secondKey = (await Secp256k1Keypair.create()).did();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let firstAllocation = true;
  const { db, accounts, calls, recover, config } = await fixture(
    t,
    async ({ method }) => {
      if (
        method === "com.atproto.server.reserveSigningKey" &&
        firstAllocation
      ) {
        firstAllocation = false;
        entered.resolve();
        await release.promise;
        return { status: 503, body: { error: "Unavailable" } };
      }
    },
  );
  const original = { ...alice, recoveryKey: firstKey };
  const pending = accounts.create(original);
  const failed = assert.rejects(pending, { error: "Unavailable" });
  await entered.promise;
  assert.equal(
    (await accounts.storage.listByEmail(alice.email))[0] ?? null,
    null,
  );
  await assert.rejects(accounts.create({ ...alice, recoveryKey: secondKey }), {
    status: 409,
  });
  release.resolve();
  await failed;
  // After the process-local Map clears, durable admission still binds the public
  // key before any DID row exists. No proof/invite secret belongs in this intent.
  await assert.rejects(accounts.create({ ...alice, recoveryKey: secondKey }), {
    code: "OperationPending",
  });
  assert.equal(
    calls.filter(
      (call) => call.method === "com.atproto.server.reserveSigningKey",
    ).length,
    1,
  );
  assert.equal(
    (await accounts.storage.listByEmail(alice.email))[0] ?? null,
    null,
  );
  assert.ok(await accounts.ownership.pendingExternal(`email:${alice.email}`));
  const pendingAttempt = await accounts.ownership.pendingExternal(
    `email:${alice.email}`,
  );
  assert.deepEqual(await db.get("registration:intents", alice.email), {
    authorityOperationId: pendingAttempt.operationId,
    ...alice,
    recoveryKey: firstKey,
    rotationKeys: [
      firstKey,
      config.plcRecoveryKeyDid,
      accounts.plcSigner.publicKey(),
    ],
  });
  const selected = (await db.get("registration:intents", alice.email))
    .rotationKeys;
  config.plcRecoveryKeyDid = (await Secp256k1Keypair.create()).did();
  await recover(`email:${alice.email}`);
  const completed = await accounts.create(original);
  assert.equal(completed.recoveryKey, firstKey);
  assert.equal(completed.status, "active");
  assert.deepEqual(completed.genesisRotationKeys, selected);
  assert.equal(await db.get("registration:intents", alice.email), null);
});

test("unsigned pending genesis refuses a replacement hot signer before allocating again", async (t) => {
  let failAllocation = true;
  const directory = mkdtempSync(join(tmpdir(), "custody-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await fixture(
    t,
    ({ method }) => {
      if (method === "com.atproto.server.reserveSigningKey" && failAllocation) {
        failAllocation = false;
        return { status: 503, body: { error: "Unavailable" } };
      }
    },
    { path: join(directory, "authority.sqlite") },
  );
  await assert.rejects(f.accounts.create(alice), { error: "Unavailable" });
  await f.recover(`email:${alice.email}`);
  const replacement = await Secp256k1Keypair.create({ exportable: true });
  f.config.plcRotationKeyHex = Buffer.from(await replacement.export()).toString(
    "hex",
  );
  await f.reopen();
  await assert.rejects(f.accounts.create(alice), {
    error: "RequiredSignerUnavailable",
  });
  assert.equal(
    f.calls.filter(
      (call) => call.method === "com.atproto.server.reserveSigningKey",
    ).length,
    1,
  );
  assert.ok(await f.db.get("registration:intents", alice.email));
});

test("signed pending genesis resumes exact bytes after the hot signer changes", async (t) => {
  let failCreate = true;
  const directory = mkdtempSync(join(tmpdir(), "custody-signed-resume-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await fixture(
    t,
    ({ method }) => {
      if (method === "com.atproto.server.createAccount" && failCreate) {
        failCreate = false;
        return { status: 503, body: { error: "Unavailable" } };
      }
    },
    { path: join(directory, "authority.sqlite") },
  );
  await assert.rejects(f.accounts.create(alice), { error: "Unavailable" });
  const row = (await f.accounts.storage.listByEmail(alice.email))[0] ?? null;
  const original = structuredClone(row.op);
  await f.recover(row.did);
  const replacement = await Secp256k1Keypair.create({ exportable: true });
  f.config.plcRotationKeyHex = Buffer.from(await replacement.export()).toString(
    "hex",
  );
  await f.reopen();
  await f.accounts.create(alice);
  const calls = createAccountCalls(f.calls);
  assert.deepEqual(calls[1].body.plcOp, original);
  assert.equal(calls[1].body.did, row.did);
});

test("matching target description cannot reconcile a divergent registration PLC head", async (t) => {
  let lose = true;
  const { accounts, remote, plcHeads, recover } = await fixture(
    t,
    ({ method }) => {
      if (method === "com.atproto.server.createAccount" && lose) {
        lose = false;
        return { status: 503, body: { error: "Unavailable" } };
      }
    },
  );
  await assert.rejects(accounts.create(alice), { error: "Unavailable" });
  const pending = (await accounts.storage.listByEmail(alice.email))[0] ?? null;
  remote.set(pending.did, {
    did: pending.did,
    handle: pending.handle,
    active: true,
  });
  plcHeads.set(pending.did, {
    ...pending.op,
    alsoKnownAs: ["at://foreign.example.test"],
  });
  await recover(pending.did);
  await assert.rejects(accounts.create(alice), {
    code: "OperationRecoveryRequired",
  });
  const unchanged =
    (await accounts.storage.listByEmail(alice.email))[0] ?? null;
  assert.equal(unchanged.status, "provisioning");
  assert.equal(unchanged.did, pending.did);
  assert.deepEqual(unchanged.op, pending.op);
  assert.ok(await accounts.ownership.pendingExternal(pending.did));
});

// Local genesis computation cannot publish before the signed account row commits.
test("genesis failure before first insert has no publication; saved row replays exactly", async (t) => {
  const f = await fixture(t);
  const insert = f.db.insert.bind(f.db);
  let fail = true;
  f.db.insert = async (table, ...args) => {
    if (table === "accounts" && fail) {
      fail = false;
      throw new Error("Injected pre-insert crash boundary");
    }
    return insert(table, ...args);
  };
  await assert.rejects(f.accounts.create(alice), /pre-insert crash boundary/);
  assert.equal(
    (await f.accounts.storage.listByEmail(alice.email))[0] ?? null,
    null,
  );
  assertNothingPublished(f);
  assert.equal((await f.db.list("operations")).length, 0);
});

test("genesis authorization history commits before PDS dispatch without observed authority", async (t) => {
  let checked = false;
  const f = await fixture(t, async ({ method, body }) => {
    if (method !== "com.atproto.server.createAccount") return;
    const store = createCustodyInventoryStorage(f.db);
    const row = await f.accounts.get(body.did);
    const { sig: _signature, ...facts } = body.plcOp;
    const claim = f.accounts.ownership.currentClaim;
    assert.deepEqual(row.op, body.plcOp);
    assert.deepEqual(await store.getHistory(body.did), [
      {
        id: `${claim.operationId}:genesis`,
        did: body.did,
        cid: String(await cidForCbor(body.plcOp)),
        operation: facts,
        kind: "signed",
        operationId: claim.operationId,
        provenance: "entryway-authorized",
        at: row.createdAt,
      },
    ]);
    assert.equal(await store.getByDid(body.did), null);
    assert.equal(f.remote.size, 0);
    assert.equal(f.plcHeads.size, 0);
    checked = true;
  });
  await f.accounts.create(alice);
  assert.equal(checked, true);
});

test("genesis history failure rolls back the signed row, claims, DID admission and facts", async (t) => {
  const f = await fixture(t);
  const insert = f.db.insert.bind(f.db);
  let did;
  f.db.insert = async (table, values, ...args) => {
    if (table === "custody_history") {
      did = values.did;
      // Fail after immutable facts and DID binding have been written, proving
      // nested custody storage participates in the outer physical transaction.
      assert.ok(await f.accounts.get(did));
      assert.equal((await f.db.read("custody_operations")).length, 1);
      assert.ok(
        (await f.db.read("operation_admissions")).some(
          (admission) => admission.resource === did,
        ),
      );
      throw new Error("Injected genesis history failure");
    }
    return insert(table, values, ...args);
  };
  await assert.rejects(f.accounts.create(alice), /genesis history failure/);
  assert.ok(did);
  assert.equal(
    (await f.accounts.storage.listByEmail(alice.email))[0] ?? null,
    null,
  );
  for (const table of [
    "accounts",
    "email_claims",
    "handle_claims",
    "custody_operations",
    "custody_history",
    "migration_custody_inventory",
  ])
    assert.deepEqual(await f.db.read(table), [], table);
  assert.equal(
    (await f.db.read("operation_admissions")).some(
      (admission) => admission.resource === did,
    ),
    false,
  );
  assertNothingPublished(f);
});

test("crash after signed row commit reuses acknowledged repository key and saved public custody", async (t) => {
  const f = await fixture(t);
  const set = f.db.set.bind(f.db);
  let fail = true;
  f.db.set = async (namespace, ...args) => {
    if (namespace === "operations" && fail) {
      fail = false;
      throw new Error("Injected post-insert crash boundary");
    }
    return set(namespace, ...args);
  };
  await assert.rejects(f.accounts.create(alice), /post-insert crash boundary/);
  const saved = (await f.accounts.storage.listByEmail(alice.email))[0] ?? null;
  assert.ok(saved.op);
  const store = createCustodyInventoryStorage(f.db);
  const signedHistory = await store.getHistory(saved.did);
  assert.equal(signedHistory.length, 1);
  assert.equal(signedHistory[0].kind, "signed");
  assert.equal(signedHistory[0].cid, String(await cidForCbor(saved.op)));
  assert.equal(await store.getByDid(saved.did), null);
  assert.deepEqual(saved.op.rotationKeys, saved.genesisRotationKeys);
  assertNothingPublished(f);
  f.config.plcRecoveryKeyDid = (await Secp256k1Keypair.create()).did();
  await f.accounts.create(alice);
  const creates = createAccountCalls(f.calls);
  assert.equal(creates.length, 1);
  assert.deepEqual(
    (await store.getHistory(saved.did)).filter(
      (event) => event.kind === "signed",
    ),
    signedHistory,
  );
  assert.deepEqual(creates[0].body.plcOp, saved.op);
  assert.equal(creates[0].body.did, saved.did);
  assert.equal(
    f.calls.filter(
      (call) => call.method === "com.atproto.server.reserveSigningKey",
    ).length,
    1,
  );
});

const fixtureRegistryHost = {
  id: "pds1",
  url: "https://pds1.entryway.atmosbox.test",
  internalUrl: "https://pds1.internal",
  revision: 1,
};
const placementFixtureView = {
  async select() {
    return fixtureRegistryHost.id;
  },
  async resolve(hostId, revision = fixtureRegistryHost.revision) {
    if (
      hostId === fixtureRegistryHost.id &&
      revision === fixtureRegistryHost.revision
    )
      return fixtureRegistryHost;
  },
  async resolveAuthenticated(hostId, revision) {
    if (revision === fixtureRegistryHost.revision)
      return this.resolve(hostId, revision);
  },
  async read() {
    return undefined;
  },
};

test("placement refusal stops before repository key allocation", async (t) => {
  let steps;
  const placement = {
    ...placementFixtureView,
    async reserve(_claim, _purpose, _intent, targetSteps) {
      steps = targetSteps;
      return {
        id: "reservation",
        revision: 1,
        host_id: "pds1",
        public_target: fixtureRegistryHost.url,
        target: fixtureRegistryHost.internalUrl,
      };
    },
    async beginFirstDispatch() {
      return { kind: "refused" };
    },
    // The stub refuses before any row exists; the real settlement is covered
    // by the tests of a refused signup below.
    async settleRefused() {},
  };
  const f = await fixture(t, undefined, { placement });
  await assert.rejects(
    f.accounts.create({ ...alice, pdsSelection: "implicit" }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.deepEqual(steps, [
    "reserve-signing-key",
    "reserve-kem-key",
    "create-account",
  ]);
  assert.equal(
    f.calls.filter(
      (call) =>
        call.method === "com.atproto.server.reserveSigningKey" ||
        call.method === "com.atproto.server.reserveKemKey",
    ).length,
    0,
  );
  assertNothingPublished(f);
});

test("placement authorizes the first key allocation before target requests", async (t) => {
  const { createOperationOwnershipStore } =
    await import("../../../dist/src/database/drizzle/operation-ownership.js");
  let authorizations = 0;
  t.mock.method(https, "request", (url, options, respond) => {
    assert.equal(authorizations, 1);
    assert.equal(url.origin, fixtureRegistryHost.internalUrl);
    const request = new EventEmitter();
    let body;
    request.write = (chunk) => {
      body = chunk;
    };
    request.end = () => {
      void (async () => {
        const result = await fetch(url, { ...options, body });
        const response = Readable.fromWeb(result.body);
        response.statusCode = result.status;
        response.headers = Object.fromEntries(result.headers);
        respond(response);
      })().catch((error) => request.emit("error", error));
    };
    return request;
  });
  const f = await fixture(t, undefined, {
    registryVerifier: {
      targets: new Map([[fixtureRegistryHost.internalUrl, ["192.0.2.1"]]]),
      ca: Buffer.from("fixture CA"),
    },
    placementFactory: (db) => ({
      ...placementFixtureView,
      async read() {
        return authorizations
          ? {
              host_id: "pds1",
              public_target: fixtureRegistryHost.url,
              target: fixtureRegistryHost.internalUrl,
              revision: 1,
              state: "dispatched",
            }
          : undefined;
      },
      async reserve() {
        return {
          id: "reservation",
          revision: 1,
          host_id: "pds1",
          public_target: fixtureRegistryHost.url,
          target: fixtureRegistryHost.internalUrl,
        };
      },
      async beginFirstDispatch(claim, _reservationId, input) {
        authorizations++;
        return {
          kind: "dispatched",
          attempt: await createOperationOwnershipStore(db).beginExternal(
            claim,
            input,
          ),
        };
      },
    }),
  });
  const row = await f.accounts.create({ ...alice, pdsSelection: "explicit" });
  assert.equal(row.status, "active");
  assert.equal(authorizations, 1);
  assert.equal(
    f.calls.filter(
      (call) => call.method === "com.atproto.server.reserveSigningKey",
    ).length,
    1,
  );
  assert.equal(createAccountCalls(f.calls).length, 1);
});

/**
 * The product over a registry this helper seeds, with the real placement
 * wrapped by `wrap`, so a test can move a host between its reservation and
 * the first dispatch. `hosts` are fixture hosts; the first is `pds1`.
 */
async function seedingFixture(
  t,
  reply,
  hosts,
  wrap = (real) => real,
  { ownershipFactory } = {},
) {
  const verifier = {
    targets: new Map(
      hosts
        .flatMap((host) => [host.url, host.internalUrl ?? host.url])
        .map((value) => [new URL(value).origin, ["127.0.0.1"]]),
    ),
    ca: Buffer.from("fixture"),
  };
  let seeded;
  const f = await fixture(t, reply, {
    registryVerifier: verifier,
    // The fixture composes the accounts before this helper seeds, so the
    // wrapped placement is resolved at each call.
    ...(ownershipFactory ? { ownershipFactory } : {}),
    placementFactory: (db) =>
      new Proxy(
        {},
        {
          get:
            (_target, method) =>
            (...args) =>
              wrap(seeded.placement(db))[method](...args),
        },
      ),
  });
  seeded = await seedRegistry(f.db, hosts, { verifier });
  return { ...f, lifecycle: seeded.lifecycle };
}

const reserveKeyCalls = (f) =>
  f.calls.filter(
    (call) => call.method === "com.atproto.server.reserveSigningKey",
  ).length;

/** The refusal settled: the only operation is complete and not pending, and
 * no admission row and no intent remain. Returns that operation. */
async function assertSettled(f, email) {
  const operations = await f.db.read("authority_operations");
  assert.equal(operations.length, 1);
  assert.equal(operations[0].state, "complete");
  assert.equal(operations[0].pending, false);
  assert.equal((await f.db.read("operation_admissions")).length, 0);
  assert.equal(await f.db.get("registration:intents", email), null);
  assert.equal(await f.accounts.pendingRegistration(email), null);
  return operations[0];
}

test("a refused implicit registration leaves nothing pending and an explicit retry on another host succeeds", async (t) => {
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  const f = await seedingFixture(t, undefined, [
    host,
    {
      ...host,
      id: "pds2",
      url: "https://pds2.entryway.atmosbox.test/",
      internalUrl: "https://pds2.entryway.atmosbox.test/",
      did: "did:web:pds2.entryway.atmosbox.test",
    },
  ]);
  await f.lifecycle.transition("pds1", "drain", 1, 1, "drain-pds1");
  await assert.rejects(
    f.accounts.create({ ...alice, pdsSelection: "implicit" }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.equal((await f.db.read("pds_placement_reservations")).length, 0);
  assert.equal(
    (await assertSettled(f, alice.email)).phase,
    "placement-refused",
  );
  const row = await f.accounts.create({
    ...alice,
    pdsId: "pds2",
    pdsSelection: "explicit",
  });
  assert.equal(row.status, "active");
  assert.equal(row.pdsId, "pds2");
  assert.equal(createAccountCalls(f.calls).length, 1);
  assert.equal(reserveKeyCalls(f), 1);
});

test("reservation-time ineligibility settles the signup and the same input succeeds once the host is eligible", async (t) => {
  let eligible = false;
  let reserveCalls = 0;
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  const f = await seedingFixture(t, undefined, [host], (real) => ({
    ...real,
    async reserve(...args) {
      reserveCalls++;
      if (!eligible) throw new Error("PdsLifecycleIneligible");
      return real.reserve(...args);
    },
  }));
  const input = { ...alice, pdsSelection: "implicit" };
  await assert.rejects(f.accounts.create(input), {
    error: "PdsLifecycleIneligible",
  });
  assert.equal(
    (await assertSettled(f, alice.email)).phase,
    "placement-refused",
  );
  assert.equal((await f.db.read("pds_placement_reservations")).length, 0);
  assert.equal(reserveKeyCalls(f), 0);
  eligible = true;
  const row = await f.accounts.create(input);
  assert.equal(row.status, "active");
  assert.equal(reserveCalls, 2);
  assert.equal(reserveKeyCalls(f), 1);
});

test("a first-dispatch refusal releases the reservation and settles the signup", async (t) => {
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  // The host drains after the reservation and before the first dispatch.
  const f = await seedingFixture(t, undefined, [host], (real) => ({
    ...real,
    async reserve(...args) {
      const reservation = await real.reserve(...args);
      await f.lifecycle.transition("pds1", "drain", 1, 1, "drain-pds1");
      return reservation;
    },
  }));
  await assert.rejects(
    f.accounts.create({ ...alice, pdsSelection: "implicit" }),
    { error: "PdsLifecycleIneligible" },
  );
  const [reservation] = await f.db.read("pds_placement_reservations");
  assert.equal(reservation.state, "released");
  assert.equal(reservation.first_attempt_id, null);
  const operation = await assertSettled(f, alice.email);
  assert.equal(operation.phase, "placement-refused");
  assert.equal(operation.id, reservation.operation_id);
  assert.equal((await f.db.read("external_operation_attempts")).length, 0);
  assert.equal(reserveKeyCalls(f), 0);
  assertNothingPublished(f);
});

test("reconciliation settles a refusal saved before it settled itself, without a request", async (t) => {
  const { createOperationOwnershipStore } =
    await import("../../../dist/src/database/drizzle/operation-ownership.js");
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  const f = await seedingFixture(t, undefined, [host]);
  // The shape the refusal saved before: a pending operation with its
  // admission, and an intent marked as refused.
  const request = {
    email: alice.email,
    handle: alice.handle,
    pdsId: alice.pdsId,
    pdsSelection: "implicit",
    recoveryKey: null,
  };
  const { requestDigest } =
    await import("../../../dist/src/accounts/operation-ownership.js");
  const store = createOperationOwnershipStore(f.db);
  const claim = await store.acquire({
    resource: `email:${alice.email}`,
    kind: "create",
    requestDigest: requestDigest(request),
    workerId: "saved-before",
    leaseMs: 60_000,
  });
  await store.checkpoint(claim, {
    phase: "placement-refused",
    expected: null,
    pending: true,
  });
  await store.release(claim, "PdsLifecycleIneligible");
  await f.db.set("registration:intents", alice.email, {
    authorityOperationId: claim.operationId,
    ...request,
    rotationKeys: [],
    placementRefused: true,
  });
  const results = await f.accounts.reconcileRegistrations();
  assert.equal(results.length, 1);
  assert.equal(results[0].error, "PdsLifecycleIneligible");
  const operations = await f.db.read("authority_operations");
  assert.equal(operations.length, 1);
  assert.equal(operations[0].id, claim.operationId);
  assert.equal(operations[0].state, "complete");
  assert.equal(operations[0].pending, false);
  assert.equal((await f.db.read("operation_admissions")).length, 0);
  assert.equal(await f.db.get("registration:intents", alice.email), null);
  assert.equal(await f.accounts.pendingRegistration(alice.email), null);
  assert.equal(reserveKeyCalls(f), 0);
  assertNothingPublished(f);
});

test("a refusal interrupted before its owner's release is taken over by the next signup on that email", async (t) => {
  const { assertNoPdsHostReferences } =
    await import("../../../dist/src/database/drizzle/pds-registry-enrollment-guard.js");
  const { createOperationOwnership } =
    await import("../../../dist/src/accounts/operation-ownership.js");
  const host = {
    id: "pds1",
    url: "https://pds1.entryway.atmosbox.test/",
    internalUrl: "https://pds1.entryway.atmosbox.test/",
    did: "did:web:pds1.entryway.atmosbox.test",
    adminPassword: "test-admin",
  };
  let eligible = false;
  let dropped = false;
  const f = await seedingFixture(
    t,
    undefined,
    [host],
    (real) => ({
      ...real,
      async reserve(...args) {
        if (!eligible) throw new Error("PdsLifecycleIneligible");
        return real.reserve(...args);
      },
    }),
    {
      // The owner's release after the refusal fails and is dropped, as it is
      // when a lease was lost: the refusal is committed, the operation is not
      // completed.
      ownershipFactory: (db) => {
        const store = createOperationOwnershipStore(db);
        return createOperationOwnership({
          store: {
            ...store,
            async release(...args) {
              if (!dropped) {
                dropped = true;
                throw new Error("Simulated lost lease");
              }
              return store.release(...args);
            },
          },
        });
      },
    },
  );
  await assert.rejects(f.accounts.create(alice), {
    error: "PdsLifecycleIneligible",
  });
  assert.equal(dropped, true);
  assert.equal(await f.db.get("registration:intents", alice.email), null);
  // What is left: running, not pending, admitted, and nothing else saved.
  const [left] = await f.db.read("authority_operations");
  assert.equal(left.state, "running");
  assert.equal(left.pending, false);
  assert.equal(left.phase, "placement-refused");
  assert.equal((await f.db.read("operation_admissions")).length, 1);
  await assert.rejects(
    f.db.transact(() => assertNoPdsHostReferences(f.db, "pds1")),
    /PdsEnrollmentReferencesUnmapped/,
  );
  // The lease still holds: the new signup waits.
  await assert.rejects(f.accounts.create(alice), {
    error: "OperationPending",
  });
  await f.db.update(
    "authority_operations",
    { lease_expires_at: 1 },
    eq(f.db.tables.authority_operations.id, left.id),
  );
  eligible = true;
  const row = await f.accounts.create({ ...alice, pdsSelection: "implicit" });
  assert.equal(row.status, "active");
  const operations = await f.db.read("authority_operations");
  assert.equal(operations.length, 2);
  assert.equal(
    operations.find((operation) => operation.id === left.id)?.state,
    "complete",
  );
  assert.equal(operations.filter((operation) => operation.pending).length, 0);
  assert.equal((await f.db.read("operation_admissions")).length, 0);
  // The account's own host is referenced again; nothing is unmapped.
  await assert.rejects(
    f.db.transact(() => assertNoPdsHostReferences(f.db, "pds1")),
    /PdsEnrollmentReferencesExist/,
  );
});

test("registration reserves genesis atproto_kem, omits only on absent route, and fails closed", async (t) => {
  const kem = await P256Keypair.create();
  const replyKem =
    (reply) =>
    ({ method }) =>
      method === "com.atproto.server.reserveKemKey" ? reply : undefined;
  const fOk = await fixture(t, replyKem({ body: { kemKey: kem.did() } }));
  const row = await fOk.accounts.create(alice);
  assert.equal(
    createAccountCalls(fOk.calls)[0].body.plcOp.verificationMethods.atproto_kem,
    kem.did(),
  );
  const ref = await fOk.db.get("registration:host-references", row.did);
  assert.equal(ref.signedGenesis.verificationMethods.atproto_kem, kem.did());
  const [custody] = await fOk.db.read("custody_operations");
  assert.equal(
    JSON.parse(custody.operation).verificationMethods.atproto_kem,
    kem.did(),
  );
  const okAttempt = (await fOk.db.read("external_operation_attempts")).find(
    (a) => a.step === "reserve-kem-key",
  );
  assert.equal(okAttempt?.state, "acknowledged");
  assert.deepEqual(JSON.parse(okAttempt.result), { kemKey: kem.did() });

  for (const reply of [
    { status: 501, body: { error: "NotImplemented" } },
    { status: 404, body: { error: "NotFound" } },
    { status: 400, body: { error: "MethodNotImplemented" } },
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: "No service configured for com.atproto.server.reserveKemKey",
      },
    },
  ]) {
    const f = await fixture(t, replyKem(reply));
    const created = await f.accounts.create(alice);
    const createdRef = await f.db.get(
      "registration:host-references",
      created.did,
    );
    assert.equal(
      "atproto_kem" in createdRef.signedGenesis.verificationMethods,
      false,
    );
    const attempt = (await f.db.read("external_operation_attempts")).find(
      (a) => a.step === "reserve-kem-key",
    );
    assert.deepEqual(JSON.parse(attempt.result), { kemKey: null });
  }
  for (const reply of [
    { status: 401, body: { error: "AuthRequired" } },
    { status: 500, body: { error: "InternalServerError" } },
    { status: 400, body: { error: "InvalidRequest", message: "Other" } },
    { status: 200, body: {} },
    { status: 200, body: { kemKey: null } },
    { status: 200, body: { kemKey: "not-a-key" } },
  ]) {
    const f = await fixture(t, replyKem(reply));
    await assert.rejects(f.accounts.create(alice));
    assertNothingPublished(f);
    assert.equal((await f.db.read("custody_operations")).length, 0);
  }
});

test("reserve-kem-key lost response replays safely and create-account recovery does not re-reserve", async (t) => {
  const [firstKem, secondKem] = await Promise.all([
    P256Keypair.create(),
    P256Keypair.create(),
  ]);
  let failKem = true;
  const f1 = await fixture(t, ({ method }) => {
    if (method !== "com.atproto.server.reserveKemKey") return;
    if (failKem) {
      failKem = false;
      return { status: 503, body: { error: "Unavailable" } };
    }
    return { body: { kemKey: secondKem.did() } };
  });
  await assert.rejects(f1.accounts.create(alice), { error: "Unavailable" });
  await assert.rejects(f1.accounts.create(alice), {
    error: "OperationRecoveryRequired",
  });
  await f1.recover(`email:${alice.email}`);
  const recovered = await f1.accounts.create(alice);
  const recoveredRef = await f1.db.get(
    "registration:host-references",
    recovered.did,
  );
  assert.equal(
    recoveredRef.signedGenesis.verificationMethods.atproto_kem,
    secondKem.did(),
  );

  let failCreate = true;
  const f2 = await fixture(t, ({ method }) => {
    if (method === "com.atproto.server.reserveKemKey")
      return { body: { kemKey: firstKem.did() } };
    if (method === "com.atproto.server.createAccount" && failCreate) {
      failCreate = false;
      return { status: 503, body: { error: "Unavailable" } };
    }
  });
  await assert.rejects(f2.accounts.create(alice), { error: "Unavailable" });
  const [pending] = await f2.accounts.storage.listByEmail(alice.email);
  await f2.recover(pending.did);
  const completed = await f2.accounts.create(alice);
  const completedRef = await f2.db.get(
    "registration:host-references",
    completed.did,
  );
  assert.deepEqual(completedRef.signedGenesis, pending.op);
  assert.equal(
    f2.calls.filter((c) => c.method === "com.atproto.server.reserveKemKey")
      .length,
    1,
  );
});

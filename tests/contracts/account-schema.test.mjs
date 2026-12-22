import {
  query,
  verifiedUser,
  browserSession,
  failureTrigger,
  removeFailureTrigger,
  hasFailure,
} from "../support/database-fixture.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import {
  createOperationOwnership,
  requestDigest,
  signingKeyResult,
} from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import {
  placementClaimVerifier,
  seedRegistry,
  withPlacedAccountWrite,
} from "../support/registry-fixture.mjs";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createAccountAccess } from "../../dist/src/accounts/account-access.mjs";
import { createMigrationStartTransactor } from "../../dist/src/database/drizzle/migration-workflow.js";
import { ExternalMigrationService } from "../../dist/src/features/external-migration/import-account.js";

const pds = [
  {
    id: "pds1",
    did: "did:web:pds1.atmosbox.test",
    url: "https://pds1.atmosbox.test/",
  },
];
const alice = {
  did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  email: "alice@example.test",
  handle: "alice.entryway.atmosbox.test",
  pdsId: "pds1",
  pdsUrl: pds[0].url,
  status: "active",
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "account-schema-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "account-authority.sqlite") };
}

// Registry setup precedes every product row. Reopened/restored databases keep
// the existing authority; read-only storage does not need decrypted credentials.
async function openRegistryDatabase(path, options) {
  return openDatabase(await testDatabaseConfiguration(path, options));
}
async function registryStorage(db) {
  const seeded = await seedRegistry(db, pds);
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "account-schema-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ports = { db, placement, ownership };
  const offer = await placement.offer(pds[0].id);
  alice.pdsRevision = offer.revision;
  const intents = new Map();
  const intent = (input) =>
    intents.get(input.did) ?? {
      kind: "external-migration",
      request: {
        workflowId: input.workflowId,
        targetPdsUrl: input.targetPdsUrl ?? input.pdsUrl,
      },
    };
  // Storage-only import contracts retain the real external operation and tuple.
  // The target marker below is not evidence of an external-workflow journey.
  return {
    ...storage,
    raw: storage,
    ports,
    seeded,
    insertAccount: (row) =>
      withPlacedAccountWrite(ports, row, (placed) =>
        storage.insertAccount({ ...row, ...placed }),
      ),
    reserveExternalMigration: (input) =>
      ownership.run(input.did, intent(input), () =>
        db.transact(async () => {
          const saved = await placement.reserve(
            ownership.currentClaim,
            "external-migration",
            requestDigest(intent(input).request),
            ["external-target-key"],
            input.targetPdsId,
          );
          await storage.reserveExternalMigration({
            ...input,
            targetPdsRevision: saved.revision,
          });
          intents.set(input.did, intent(input));
          await ownership.checkpoint("owner-confirmed", {
            workflowId: input.workflowId,
          });
        }),
      ),
    finalizeImportedAccount: (input) =>
      ownership.run(input.did, intent(input), async () => {
        const saved = await placement.read(ownership.currentClaim);
        await ownership.dispatch(
          {
            step: "external-target-key",
            target: saved.public_target,
            method: "com.atproto.server.reserveSigningKey",
            intent: { did: input.did },
            authorizeFirst: (claim, descriptor) =>
              placement.beginFirstDispatch(claim, saved.id, descriptor),
          },
          {
            ...signingKeyResult,
            send: async () => ({
              signingKey: "did:key:zQ3sh" + "c".repeat(44),
            }),
            observe: async () => ({ state: "replay-safe" }),
          },
        );
        return storage.finalizeImportedAccount({
          ...input,
          pdsRevision: saved.revision,
        });
      }),
  };
}

async function foreignKeyTables(db, table) {
  if (db.backend === "sqlite")
    return (await query(db, `PRAGMA foreign_key_list(${table})`)).map(
      (row) => row.table,
    );
  const rows = await query(
    db,
    "SELECT ccu.table_name AS target FROM information_schema.table_constraints tc JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name=tc.constraint_name AND ccu.constraint_schema=tc.constraint_schema WHERE tc.constraint_type='FOREIGN KEY' AND tc.table_schema=current_schema() AND tc.table_name=?",
    [table],
  );
  return rows.map((row) => row.target);
}

test("fresh account schema has versioned DID foreign keys and rejects future versions", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path, { fresh: true });
  assert.equal(db.schema.version, 1);
  for (const table of [
    "handle_claims",
    "email_claims",
    "account_bindings",
    "backup_emails",
  ])
    assert.ok((await foreignKeyTables(db, table)).includes("accounts"), table);
  await query(db, "UPDATE schema_identity SET version=999", [], "run");
  await db.close();
  await assert.rejects(openRegistryDatabase(path), { code: "SchemaConflict" });
});

test("registry account storage rejects absent placement authority and mismatched host tuples", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  t.after(() => db.close());
  const seeded = await seedRegistry(db, pds);
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "account-schema-guard",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  alice.pdsRevision = (await placement.offer(pds[0].id)).revision;
  await verifiedUser(db, "owner", alice.email);
  const now = Date.now();
  await browserSession(db, "session", "owner", now, now + 600_000);
  for (const targetPdsRevision of [undefined, 0, alice.pdsRevision + 1]) {
    await assert.rejects(
      storage.reserveExternalMigration({
        workflowId: "unadmitted-target",
        did: alice.did,
        handle: alice.handle,
        userId: "owner",
        sessionId: "session",
        targetPdsId: alice.pdsId,
        targetPdsUrl: alice.pdsUrl,
        targetPdsRevision,
      }),
      { code: "InvalidAccount" },
    );
  }
  assert.deepEqual(await db.read("migration_reservations"), []);
  await assert.rejects(storage.insertAccount(alice), {
    code: "InvalidAccount",
  });
  for (const changes of [
    { pdsId: "absent-from-registry" },
    { pdsUrl: "https://different.example.test/" },
    { pdsRevision: undefined },
    {
      pdsRevision:
        (await seeded.registry.readHost(pds[0].id)).activeRevision + 1,
    },
  ]) {
    await assert.rejects(
      withPlacedAccountWrite({ db, placement, ownership }, alice, () =>
        storage.insertAccount({ ...alice, ...changes }),
      ),
      { code: "InvalidAccount" },
    );
  }
  for (const table of [
    "accounts",
    "handle_claims",
    "email_claims",
    "account_bindings",
  ])
    assert.deepEqual(await db.read(table), []);
  assert.equal(await ownership.pendingExternal(`account:${alice.did}`), null);
});

test("reopening the database preserves account ownership, claims and stored dates", async (t) => {
  const { path } = await fixture(t);
  const initial = await openRegistryDatabase(path);
  const expiresAt = new Date("2030-01-02T03:04:05.000Z");
  try {
    await (await registryStorage(initial)).insertAccount(alice);
    await verifiedUser(initial, "verified-user", alice.email);
    await query(
      initial,
      "INSERT INTO account_bindings VALUES (?,?)",
      [alice.did, "verified-user"],
      "run",
    );
    await initial.set("oauth:fixture", "session", { nested: [{ expiresAt }] });
  } finally {
    await initial.close();
  }
  const db = await openRegistryDatabase(path);
  try {
    const storage = createAccountStorage(db, async () => false);
    assert.deepEqual(await storage.getByDid(alice.did), alice);
    assert.equal(
      (await storage.getVerifiedBinding(alice.did))?.userId,
      "verified-user",
    );
    assert.equal((await storage.getEmailClaim(alice.email))?.did, alice.did);
    assert.equal(await storage.getHandleClaim(alice.handle), alice.did);
    assert.deepEqual(await db.get("oauth:fixture", "session"), {
      nested: [{ expiresAt }],
    });
    for (const table of [
      "handle_claims",
      "email_claims",
      "account_bindings",
      "backup_emails",
    ]) {
      assert.ok(
        (await foreignKeyTables(db, table)).includes("accounts"),
        table,
      );
    }
    await assert.rejects(
      async () =>
        await query(
          db,
          "INSERT INTO email_claims VALUES (?,?,?)",
          ["orphan@example.test", "did:plc:missing", "backup"],
          "run",
        ),
      hasFailure("foreign key"),
    );
  } finally {
    await db.close();
  }
});

test("bound-account lookup returns only accounts with an established user binding", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    await storage.insertAccount(alice);
    await verifiedUser(db, "verified-owner", alice.email);

    assert.deepEqual(await storage.listBoundAccounts("verified-owner"), []);
    await storage.bindVerifiedIdentity({
      did: alice.did,
      email: alice.email,
      userId: "verified-owner",
    });
    assert.deepEqual(await storage.listBoundAccounts("verified-owner"), [
      alice,
    ]);
    assert.deepEqual(await storage.listBoundAccounts("unrelated-user"), []);
  } finally {
    await db.close();
  }
});

test("one verified owner can bind multiple DID accounts with the same primary email", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    const second = {
      ...alice,
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      handle: "second.entryway.atmosbox.test",
    };
    await verifiedUser(db, "shared-owner", alice.email);
    await storage.insertAccount(alice);
    await storage.bindVerifiedIdentity({
      did: alice.did,
      email: alice.email,
      userId: "shared-owner",
    });
    await storage.insertAccount(second);
    await storage.bindVerifiedIdentity({
      did: second.did,
      email: second.email,
      userId: "shared-owner",
    });

    assert.deepEqual(await storage.listByEmail(alice.email), [alice, second]);
    assert.deepEqual(await storage.listEmailClaims(alice.email), [
      { did: alice.did, purpose: "primary" },
      { did: second.did, purpose: "primary" },
    ]);
    assert.deepEqual(await storage.listBoundAccounts("shared-owner"), [
      alice,
      second,
    ]);
    await assert.rejects(storage.getEmailClaim(alice.email), {
      code: "AccountSelectionRequired",
    });
    const access = createAccountAccess(storage);
    const identity = {
      userId: "shared-owner",
      email: alice.email,
      emailVerified: true,
    };
    assert.deepEqual(await access.resolveBoundAccounts(identity), {
      kind: "selection-required",
      accounts: [
        { did: alice.did, handle: alice.handle, status: alice.status },
        { did: second.did, handle: second.handle, status: second.status },
      ],
    });
    assert.equal(
      (await access.requireBoundAccount(identity, second.did)).did,
      second.did,
    );
    await assert.rejects(
      access.requireBoundAccount(identity, "did:plc:cccccccccccccccccccccccc"),
      { code: "AccountMismatch" },
    );
    await assert.rejects(
      access.requireBoundAccount(
        { ...identity, userId: "unrelated-user" },
        second.did,
      ),
      { code: "AccountMismatch" },
    );
    await assert.rejects(
      storage.bindVerifiedIdentity({
        did: second.did,
        email: second.email,
        userId: "unrelated-user",
      }),
      { code: "AccountMismatch" },
    );
    assert.equal(
      (await storage.getVerifiedBinding(second.did)).userId,
      "shared-owner",
    );
  } finally {
    await db.close();
  }
});

test("email-claim writes serialize primary sharing against exclusive claims", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    await storage.insertAccount(alice);
    const second = {
      ...alice,
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      email: "second@example.test",
      handle: "second.entryway.atmosbox.test",
    };
    const third = {
      ...alice,
      did: "did:plc:cccccccccccccccccccccccc",
      email: "third@example.test",
      handle: "third.entryway.atmosbox.test",
    };
    await storage.insertAccount(second);
    await storage.insertAccount(third);

    await Promise.all([
      storage.reserveEmail("shared@example.test", alice.did, "primary"),
      storage.reserveEmail("shared@example.test", second.did, "primary"),
    ]);
    await storage.reserveEmail("shared@example.test", third.did, "pending");
    const sharedClaims = await storage.listEmailClaims("shared@example.test");
    assert.equal(sharedClaims.length, 3);
    assert.ok(
      sharedClaims.some(
        (claim) => claim.did === third.did && claim.purpose === "pending",
      ),
    );
    assert.ok(
      sharedClaims
        .filter((claim) => claim.purpose === "primary")
        .every(({ did }) => [alice.did, second.did].includes(did)),
    );

    const competing = await Promise.allSettled([
      storage.reserveEmail("exclusive@example.test", alice.did, "backup"),
      storage.reserveEmail("exclusive@example.test", second.did, "primary"),
    ]);
    assert.equal(
      competing.filter(({ status }) => status === "fulfilled").length,
      1,
    );
    assert.equal(
      competing.find(({ status }) => status === "rejected")?.reason.code,
      "EmailNotAvailable",
    );
    assert.equal(
      (await storage.listEmailClaims("exclusive@example.test")).length,
      1,
    );

    const competingPending = await Promise.allSettled([
      storage.reserveEmail(
        "pending-exclusive@example.test",
        alice.did,
        "pending",
      ),
      storage.reserveEmail(
        "pending-exclusive@example.test",
        second.did,
        "pending",
      ),
    ]);
    assert.equal(
      competingPending.filter(({ status }) => status === "fulfilled").length,
      1,
    );
    assert.equal(
      competingPending.find(({ status }) => status === "rejected")?.reason.code,
      "EmailNotAvailable",
    );
    assert.equal(
      (await storage.listEmailClaims("pending-exclusive@example.test")).length,
      1,
    );

    const competingBackupPending = await Promise.allSettled([
      storage.reserveEmail("backup-pending@example.test", alice.did, "backup"),
      storage.reserveEmail(
        "backup-pending@example.test",
        second.did,
        "pending",
      ),
    ]);
    assert.equal(
      competingBackupPending.filter(({ status }) => status === "fulfilled")
        .length,
      1,
    );
    assert.equal(
      competingBackupPending.find(({ status }) => status === "rejected")?.reason
        .code,
      "EmailNotAvailable",
    );
    assert.equal(
      (await storage.listEmailClaims("backup-pending@example.test")).length,
      1,
    );
  } finally {
    await db.close();
  }
});

test("authorized migration can share an email with an unbound DID and roll back its own binding", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    const ownerId = "migration-owner";
    const now = Date.now();
    const incoming = {
      workflowId: "shared-email-import",
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      handle: "second.entryway.atmosbox.test",
      userId: ownerId,
      sessionId: "migration-session",
      targetPdsId: "pds1",
      targetPdsUrl: pds[0].url,
    };
    await storage.insertAccount(alice);
    await verifiedUser(db, ownerId, alice.email);
    await browserSession(db, incoming.sessionId, ownerId, now, now + 600_000);
    const sourcePlcHead = "bafyreih" + "a".repeat(52);
    const migration = new ExternalMigrationService({
      ownership: storage.ports.ownership,
      placement: storage.ports.placement,
      transact: (operation) => db.transact(operation),
      workflows: {
        getActiveByDid: async () => null,
        getById: async () => null,
      },
      start: {
        createReservedWorkflow: async ({ reservation }) =>
          storage.raw.reserveExternalMigration(reservation),
      },
      snapshots: {},
      accounts: storage,
      source: { observePlcHead: async () => sourcePlcHead },
      target: {},
      sourceHandoffSigner: {},
      plcRotationSigner: {},
      audit: () => {},
      custody: {},
      oauthIssuerKey: {},
    });
    const started = await migration.start({
      workflowId: incoming.workflowId,
      did: incoming.did,
      ownerUserId: ownerId,
      ownerSessionId: incoming.sessionId,
      sourceEmail: "source@example.test",
      handle: incoming.handle,
      sourcePdsUrl: "https://source.example.test",
      targetPdsId: incoming.targetPdsId,
      targetPdsUrl: incoming.targetPdsUrl,
      authority: {
        sourceRecoveryKey: "did:key:zQ3sh" + "a".repeat(44),
        rotationAuthorityKey: "did:key:zQ3sh" + "b".repeat(44),
        sourceRepositoryKey: "did:key:zQ3sh" + "c".repeat(44),
        sourcePlcHead,
      },
    });
    assert.equal(started.ownerEmail, alice.email);
    const ordinarySignup = {
      ...alice,
      did: "did:plc:cccccccccccccccccccccccc",
      email: alice.email,
      handle: "third.entryway.atmosbox.test",
    };
    await assert.rejects(storage.insertAccount(ordinarySignup), {
      code: "EmailNotAvailable",
    });
    assert.equal(await storage.getByDid(ordinarySignup.did), null);
    await failureTrigger(
      db,
      "reject_import_binding",
      "account_bindings",
      "synthetic binding failure",
    );
    await assert.rejects(
      storage.finalizeImportedAccount({
        workflowId: incoming.workflowId,
        did: incoming.did,
        userId: ownerId,
        email: alice.email,
        handle: incoming.handle,
        pdsId: incoming.targetPdsId,
        pdsUrl: incoming.targetPdsUrl,
      }),
      hasFailure("synthetic binding failure"),
    );
    assert.equal(await storage.getByDid(incoming.did), null);
    assert.equal(await storage.getVerifiedBinding(alice.did), null);
    assert.deepEqual(await storage.getExternalReservationByEmail(alice.email), {
      did: incoming.did,
      userId: ownerId,
    });
    await removeFailureTrigger(db, "reject_import_binding", "account_bindings");

    const imported = await storage.finalizeImportedAccount({
      workflowId: incoming.workflowId,
      did: incoming.did,
      userId: ownerId,
      email: alice.email,
      handle: incoming.handle,
      pdsId: incoming.targetPdsId,
      pdsUrl: incoming.targetPdsUrl,
    });
    assert.equal(imported.status, "provisioning");
    assert.equal(
      imported.pdsRevision,
      (await storage.seeded.registry.readHost(imported.pdsId)).activeRevision,
    );
    assert.equal(await storage.getVerifiedBinding(alice.did), null);
    assert.equal(
      (await storage.getVerifiedBinding(incoming.did)).userId,
      ownerId,
    );
    assert.deepEqual(await storage.listByEmail(alice.email), [alice, imported]);
  } finally {
    await db.close();
  }
});

test("account and claims roll back on unique collision", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    await storage.insertAccount(alice);
    const second = {
      ...alice,
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      email: "bob@example.test",
    };
    await assert.rejects(storage.insertAccount(second), {
      code: "IdentityConflict",
    });
    assert.equal(await storage.getByDid(second.did), null);
    assert.equal(await storage.getEmailClaim(second.email), null);
    assert.equal((await storage.getByDid(alice.did)).handle, alice.handle);
  } finally {
    await db.close();
  }
});

test(
  "SQLite disposable file backup restores authority",
  {
    skip:
      process.env.CONTRACT_DATABASE_BACKEND === "postgresql"
        ? "SQLite file backup; PostgreSQL dump/restore is a separate application profile"
        : false,
  },
  async (t) => {
    const { path, dir } = fixture(t),
      db = await openRegistryDatabase(path);
    try {
      await (await registryStorage(db)).insertAccount(alice);
      await query(db, "VACUUM INTO ?", [join(dir, "backup.sqlite")], "run");
      const restored = await openRegistryDatabase(join(dir, "backup.sqlite"));
      try {
        const reader = createAccountStorage(restored, [], async () => false);
        assert.equal((await reader.getByDid(alice.did)).email, alice.email);
        assert.equal(await reader.getHandleClaim(alice.handle), alice.did);
        assert.equal(restored.schema.version, 1);
      } finally {
        await restored.close();
      }
    } finally {
      await db.close();
    }
  },
);

test("synthetic imported DID binds only a recent verified owner then activates after placement", async (t) => {
  const { path } = await fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    await verifiedUser(db, "owner", alice.email);
    await verifiedUser(db, "wrong", "wrong@example.test");
    assert.equal(
      await storage.isVerifiedUserEmail({
        userId: "owner",
        email: "ALICE@example.test",
      }),
      true,
    );
    assert.equal(
      await storage.isVerifiedUserEmail({
        userId: "wrong",
        email: alice.email,
      }),
      false,
    );
    await query(
      db,
      'UPDATE "user" SET "emailVerified"=FALSE WHERE id=?',
      ["owner"],
      "run",
    );
    assert.equal(
      await storage.isVerifiedUserEmail({
        userId: "owner",
        email: alice.email,
      }),
      false,
    );
    await query(
      db,
      'UPDATE "user" SET "emailVerified"=TRUE WHERE id=?',
      ["owner"],
      "run",
    );
    const now = Date.now();
    await browserSession(db, "current", "owner", now, now + 600_000);
    await browserSession(db, "expired", "owner", now - 700_000, now - 1);
    await browserSession(
      db,
      "iso-current",
      "owner",
      new Date(now - 1_000).toISOString(),
      new Date(now + 600_000).toISOString(),
    );
    await browserSession(
      db,
      "iso-stale",
      "owner",
      new Date(now - 700_000).toISOString(),
      new Date(now + 600_000).toISOString(),
    );
    await browserSession(
      db,
      "iso-future",
      "owner",
      new Date(now + 60_000).toISOString(),
      new Date(now + 600_000).toISOString(),
    );
    await browserSession(
      db,
      "iso-expired",
      "owner",
      new Date(now - 1_000).toISOString(),
      new Date(now - 1).toISOString(),
    );
    await assert.rejects(
      browserSession(
        db,
        "iso-invalid",
        "owner",
        "invalid",
        new Date(now + 600_000).toISOString(),
      ),
    );
    assert.equal(
      await storage.getVerifiedOwner({ userId: "owner", sessionId: "expired" }),
      null,
    );
    assert.equal(
      await storage.getVerifiedOwner({ userId: "wrong", sessionId: "current" }),
      null,
    );
    assert.equal(
      (
        await storage.getVerifiedOwner({
          userId: "owner",
          sessionId: "iso-current",
        })
      )?.userId,
      "owner",
    );
    for (const sessionId of [
      "iso-stale",
      "iso-future",
      "iso-expired",
      "iso-invalid",
    ])
      assert.equal(
        await storage.getVerifiedOwner({ userId: "owner", sessionId }),
        null,
      );
    const reservation = {
      workflowId: "synthetic-import",
      did: alice.did,
      handle: alice.handle,
      userId: "owner",
      sessionId: "current",
      targetPdsId: "pds1",
      targetPdsUrl: pds[0].url,
    };
    await assert.rejects(
      async () =>
        await storage.reserveExternalMigration({
          ...reservation,
          sessionId: "expired",
        }),
      (error) => error.code === "AccountMismatch",
    );
    const hosted = {
      ...alice,
      did: "did:plc:dddddddddddddddddddddddd",
      email: alice.email,
      handle: "owner.entryway.atmosbox.test",
    };
    await storage.insertAccount(hosted);
    await storage.bindVerifiedIdentity({
      did: hosted.did,
      email: hosted.email,
      userId: "owner",
    });
    const siblingBefore = await storage.getByDid(hosted.did);
    const siblingBindingBefore = await storage.getVerifiedBinding(hosted.did);
    assert.deepEqual(siblingBindingBefore, {
      did: hosted.did,
      userId: "owner",
      email: alice.email,
    });

    await storage.reserveExternalMigration(reservation);
    assert.deepEqual(await storage.getByDid(hosted.did), siblingBefore);
    assert.deepEqual(
      await storage.getVerifiedBinding(hosted.did),
      siblingBindingBefore,
    );
    assert.equal(await storage.getByDid(alice.did), null);
    assert.equal(await storage.getVerifiedBinding(alice.did), null);
    assert.deepEqual(
      (await storage.listByEmail(alice.email)).map(({ did }) => did),
      [hosted.did],
    );
    assert.deepEqual(await storage.getExternalReservationByEmail(alice.email), {
      did: alice.did,
      userId: "owner",
    });
    await storage.reserveExternalMigration(reservation);
    await assert.rejects(
      async () =>
        await storage.insertAccount({
          ...alice,
          did: "did:plc:eeeeeeeeeeeeeeeeeeeeeeee",
          email: "other@example.test",
        }),
      (error) => error.code === "HandleNotAvailable",
    );
    await assert.rejects(
      async () =>
        await storage.reserveExternalMigration({
          ...reservation,
          targetPdsUrl: "https://other.test",
        }),
      (error) => error.code === "InvalidAccount",
    );
    await assert.rejects(
      async () =>
        await storage.reserveExternalMigration({
          ...reservation,
          handle: "changed.entryway.atmosbox.test",
        }),
      (error) => error.code === "IdentityConflict",
    );
    await assert.rejects(
      async () =>
        await storage.reserveExternalMigration({
          ...reservation,
          did: "did:plc:cccccccccccccccccccccccc",
        }),
      (error) => error.code === "IdentityConflict",
    );
    await assert.rejects(
      async () =>
        await storage.finalizeImportedAccount({
          workflowId: reservation.workflowId,
          did: alice.did,
          userId: "wrong",
          email: alice.email,
          handle: alice.handle,
          pdsId: "pds1",
          pdsUrl: pds[0].url,
        }),
      (error) => error.code === "IdentityConflict",
    );
    await assert.rejects(
      async () =>
        await storage.finalizeImportedAccount({
          workflowId: reservation.workflowId,
          did: alice.did,
          userId: "owner",
          email: alice.email,
          handle: "changed.entryway.atmosbox.test",
          pdsId: "pds1",
          pdsUrl: pds[0].url,
        }),
      (error) => error.code === "IdentityConflict",
    );
    const placed = await storage.finalizeImportedAccount({
      workflowId: reservation.workflowId,
      did: alice.did,
      userId: "owner",
      email: alice.email,
      handle: alice.handle,
      pdsId: "pds1",
      pdsUrl: pds[0].url,
    });
    assert.equal(placed.status, "provisioning");
    assert.equal(
      (await storage.getVerifiedBinding(alice.did))?.userId,
      "owner",
    );
    assert.deepEqual(await storage.getByDid(hosted.did), siblingBefore);
    assert.deepEqual(
      await storage.getVerifiedBinding(hosted.did),
      siblingBindingBefore,
    );
    assert.deepEqual(
      (await storage.listByEmail(alice.email)).map(({ did }) => did),
      [hosted.did, alice.did],
    );
    assert.equal(await storage.hasPendingExternalMigration(alice.did), true);
    const active = await storage.activateImportedAccount({
      workflowId: reservation.workflowId,
      did: alice.did,
      userId: "owner",
    });
    assert.equal(active.status, "active");
    assert.equal(await storage.hasPendingExternalMigration(alice.did), false);
    assert.equal(
      (
        await storage.activateImportedAccount({
          workflowId: reservation.workflowId,
          did: alice.did,
          userId: "owner",
        })
      ).status,
      "active",
    );
  } finally {
    await db.close();
  }
});

test("authorized migration shares an existing primary email without acquiring its unbound sibling", async (t) => {
  const { path } = await fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const storage = await registryStorage(db);
    const now = Date.now();
    const hosted = {
      ...alice,
      did: "did:plc:ffffffffffffffffffffffff",
      email: "hosted@example.test",
      handle: "hosted.entryway.atmosbox.test",
    };
    await storage.insertAccount(hosted);
    await verifiedUser(db, "owner", hosted.email);
    await browserSession(db, "current", "owner", now, now + 600_000);
    const reservation = {
      workflowId: "email-reservation",
      did: alice.did,
      handle: alice.handle,
      userId: "owner",
      sessionId: "current",
      targetPdsId: "pds1",
      targetPdsUrl: pds[0].url,
    };
    const siblingBefore = await storage.getByDid(hosted.did);
    const siblingBindingBefore = await storage.getVerifiedBinding(hosted.did);
    assert.equal(siblingBindingBefore, null);

    await storage.reserveExternalMigration(reservation);
    assert.deepEqual(await storage.getByDid(hosted.did), siblingBefore);
    assert.equal(await storage.getVerifiedBinding(hosted.did), null);
    assert.equal(await storage.getByDid(alice.did), null);
    assert.equal(await storage.getVerifiedBinding(alice.did), null);
    assert.deepEqual(
      (await storage.listByEmail(hosted.email)).map(({ did }) => did),
      [hosted.did],
    );
    assert.deepEqual(
      await storage.getExternalReservationByEmail(hosted.email),
      {
        did: alice.did,
        userId: "owner",
      },
    );
    assert.deepEqual(await storage.listEmailClaims(hosted.email), [
      { did: alice.did, purpose: "external" },
      { did: hosted.did, purpose: "primary" },
    ]);

    const freshEmail = "fresh@example.test";
    const freshOwner = "fresh-reservation-owner";
    await verifiedUser(db, freshOwner, freshEmail);
    await browserSession(db, "fresh-session", freshOwner, now, now + 600_000);
    const freshReservation = {
      workflowId: "fresh-email-reservation",
      did: "did:plc:gggggggggggggggggggggggg",
      handle: "fresh.entryway.atmosbox.test",
      userId: freshOwner,
      sessionId: "fresh-session",
      targetPdsId: "pds1",
      targetPdsUrl: pds[0].url,
    };
    await storage.reserveExternalMigration(freshReservation);
    assert.deepEqual(await storage.getEmailClaim(freshEmail), {
      did: freshReservation.did,
      purpose: "external",
    });
    await assert.rejects(
      async () => await storage.reserveEmail(freshEmail, hosted.did, "backup"),
      (error) => error.code === "EmailNotAvailable",
    );
    await assert.rejects(
      async () =>
        await storage.insertAccount({
          ...alice,
          did: "did:plc:hhhhhhhhhhhhhhhhhhhhhhhh",
          email: freshEmail,
          handle: "other.entryway.atmosbox.test",
        }),
      (error) => error.code === "EmailNotAvailable",
    );
    await assert.rejects(
      async () => await storage.saveAccount({ ...hosted, email: freshEmail }),
      (error) => error.code === "EmailNotAvailable",
    );
    assert.deepEqual(await storage.listByEmail(freshEmail), []);
  } finally {
    await db.close();
  }
});

test("failed workflow insert rolls back identity reservation and permits retry", async (t) => {
  const { path } = await fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const accounts = await registryStorage(db);
    const start = createMigrationStartTransactor(db, accounts.raw);
    const now = Date.now();
    await verifiedUser(db, "atomic-owner", alice.email);
    await browserSession(
      db,
      "atomic-session",
      "atomic-owner",
      new Date(now - 1_000).toISOString(),
      new Date(now + 600_000).toISOString(),
    );
    const reservation = {
      workflowId: "atomic-start",
      did: alice.did,
      handle: alice.handle,
      userId: "atomic-owner",
      sessionId: "atomic-session",
      targetPdsId: "pds1",
      targetPdsUrl: pds[0].url,
    };
    const timestamp = new Date(now).toISOString();
    const key = `did:key:zQ3sh${"a".repeat(44)}`;
    const head = `b${"a".repeat(30)}`;
    const workflow = {
      id: reservation.workflowId,
      did: reservation.did,
      ownerUserId: reservation.userId,
      ownerEmail: alice.email,
      ownerSessionReference: reservation.sessionId,
      handle: reservation.handle,
      sourcePdsUrl: "https://source.test",
      targetPdsId: reservation.targetPdsId,
      targetPdsUrl: reservation.targetPdsUrl,
      authority: {
        sourceRecoveryKey: key,
        rotationAuthorityKey: key,
        sourceRepositoryKey: key,
        sourcePlcHead: head,
      },
      phase: "owner-confirmed",
      expectedPlcHead: head,
      version: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const ownership = accounts.ports.ownership;
    const startOwned = () =>
      ownership.run(
        reservation.did,
        {
          kind: "external-migration",
          request: {
            workflowId: workflow.id,
            targetPdsUrl: workflow.targetPdsUrl,
          },
        },
        () =>
          db.transact(async () => {
            const placed = await accounts.ports.placement.reserve(
              ownership.currentClaim,
              "external-migration",
              ownership.currentClaim.requestDigest,
              ["external-target-key"],
              reservation.targetPdsId,
            );
            await start.createReservedWorkflow({
              reservation: {
                ...reservation,
                targetPdsRevision: placed.revision,
              },
              workflow: { ...workflow, targetPdsRevision: placed.revision },
              owner: ownership.currentClaim,
            });
            await ownership.checkpoint(workflow.phase, {
              workflowId: workflow.id,
            });
          }),
      );
    await failureTrigger(
      db,
      "reject_journal",
      "migration_workflow",
      "synthetic journal failure",
    );
    await assert.rejects(startOwned(), hasFailure("synthetic journal failure"));
    assert.equal(
      (
        await query(
          db,
          "SELECT count(*) AS count FROM migration_workflow",
          [],
          "get",
        )
      ).count,
      0,
    );
    assert.equal(
      (
        await query(
          db,
          "SELECT count(*) AS count FROM migration_reservations",
          [],
          "get",
        )
      ).count,
      0,
    );
    assert.equal(await accounts.getEmailClaim(alice.email), null);
    assert.equal(await accounts.getHandleClaim(alice.handle), null);
    await removeFailureTrigger(db, "reject_journal", "migration_workflow");
    await startOwned();
    assert.equal(
      (
        await query(
          db,
          "SELECT count(*) AS count FROM migration_workflow",
          [],
          "get",
        )
      ).count,
      1,
    );
    assert.equal(
      (
        await query(
          db,
          "SELECT count(*) AS count FROM migration_reservations",
          [],
          "get",
        )
      ).count,
      1,
    );
    assert.deepEqual(await accounts.getEmailClaim(alice.email), {
      did: alice.did,
      purpose: "external",
    });
  } finally {
    await db.close();
  }
});

test("arrival rows distinguish an unclaimed preparation from a claim, one live preparation per user", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path);
  try {
    const now = Date.now();
    const insert = (
      id,
      { claim = null, root = null, active = 1, user = "user-a", handle = id },
    ) =>
      query(
        db,
        "INSERT INTO arrivals (operation_id, did, claim_operation_id, did_root, active, user_id, email, handle, pds_id, endpoint, source_plc_head, source_predecessor, source_facts, approved_rotation_keys, version, generation, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pds1', ?, 'head', '{}', '{}', '[]', 1, 1, ?, ?)",
        [
          id,
          alice.did,
          claim,
          root,
          active,
          user,
          `${id}@example.test`,
          `${handle}.example.test`,
          pds[0].url,
          now,
          now,
        ],
        "run",
      );
    const index =
      db.backend === "sqlite" ? "arrivals.user_id" : "arrivals_user_unclaimed";
    const didIndex =
      db.backend === "sqlite" ? "arrivals.did_root" : "arrivals_did_active";
    // The tuple check ties a DID root to a claim, in both directions.
    await assert.rejects(
      insert("bad-root", { root: alice.did }),
      hasFailure("arrival_tuple"),
    );
    await assert.rejects(
      insert("bad-claim", { claim: "owner" }),
      hasFailure("arrival_tuple"),
    );
    await assert.rejects(
      insert("bad-inactive", { claim: "owner", root: alice.did, active: 0 }),
      hasFailure("arrival_tuple"),
    );
    await insert("unclaimed-a", {});
    await assert.rejects(insert("unclaimed-a2", {}), hasFailure(index));
    await insert("unclaimed-b", { user: "user-b" });
    await insert("claimed-a", { claim: "owner", root: alice.did });
    await assert.rejects(
      insert("claimed-b", {
        claim: "owner-2",
        root: alice.did,
        user: "user-c",
      }),
      hasFailure(didIndex),
    );
    await insert("settled", { claim: "owner", active: 0, user: "user-d" });
    assert.equal(
      (await query(db, "SELECT operation_id FROM arrivals")).length,
      4,
    );
  } finally {
    await db.close();
  }
});

test("takedown state is written only by its storage functions and survives a stale save", async (t) => {
  const { path } = fixture(t);
  const db = await openRegistryDatabase(path, { fresh: true });
  t.after(() => db.close());
  const storage = await registryStorage(db);
  await storage.insertAccount(alice);
  assert.equal((await storage.getByDid(alice.did)).takedownRef, undefined);

  // A long operation read the row before the takedown and saves it afterwards.
  const stale = await storage.getByDid(alice.did);
  await storage.setTakedown(alice.did, "ref-1", true);
  await storage.saveAccount({ ...stale, handle: alice.handle });
  const taken = await storage.getByDid(alice.did);
  assert.equal(taken.takedownRef, "ref-1");
  assert.equal(taken.takedownSyncPending, true);

  // Saving a row that carries the fields cannot change them either.
  await storage.saveAccount({
    ...taken,
    takedownRef: "forged",
    takedownSyncPending: undefined,
  });
  const after = await storage.getByDid(alice.did);
  assert.equal(after.takedownRef, "ref-1");
  assert.equal(after.takedownSyncPending, true);
  const [stored] = await query(db, "SELECT data FROM accounts WHERE did=?", [
    alice.did,
  ]);
  assert.doesNotMatch(stored.data, /takedown/i);

  assert.deepEqual(await storage.listPendingTakedowns(), [alice.did]);
  assert.equal(await storage.confirmTakedown(alice.did, "outdated"), false);
  assert.equal((await storage.getByDid(alice.did)).takedownSyncPending, true);
  assert.equal(await storage.confirmTakedown(alice.did, "ref-1"), true);
  assert.equal(
    (await storage.getByDid(alice.did)).takedownSyncPending,
    undefined,
  );
  assert.deepEqual(await storage.listPendingTakedowns(), []);

  await storage.setTakedown(alice.did, null, true);
  assert.equal(await storage.confirmTakedown(alice.did, null), true);
  assert.equal((await storage.getByDid(alice.did)).takedownRef, undefined);
  await assert.rejects(
    storage.setTakedown("did:plc:zzzzzzzzzzzzzzzzzzzzzzzz", null, false),
    {
      code: "AccountNotFound",
    },
  );
});

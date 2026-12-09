import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import {
  fixture,
  handle,
  endpoint,
  email,
} from "../support/helpers/incoming-arrival-fixture.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { verifiedUser } from "../support/database-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

const createMethod = "com.atproto.server.createAccount";
const savedEndpoint = new URL(endpoint).origin;

async function seedDepartedAccount(
  f,
  {
    did = f.did,
    accountEmail = email,
    accountHandle = handle,
    pdsId = "pds1",
    pdsUrl = `${savedEndpoint}/`,
    pdsRevision = 1,
    hostingGeneration = 1,
    backupEmail,
    status = "departed",
  } = {},
) {
  await f.db.insert("accounts", {
    did,
    email: accountEmail,
    handle: accountHandle,
    pds_id: pdsId,
    status,
    hosting_generation: hostingGeneration,
    data: JSON.stringify({
      did,
      email: accountEmail,
      emailVerified: true,
      handle: accountHandle,
      pdsId,
      pdsUrl,
      pdsRevision,
      status,
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    sequence: 100 + Math.floor(Math.random() * 900_000),
  });
  await f.db.insert("email_claims", {
    email: accountEmail,
    did,
    purpose: "primary",
  });
  if (backupEmail)
    await f.db.insert("email_claims", {
      email: backupEmail,
      did,
      purpose: "backup",
    });
  await f.db.insert("handle_claims", { handle: accountHandle, did });
}

function installStagedBackendStub(f, state) {
  const ordinaryFetch = globalThis.fetch;
  const counts = {
    reserveSigningKey: 0,
    createAccount: 0,
    updateAccountHandle: 0,
    activate: 0,
  };
  const updatedHandles = [];
  globalThis.fetch = async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === "com.atproto.admin.getAccountInfo") {
      if (!state.exists)
        return Response.json({ error: "NotFound" }, { status: 404 });
      return Response.json({
        did: f.did,
        handle: state.handle,
        indexedAt: "2026-01-01T00:00:00.000Z",
        ...(state.deactivated
          ? { deactivatedAt: "2026-06-01T00:00:00.000Z" }
          : {}),
      });
    }
    if (method === "com.atproto.server.reserveSigningKey") {
      counts.reserveSigningKey++;
      return Response.json({ signingKey: state.signingKey });
    }
    if (method === createMethod) {
      counts.createAccount++;
      state.exists = true;
      state.deactivated = true;
      state.handle = JSON.parse(options.body).handle;
      return Response.json({
        did: f.did,
        handle: state.handle,
        accessJwt: "discarded",
        refreshJwt: "discarded",
      });
    }
    if (method === "com.atproto.admin.updateAccountHandle") {
      counts.updateAccountHandle++;
      const body = JSON.parse(options.body);
      assert.equal(body.did, f.did);
      state.handle = body.handle;
      updatedHandles.push(body.handle);
      return Response.json({});
    }
    if (method === "com.atproto.admin.updateSubjectStatus") {
      const body = JSON.parse(options.body);
      if (body.deactivated.applied === false) {
        counts.activate++;
        state.deactivated = false;
      } else {
        state.deactivated = true;
      }
      return Response.json({});
    }
    if (method === "com.atproto.server.checkAccountStatus") {
      const activated = state.statusActivated ?? !state.deactivated;
      return Response.json({
        activated,
        validDid:
          f.audit.at(-1).operation.services.atproto_pds.endpoint ===
          savedEndpoint,
      });
    }
    if (method === "com.atproto.identity.getRecommendedDidCredentials") {
      return Response.json({
        verificationMethods: {
          atproto: state.signingKey,
          ...(state.kemKey ? { atproto_kem: state.kemKey } : {}),
        },
      });
    }
    if (method === "com.atproto.repo.listMissingBlobs")
      return Response.json({
        blobs: state.missingBlobs ? [{ cid: "m1" }] : [],
      });
    return ordinaryFetch(url, options);
  };
  return { counts, updatedHandles };
}

async function signStagedCutover(
  f,
  { signingKey, kemKey, targetHandle = handle, rotationKeys },
) {
  const op = plc.formatAtprotoOp({
    signingKey,
    handle: targetHandle,
    pds: savedEndpoint,
    rotationKeys,
    prev: f.head,
  });
  return plc.signOperation(
    {
      ...op,
      verificationMethods: {
        atproto: signingKey,
        ...(kemKey ? { atproto_kem: kemKey } : {}),
      },
    },
    f.source,
  );
}

async function readAccountRow(f, did = f.did) {
  return (
    await f.db.read("accounts", {
      where: eq(f.db.tables.accounts.did, did),
      limit: 1,
    })
  )[0];
}

test("same-host staged return reuses retained deactivated actor, increments hosting_generation, handles prior invite, and verifies #atproto_kem before activation", async (t) => {
  const f = await fixture(t, "modern", "previous-kem", "", {
    stagedIncomingMigration: true,
  });
  const retainedRepo = (await Secp256k1Keypair.create()).did();
  const retainedKem = (await P256Keypair.create()).did();
  await seedDepartedAccount(f, {
    pdsId: "pds1",
    accountEmail: email,
    accountHandle: handle,
  });
  // Seed a prior completed invite reservation whose original invite is now disabled.
  await f.db.set("entryway:invites", "spike-old-disabled", {
    code: "spike-old-disabled",
    available: 1,
    remaining: 0,
    disabled: true,
    forAccount: "admin",
    createdBy: "admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    uses: [{ usedBy: f.did, usedAt: "2026-01-01T00:00:00.000Z" }],
  });
  await f.db.set("entryway:invite-reservations", email, {
    code: "spike-old-disabled",
    email,
    at: new Date("2026-01-01T00:00:00.000Z"),
    did: f.did,
  });

  const state = {
    exists: true,
    deactivated: true,
    handle,
    signingKey: retainedRepo,
    kemKey: retainedKem,
    missingBlobs: false,
  };
  const { counts } = installStagedBackendStub(f, state);

  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  assert.equal(prepared.migrationMode, "staged");

  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });

  // Returning without valid source proof is still refused (DID history is not proof).
  await assert.rejects(
    f.composed.createIncomingAccount({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(
        "com.atproto.identity.submitPlcOperation",
      ),
      body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
    }),
  );

  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  // Same-host reuse skipped reserveSigningKey, createAccount, and updateAccountHandle.
  assert.equal(counts.reserveSigningKey, 0);
  assert.equal(counts.createAccount, 0);
  assert.equal(counts.updateAccountHandle, 0);

  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  assert.equal(aggregate.arrival.staged.reusedDestination, true);
  assert.equal(aggregate.arrival.signingKey, retainedRepo);
  assert.equal(aggregate.arrival.kemKey, retainedKem);

  const provisioningRow = await readAccountRow(f);
  assert.equal(provisioningRow.status, "provisioning");
  assert.equal(provisioningRow.pds_id, "pds1");
  assert.equal(provisioningRow.hosting_generation, 2);
  assert.equal(
    (await f.storage.getVerifiedBinding(f.did))?.userId,
    f.principal.userId,
  );

  // Refuses activation before PLC cutover.
  await assert.rejects(
    f.composed.activateArrivalWithCredential(session.accessJwt),
    { code: "IdentityConflict" },
  );

  // Refuses staged cutover naming a mismatched #atproto_kem key.
  const wrongKem = (await P256Keypair.create()).did();
  const wrongMove = await signStagedCutover(f, {
    signingKey: retainedRepo,
    kemKey: wrongKem,
    rotationKeys: [userKey, ...prepared.approvedRotationKeys],
  });
  await assert.rejects(
    f.composed.submitIncomingHandoff({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(),
      body: { operation: wrongMove },
    }),
    { status: 400, error: "InvalidPlcOperation" },
  );

  // Submit valid staged cutover naming the retained actor's installed keys.
  const validMove = await signStagedCutover(f, {
    signingKey: retainedRepo,
    kemKey: retainedKem,
    rotationKeys: [userKey, ...prepared.approvedRotationKeys],
  });
  await f.composed.submitIncomingHandoff({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(),
    body: { operation: validMove },
  });

  // If the destination's reported #atproto_kem drifts before activation, activation fails closed.
  state.kemKey = wrongKem;
  await assert.rejects(
    f.composed.activateArrivalWithCredential(session.accessJwt),
    { code: "IdentityConflict" },
  );
  assert.equal(counts.activate, 0);
  state.kemKey = retainedKem;

  // Activate and verify final state.
  const activated = await f.composed.activateArrivalWithCredential(
    session.accessJwt,
  );
  assert.equal(activated.state, "active");
  assert.equal(counts.activate, 1);

  const activeRow = await readAccountRow(f);
  assert.equal(activeRow.status, "active");
  assert.equal(activeRow.pds_id, "pds1");
  assert.equal(activeRow.hosting_generation, 2);
  assert.equal(activeRow.email, email);
  assert.equal(activeRow.handle, handle);
  const claims = await f.db.read("email_claims", {
    where: eq(f.db.tables.email_claims.did, f.did),
  });
  assert.deepEqual(
    claims.map((c) => ({ email: c.email, purpose: c.purpose })),
    [{ email, purpose: "primary" }],
  );
});

test("same-host staged return updates retained actor handle and replaces retained email/handle claims when returning with new email and handle", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  const retainedRepo = (await Secp256k1Keypair.create()).did();
  const retainedKem = (await P256Keypair.create()).did();
  const oldEmail = "prior@example.test";
  const oldBackup = "prior-backup@example.test";
  const oldHandle = "prior.example.test";
  await seedDepartedAccount(f, {
    pdsId: "pds1",
    accountEmail: oldEmail,
    accountHandle: oldHandle,
    backupEmail: oldBackup,
  });

  const state = {
    exists: true,
    deactivated: true,
    handle: oldHandle,
    signingKey: retainedRepo,
    kemKey: retainedKem,
    missingBlobs: false,
  };
  const { counts, updatedHandles } = installStagedBackendStub(f, state);

  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });

  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  assert.equal(counts.reserveSigningKey, 0);
  assert.equal(counts.createAccount, 0);
  assert.equal(counts.updateAccountHandle, 1);
  assert.deepEqual(updatedHandles, [handle]);

  // Old retained claims were atomically replaced by the new claims.
  assert.equal(await f.storage.getHandleClaim(oldHandle), null);
  assert.equal(await f.storage.getHandleClaim(handle), f.did);
  assert.deepEqual(await f.storage.listEmailClaims(oldEmail), []);
  assert.deepEqual(await f.storage.listEmailClaims(oldBackup), []);
  assert.deepEqual(await f.storage.listEmailClaims(email), [
    { did: f.did, purpose: "primary" },
  ]);

  const move = await signStagedCutover(f, {
    signingKey: retainedRepo,
    kemKey: retainedKem,
    rotationKeys: [userKey, ...prepared.approvedRotationKeys],
  });
  await f.composed.submitIncomingHandoff({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(),
    body: { operation: move },
  });
  const activated = await f.composed.activateArrivalWithCredential(
    session.accessJwt,
  );
  assert.equal(activated.state, "active");
  const row = await readAccountRow(f);
  assert.equal(row.status, "active");
  assert.equal(row.hosting_generation, 2);
  assert.equal(row.email, email);
  assert.equal(row.handle, handle);
});

test("different-host staged return runs standard reserveSigningKey and createAccount, moves pds_id, and increments hosting_generation", async (t) => {
  const f = await fixture(t, "modern", "previous-kem", "", {
    stagedIncomingMigration: true,
  });
  const freshRepo = (await Secp256k1Keypair.create()).did();
  const freshKem = (await P256Keypair.create()).did();
  // Departed from pds2, returning to pds1 (different managed host).
  await seedDepartedAccount(f, {
    pdsId: "pds2",
    pdsUrl: "https://other.example.test/",
    accountEmail: email,
    accountHandle: handle,
  });

  const state = {
    exists: false,
    deactivated: true,
    handle,
    signingKey: freshRepo,
    kemKey: freshKem,
    missingBlobs: false,
  };
  const { counts } = installStagedBackendStub(f, state);

  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });

  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  assert.equal(counts.reserveSigningKey, 1);
  assert.equal(counts.createAccount, 1);
  assert.equal(counts.updateAccountHandle, 0);

  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  assert.equal(aggregate.arrival.staged.reusedDestination, undefined);

  const move = await signStagedCutover(f, {
    signingKey: freshRepo,
    kemKey: freshKem,
    rotationKeys: [userKey, ...prepared.approvedRotationKeys],
  });
  await f.composed.submitIncomingHandoff({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(),
    body: { operation: move },
  });
  const activated = await f.composed.activateArrivalWithCredential(
    session.accessJwt,
  );
  assert.equal(activated.state, "active");

  const row = await readAccountRow(f);
  assert.equal(row.status, "active");
  assert.equal(row.pds_id, "pds1");
  assert.equal(row.hosting_generation, 2);
});

test("incoming return refuses non-departed statuses, active departure holds, existing bindings, and foreign claims", async (t) => {
  for (const status of ["active", "deactivated", "provisioning", "deleted"]) {
    await t.test(`refuses ${status} DID with IdentityConflict`, async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { status });
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle,
        }),
        { code: "IdentityConflict" },
      );
    });
  }

  await t.test(
    "refuses departed DID with an active account_departure_holds row",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { status: "departed" });
      await f.db.insert(
        "account_departure_holds",
        await departureHold(f.db, {
          did: f.did,
          source: "pds1",
          now: await f.db.databaseTime(),
        }),
      );
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle,
        }),
        { code: "IdentityConflict" },
      );
    },
  );

  await t.test(
    "refuses departed DID when a lingering account_bindings row exists",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { status: "departed" });
      await f.db.insert("account_bindings", {
        did: f.did,
        user_id: f.principal.userId,
      });
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle,
        }),
        { code: "IdentityConflict" },
      );
    },
  );

  await t.test(
    "refuses returning DID when email or handle is also claimed by a foreign DID",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      const foreignDid = "did:plc:ffffffffffffffffffffffff";
      await seedDepartedAccount(f, {
        accountEmail: email,
        accountHandle: "old-own.example.test",
      });
      await seedDepartedAccount(f, {
        did: foreignDid,
        accountEmail: email,
        accountHandle: "foreign.example.test",
        status: "active",
      });
      // Foreign DID shares destination email -> refused.
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle: "fresh.example.test",
        }),
        { code: "EmailNotAvailable" },
      );
      // Even with a clean email, foreign handle is refused.
      await f.db.remove(
        "email_claims",
        eq(f.db.tables.email_claims.did, foreignDid),
      );
      await f.db.update(
        "accounts",
        { email: "other-foreign@example.test" },
        eq(f.db.tables.accounts.did, foreignDid),
      );
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle: "foreign.example.test",
        }),
        { code: "HandleNotAvailable" },
      );
    },
  );

  await t.test(
    "refuses a different brand-new DID from claiming a departed DID's email or handle",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      const departedOther = "did:plc:dddddddddddddddddddddddd";
      await seedDepartedAccount(f, {
        did: departedOther,
        accountEmail: email,
        accountHandle: handle,
        status: "departed",
      });
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle,
        }),
        { code: "HandleNotAvailable" },
      );
      await assert.rejects(
        f.composed.prepareArrival(f.request, "fresh-otp", {
          did: f.did,
          handle: "brand-new.example.test",
        }),
        { code: "EmailNotAvailable" },
      );
    },
  );
});

test("same-host return refuses an active retained actor and different-host return refuses an unexpected actor on target", async (t) => {
  await t.test(
    "same-host return fails closed when retained actor is still active",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { pdsId: "pds1" });
      const state = {
        exists: true,
        deactivated: false,
        handle,
        signingKey: (await Secp256k1Keypair.create()).did(),
      };
      installStagedBackendStub(f, state);
      const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
        did: f.did,
        handle,
      });
      const invitation = await createInvites({
        db: f.db,
        config: f.config,
        accounts: { get: async () => null, storage: f.storage },
      });
      const { code } = await invitation.createInviteCode({ useCount: 1 });
      await assert.rejects(
        f.composed.createIncomingAccount({
          arrivalCode: prepared.arrivalCode,
          presentation: await f.credential(createMethod),
          body: { did: f.did, handle, inviteCode: code },
        }),
        { code: "OperationRecoveryRequired" },
      );
      assert.equal((await readAccountRow(f)).status, "departed");
    },
  );

  await t.test(
    "same-host return fails closed when checkAccountStatus reports activated true",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { pdsId: "pds1" });
      const state = {
        exists: true,
        deactivated: true,
        statusActivated: true,
        handle,
        signingKey: (await Secp256k1Keypair.create()).did(),
      };
      installStagedBackendStub(f, state);
      const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
        did: f.did,
        handle,
      });
      const invitation = await createInvites({
        db: f.db,
        config: f.config,
        accounts: { get: async () => null, storage: f.storage },
      });
      const { code } = await invitation.createInviteCode({ useCount: 1 });
      await assert.rejects(
        f.composed.createIncomingAccount({
          arrivalCode: prepared.arrivalCode,
          presentation: await f.credential(createMethod),
          body: { did: f.did, handle, inviteCode: code },
        }),
        { code: "OperationRecoveryRequired" },
      );
      assert.equal((await readAccountRow(f)).status, "departed");
    },
  );

  await t.test(
    "different-host return fails closed when target already holds an actor without a creation receipt",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, {
        pdsId: "pds2",
        pdsUrl: "https://other.example.test/",
      });
      const state = {
        exists: true,
        deactivated: true,
        handle,
        signingKey: (await Secp256k1Keypair.create()).did(),
      };
      installStagedBackendStub(f, state);
      const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
        did: f.did,
        handle,
      });
      const invitation = await createInvites({
        db: f.db,
        config: f.config,
        accounts: { get: async () => null, storage: f.storage },
      });
      const { code } = await invitation.createInviteCode({ useCount: 1 });
      await assert.rejects(
        f.composed.createIncomingAccount({
          arrivalCode: prepared.arrivalCode,
          presentation: await f.credential(createMethod),
          body: { did: f.did, handle, inviteCode: code },
        }),
        { code: "OperationRecoveryRequired" },
      );
      assert.equal((await readAccountRow(f)).status, "departed");
    },
  );
});

test("returning departed DID succeeds without an invite code when inviteCodeRequired is false even with a prior disabled invite reservation", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  f.config.inviteCodeRequired = false;
  await seedDepartedAccount(f, { pdsId: "pds1" });
  await f.db.set("entryway:invites", "spike-disabled-prior", {
    code: "spike-disabled-prior",
    available: 1,
    remaining: 0,
    disabled: true,
    forAccount: "admin",
    createdBy: "admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    uses: [{ usedBy: f.did, usedAt: "2026-01-01T00:00:00.000Z" }],
  });
  await f.db.set("entryway:invite-reservations", email, {
    code: "spike-disabled-prior",
    email,
    at: new Date("2026-01-01T00:00:00.000Z"),
    did: f.did,
  });
  // Also verify that an active account's prior reservation still rejects a different invite code.
  const activeEmail = "active-invite@example.test";
  await verifiedUser(f.db, "active-invite-user", activeEmail);
  await seedDepartedAccount(f, {
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    accountEmail: activeEmail,
    accountHandle: "active-invite.example.test",
    status: "active",
  });
  await f.db.set("entryway:invites", "spike-active-code", {
    code: "spike-active-code",
    available: 1,
    remaining: 0,
    disabled: false,
    forAccount: "admin",
    createdBy: "admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    uses: [],
  });
  await f.db.set("entryway:invite-reservations", activeEmail, {
    code: "spike-active-code",
    email: activeEmail,
    at: new Date("2026-01-01T00:00:00.000Z"),
    did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  await assert.rejects(
    invitation.reserveInvite("spike-other", activeEmail),
    /Signup already reserved another invite/,
  );

  const retainedRepo = (await Secp256k1Keypair.create()).did();
  installStagedBackendStub(f, {
    exists: true,
    deactivated: true,
    handle,
    signingKey: retainedRepo,
    missingBlobs: false,
  });
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
  });
  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle },
  });
  assert.equal(session.active, false);
  assert.equal((await readAccountRow(f)).hosting_generation, 2);
  // Direct PLC cutover also succeeds cleanly.
  const move = await signStagedCutover(f, {
    signingKey: retainedRepo,
    rotationKeys: prepared.approvedRotationKeys,
  });
  f.audit.push({
    did: f.did,
    cid: String(await cidForCbor(move)),
    operation: move,
    nullified: false,
    createdAt: new Date().toISOString(),
  });
  const activated = await f.composed.activateArrivalWithCredential(
    session.accessJwt,
  );
  assert.equal(activated.state, "active");
});

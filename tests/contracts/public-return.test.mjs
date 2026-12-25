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
import { arrivalClaimInput } from "../../dist/src/features/external-migration/arrival-request.js";
import { stagedRotationKeys } from "../../dist/src/plc/policy.js";
import { verifiedUser } from "../support/database-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

const createMethod = "com.atproto.server.createAccount";
const savedEndpoint = new URL(endpoint).origin;
let nextAccountSequence = 100;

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
    sequence: nextAccountSequence++,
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

function installStagedBackendStub(t, f, state) {
  const ordinaryFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = ordinaryFetch;
  });
  const counts = {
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
    // A staged return never reserves a key: the destination installs its own.
    if (method === "com.atproto.server.reserveSigningKey")
      throw new Error("A staged return never reserves a repository key");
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
      // Mirror stock @atproto/pds 0.6.0: admin.updateAccountHandle verifies
      // that the DID document already names the handle before updating it.
      const headOp = f.audit.at(-1)?.operation;
      if (!headOp?.alsoKnownAs?.includes(`at://${body.handle}`)) {
        return Response.json(
          {
            error: "InvalidRequest",
            message: "Handle does not match DID doc",
          },
          { status: 400 },
        );
      }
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
      // A stock PDS names the installed key only for an existing account.
      if (!state.exists)
        return Response.json({ error: "AccountNotFound" }, { status: 400 });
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

async function seedDisabledPriorInvite(f, code) {
  await f.db.set("entryway:invites", code, {
    code,
    available: 1,
    remaining: 0,
    disabled: true,
    forAccount: "admin",
    createdBy: "admin",
    createdAt: "2026-01-01T00:00:00.000Z",
    uses: [{ usedBy: f.did, usedAt: "2026-01-01T00:00:00.000Z" }],
  });
  await f.db.set("entryway:invite-reservations", email, {
    code,
    email,
    at: new Date("2026-01-01T00:00:00.000Z"),
    did: f.did,
  });
}

async function issueSingleUseInvite(f) {
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });
  return code;
}

async function prepareAndCreateStagedReturn(f, { retireRotationKeys } = {}) {
  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    ...(retireRotationKeys ? { retireRotationKeys } : {}),
  });
  const code = await issueSingleUseInvite(f);
  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  return { userKey, prepared, code, session };
}

async function assertRecoveryRequiredOnReturn(st, { seedOptions, state }) {
  const f = await fixture(st, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  await seedDepartedAccount(f, seedOptions);
  installStagedBackendStub(st, f, {
    ...state,
    handle,
    signingKey: (await Secp256k1Keypair.create()).did(),
  });
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
  });
  const code = await issueSingleUseInvite(f);
  await assert.rejects(
    f.composed.createIncomingAccount({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(createMethod),
      body: { did: f.did, handle, inviteCode: code },
    }),
    { code: "OperationRecoveryRequired" },
  );
  assert.equal((await readAccountRow(f)).status, "departed");
}

test("preparation refuses a reserved hosted handle without an arrival row, but not the same label on the user's own domain", async (t) => {
  const f = await fixture(t, "modern", "previous-kem", "", {
    stagedIncomingMigration: true,
  });
  for (const handle of ["admin.example.test", "bounce.example.test"]) {
    await assert.rejects(
      f.composed.prepareArrival(f.request, "fresh-otp", {
        did: f.did,
        handle,
      }),
      { status: 409, error: "HandleNotAvailable" },
    );
  }
  assert.deepEqual(await f.db.read("arrivals"), []);
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle: "admin.mine.example.net",
  });
  assert.ok(prepared.arrivalCode);
  assert.equal((await f.db.read("arrivals")).length, 1);
});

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
  await seedDisabledPriorInvite(f, "spike-old-disabled");

  const state = {
    exists: true,
    deactivated: true,
    handle,
    signingKey: retainedRepo,
    kemKey: retainedKem,
    missingBlobs: false,
  };
  const { counts } = installStagedBackendStub(t, f, state);

  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  assert.equal(prepared.migrationMode, "staged");

  const code = await issueSingleUseInvite(f);

  // Returning without valid source proof is still refused (DID history is not proof).
  await assert.rejects(
    f.composed.createIncomingAccount({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(
        "com.atproto.identity.submitPlcOperation",
      ),
      body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
    }),
    { status: 403, error: "AccountMismatch" },
  );

  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(createMethod),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  // Same-host reuse skipped createAccount and updateAccountHandle.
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
  const { counts, updatedHandles } = installStagedBackendStub(t, f, state);

  const { userKey, prepared, session } = await prepareAndCreateStagedReturn(f, {
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  assert.equal(counts.createAccount, 0);
  // Handle synchronization must wait until PLC cutover updates the DID doc.
  assert.equal(counts.updateAccountHandle, 0);
  assert.deepEqual(updatedHandles, []);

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
  assert.equal(counts.updateAccountHandle, 1);
  assert.deepEqual(updatedHandles, [handle]);
  const row = await readAccountRow(f);
  assert.equal(row.status, "active");
  assert.equal(row.hosting_generation, 2);
  assert.equal(row.email, email);
  assert.equal(row.handle, handle);
});

test("different-host staged return creates the account without reserving a key, moves pds_id, and increments hosting_generation", async (t) => {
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
  const { counts } = installStagedBackendStub(t, f, state);

  const { userKey, prepared, session } = await prepareAndCreateStagedReturn(f, {
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  // The installed key is learned from the created account.
  assert.equal(counts.createAccount, 1);
  assert.equal(counts.updateAccountHandle, 0);

  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  assert.equal(aggregate.arrival.staged.reusedDestination, undefined);
  assert.equal(aggregate.arrival.signingKey, freshRepo);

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

test("a departed DID taken down here cannot return until the takedown is reversed", async (t) => {
  const f = await fixture(t, "modern", "previous-kem", "", {
    stagedIncomingMigration: true,
  });
  await seedDepartedAccount(f, { pdsId: "pds1" });
  const state = {
    exists: true,
    deactivated: true,
    handle,
    signingKey: (await Secp256k1Keypair.create()).did(),
    kemKey: (await P256Keypair.create()).did(),
    missingBlobs: false,
  };
  installStagedBackendStub(t, f, state);
  const didRow = eq(f.db.tables.accounts.did, f.did);
  await f.db.update("accounts", { takedown_ref: "case-1" }, didRow);

  const before = JSON.stringify(await readAccountRow(f));
  const request = () =>
    f.composed.prepareArrival(f.request, "fresh-otp", {
      did: f.did,
      handle,
      retireRotationKeys: f.predecessor.rotationKeys,
    });
  await assert.rejects(request(), { code: "AccountTakedown", status: 403 });
  assert.equal(JSON.stringify(await readAccountRow(f)), before);
  assert.deepEqual(await f.db.read("arrivals"), []);

  await f.db.update("accounts", { takedown_ref: null }, didRow);
  assert.equal((await request()).migrationMode, "staged");
});

test("same-host return refuses an active retained actor and different-host return refuses an unexpected actor on target", async (t) => {
  await t.test(
    "same-host return fails closed when retained actor is still active",
    (st) =>
      assertRecoveryRequiredOnReturn(st, {
        seedOptions: { pdsId: "pds1" },
        state: { exists: true, deactivated: false },
      }),
  );

  await t.test(
    "same-host return fails closed when checkAccountStatus reports activated true",
    (st) =>
      assertRecoveryRequiredOnReturn(st, {
        seedOptions: { pdsId: "pds1" },
        state: { exists: true, deactivated: true, statusActivated: true },
      }),
  );

  await t.test(
    "different-host return fails closed when target already holds an actor without a creation receipt",
    (st) =>
      assertRecoveryRequiredOnReturn(st, {
        seedOptions: {
          pdsId: "pds2",
          pdsUrl: "https://other.example.test/",
        },
        state: { exists: true, deactivated: true },
      }),
  );
});

test("returning departed DID succeeds without an invite code when inviteCodeRequired is false even with a prior disabled invite reservation", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  f.config.inviteCodeRequired = false;
  await seedDepartedAccount(f, { pdsId: "pds1" });
  await seedDisabledPriorInvite(f, "spike-disabled-prior");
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
  installStagedBackendStub(t, f, {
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

test("recordReservationResult enforces same-host departed eligibility inside the fenced transaction when reusedDestination is true", async (t) => {
  const attemptReusedReservation = async (f, { mutateBeforeResult } = {}) => {
    const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
      did: f.did,
      handle,
      retireRotationKeys: f.predecessor.rotationKeys,
    });
    const signingKey = (await Secp256k1Keypair.create()).did();
    const aggregate = await f.arrivals.readArrivalAggregate(
      prepared.operationId,
      f.principal.userId,
    );
    await f.ownership.run(
      `arrival:${f.did}`,
      arrivalClaimInput({ operationId: prepared.operationId, did: f.did }),
      async () => {
        const owner = f.ownership.currentClaim;
        const claimed = await f.arrivals.claimArrival(
          owner,
          aggregate.arrival.version,
          { operationId: prepared.operationId, did: f.did },
        );
        const allocated = await f.arrivals.recordAllocationIntent(
          owner,
          claimed.version,
          {
            operationId: prepared.operationId,
            did: f.did,
            pdsId: aggregate.arrival.pdsId,
            endpoint: aggregate.arrival.endpoint,
          },
        );
        if (mutateBeforeResult) await mutateBeforeResult(f);
        await assert.rejects(
          f.arrivals.recordReservationResult(owner, allocated.version, {
            operationId: prepared.operationId,
            did: f.did,
            pdsId: aggregate.arrival.pdsId,
            endpoint: aggregate.arrival.endpoint,
            signingKey,
            reusedDestination: true,
          }),
          { code: "IdentityConflict", status: 409 },
        );
      },
    );
  };

  await t.test("rejects reusedDestination for a fresh DID", async (st) => {
    const f = await fixture(st, "modern", "distinct-handle", "", {
      stagedIncomingMigration: true,
    });
    await attemptReusedReservation(f);
  });

  await t.test(
    "rejects reusedDestination for a departed DID returning to a different host",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, {
        pdsId: "pds2",
        pdsUrl: "https://other.example.test/",
      });
      await attemptReusedReservation(f);
    },
  );

  await t.test(
    "rejects reusedDestination for a same-host departed DID with an active departure hold",
    async (st) => {
      const f = await fixture(st, "modern", "distinct-handle", "", {
        stagedIncomingMigration: true,
      });
      await seedDepartedAccount(f, { pdsId: "pds1" });
      await attemptReusedReservation(f, {
        mutateBeforeResult: async (ctx) => {
          await ctx.db.insert(
            "account_departure_holds",
            await departureHold(ctx.db, {
              did: ctx.did,
              source: "pds1",
              now: await ctx.db.databaseTime(),
            }),
          );
        },
      });
    },
  );
});

test("createArrival rejects staged.reusedDestination and prepareArrival ignores client-supplied reusedDestination", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  await seedDepartedAccount(f, { pdsId: "pds1" });
  const normalized = plc.normalizeOp(f.predecessor);
  const approvedRotationKeys = stagedRotationKeys(
    normalized.rotationKeys,
    f.hot.did(),
    normalized.rotationKeys,
  );

  await assert.rejects(
    f.arrivals.createArrival({
      operationId: "op-reused-staged-rejected",
      did: f.did,
      handle,
      userId: f.principal.userId,
      email,
      pdsId: "pds1",
      pdsRevision: 1,
      stagedIncomingMigration: true,
      endpoint: savedEndpoint,
      plcEndpoint: savedEndpoint,
      sourcePredecessor: f.predecessor,
      sourcePlcHead: f.head,
      source: {
        services: normalized.services,
        verificationMethods: normalized.verificationMethods,
        alsoKnownAs: normalized.alsoKnownAs,
      },
      approvedRotationKeys,
      staged: {
        entrywayKey: f.hot.did(),
        retireRotationKeys: normalized.rotationKeys,
        reusedDestination: true,
      },
      codeHash: "a".repeat(64),
      codeLifetimeMs: 300_000,
    }),
    { code: "InvalidAccount", status: 400 },
  );

  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
    reusedDestination: true,
  });
  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  assert.equal(aggregate.arrival.staged.reusedDestination, undefined);
});

test("reserveInvite requires matching returningDid and never clears a departed DID invite reservation by email alone", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  await seedDepartedAccount(f, { pdsId: "pds1" });
  await seedDisabledPriorInvite(f, "spike-departed-old");

  // Establish an active claimed arrival so hasPendingExternalMigration(f.did) is true.
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  await f.ownership.run(
    `arrival:${f.did}`,
    arrivalClaimInput({ operationId: prepared.operationId, did: f.did }),
    async () => {
      await f.arrivals.claimArrival(
        f.ownership.currentClaim,
        aggregate.arrival.version,
        { operationId: prepared.operationId, did: f.did },
      );
    },
  );
  assert.equal(await f.storage.hasPendingExternalMigration(f.did), true);

  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code: freshCode } = await invitation.createInviteCode({
    useCount: 2,
  });

  // Ordinary signup (no returningDid) cannot clear or replace the departed reservation.
  await assert.rejects(
    invitation.reserveInvite(freshCode, email),
    /Signup already reserved another invite/,
  );
  // A different returningDid cannot clear or replace the departed reservation either.
  await assert.rejects(
    invitation.reserveInvite(freshCode, email, {
      returningDid: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
    }),
    /Signup already reserved another invite/,
  );
  // Ordinary signup without code when inviteCodeRequired is false still fails on the disabled prior reservation.
  f.config.inviteCodeRequired = false;
  await assert.rejects(
    invitation.reserveInvite(undefined, email),
    /Invite code is invalid/,
  );
  f.config.inviteCodeRequired = true;

  // Missing code for the actual returning DID rolls back the delete and preserves the reservation.
  await assert.rejects(
    invitation.reserveInvite(undefined, email, { returningDid: f.did }),
    /An invite code is required/,
  );
  assert.deepEqual(
    {
      code: (await f.db.get("entryway:invite-reservations", email)).code,
      did: (await f.db.get("entryway:invite-reservations", email)).did,
      remaining: (await f.db.get("entryway:invites", freshCode)).remaining,
    },
    { code: "spike-departed-old", did: f.did, remaining: 2 },
  );

  // Matching returningDid with a valid invite code clears the stale reservation and reserves the fresh invite.
  await invitation.reserveInvite(freshCode, email, { returningDid: f.did });
  assert.equal(
    (await f.db.get("entryway:invite-reservations", email)).code,
    freshCode,
  );
  assert.equal((await f.db.get("entryway:invites", freshCode)).remaining, 1);
});

test("same-host return on a stock (non-staged) destination is refused at preparation without mutating account or leaving arrivals", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: false,
  });
  await seedDepartedAccount(f, { pdsId: "pds1" });
  await assert.rejects(
    f.composed.prepareArrival(f.request, "fresh-otp", {
      did: f.did,
      handle,
    }),
    { code: "PdsLifecycleIneligible", status: 409 },
  );
  assert.equal((await readAccountRow(f)).status, "departed");
  assert.deepEqual(await f.db.read("arrivals"), []);
});

test("returning with a new email clears the departed DID's stale invite reservation under its old email", async (t) => {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  const oldEmail = "prior-invite@example.test";
  await seedDepartedAccount(f, { pdsId: "pds1", accountEmail: oldEmail });
  await f.db.set("entryway:invite-reservations", oldEmail, {
    code: "spike-old-email",
    email: oldEmail,
    at: new Date("2026-01-01T00:00:00.000Z"),
    did: f.did,
  });
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const aggregate = await f.arrivals.readArrivalAggregate(
    prepared.operationId,
    f.principal.userId,
  );
  await f.ownership.run(
    `arrival:${f.did}`,
    arrivalClaimInput({ operationId: prepared.operationId, did: f.did }),
    async () => {
      await f.arrivals.claimArrival(
        f.ownership.currentClaim,
        aggregate.arrival.version,
        { operationId: prepared.operationId, did: f.did },
      );
    },
  );
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null, storage: f.storage },
  });
  const { code: freshCode } = await invitation.createInviteCode({
    useCount: 1,
  });
  await invitation.reserveInvite(freshCode, email, { returningDid: f.did });
  assert.equal(await f.db.get("entryway:invite-reservations", oldEmail), null);
  assert.equal(
    (await f.db.get("entryway:invite-reservations", email)).code,
    freshCode,
  );
});

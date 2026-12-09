import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { hasFailure, openTestDatabase } from "../support/database-fixture.mjs";
import { departureReceipt } from "../support/departure-fixture-rows.mjs";
import {
  passingRegistryObservation,
  placementClaimVerifier,
  seedRegistry,
  withPlacedAccountWrite,
} from "../support/registry-fixture.mjs";

const hosts = ["source", "destination", "unrelated"].map((id) => ({
  id,
  did: `did:web:${id}.example`,
  url: `https://${id}.example/`,
}));
const [source, destination, unrelated] = hosts;
const account = {
  did: `did:plc:${"a".repeat(24)}`,
  email: "account@example.test",
  handle: "account.example.test",
  pdsId: source.id,
  pdsUrl: source.url,
  status: "active",
};

async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, hosts);
  const placement = seeded.placement();
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "departure-storage-fixture",
  });
  const ports = { db, placement, ownership };
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const withPlacement = (row, write) =>
    withPlacedAccountWrite(ports, row, write);
  return {
    db,
    seeded,
    storage,
    withPlacement,
    insert: (row) =>
      withPlacement(row, (placed) =>
        storage.insertAccount({ ...row, ...placed }),
      ),
    savePlacement: (host) =>
      withPlacement({ ...account, pdsId: host.id }, async (placed) =>
        storage.saveAccount({
          ...(await storage.getByDid(account.did)),
          ...placed,
        }),
      ),
    read: async () => (await db.read("accounts"))[0],
    update: (values) =>
      db.update("accounts", values, eq(db.tables.accounts.did, account.did)),
  };
}

test("generic account writes cannot create or change an indexed departed row", async (t) => {
  const { db, storage, insert, read, update } = await fixture(t);
  const conflict = { code: "IdentityConflict" };
  await assert.rejects(insert({ ...account, status: "departed" }), conflict);
  assert.deepEqual(await db.read("accounts"), []);
  await insert(account);
  const live = await storage.getByDid(account.did);
  await assert.rejects(
    storage.saveAccount({ ...live, status: "departed" }),
    conflict,
  );
  assert.equal((await read()).status, "active");
  // Deliberately stale JSON: the indexed status is the authority on read and save.
  await update({ status: "departed" });
  const departed = await read();
  assert.equal(JSON.parse(departed.data).status, "active");
  assert.equal((await storage.getByDid(account.did)).status, "departed");
  for (const status of [
    "active",
    "deactivated",
    "provisioning",
    "deleted",
    "departed",
  ])
    await assert.rejects(storage.saveAccount({ ...live, status }), conflict);
  // Changing placement on a departed row must still fail with IdentityConflict,
  // before placement or arrival validation runs.
  await assert.rejects(
    storage.saveAccount({
      ...live,
      pdsId: destination.id,
      pdsUrl: destination.url,
    }),
    conflict,
  );
  // Departed rows refuse identity bindings without creating users, bindings, or claims.
  const claimsBefore = await db.read("email_claims");
  const handlesBefore = await db.read("handle_claims");
  await assert.rejects(
    storage.bindAccountToVerifiedEmailUser({
      did: account.did,
      email: account.email,
    }),
    { code: "AccountNotFound" },
  );
  assert.deepEqual(await db.read("user"), []);
  assert.deepEqual(await db.read("account_bindings"), []);
  assert.deepEqual(await db.read("email_claims"), claimsBefore);
  const userId = await storage.ensureVerifiedEmailUser(account.email);
  for (const bind of [
    () =>
      storage.bindVerifiedIdentity({
        did: account.did,
        email: account.email,
        userId,
      }),
    () =>
      storage.rebindVerifiedIdentity({
        did: account.did,
        email: account.email,
        userId,
      }),
    () =>
      storage.bindAccountToVerifiedEmailUser({
        did: account.did,
        email: account.email,
      }),
  ])
    await assert.rejects(bind, { code: "AccountNotFound" });
  assert.deepEqual(await db.read("account_bindings"), []);
  assert.deepEqual(await db.read("email_claims"), claimsBefore);
  // Departed rows also refuse direct handle/email claim mutations.
  await assert.rejects(
    storage.reserveHandle("replacement.example.test", account.did),
    conflict,
  );
  await assert.rejects(
    storage.releaseEmail(account.email, account.did, "primary"),
    conflict,
  );
  await assert.rejects(
    storage.releaseHandle(account.handle, account.did),
    conflict,
  );
  assert.deepEqual(await db.read("email_claims"), claimsBefore);
  assert.deepEqual(await db.read("handle_claims"), handlesBefore);
  assert.deepEqual(await read(), departed);
  assert.deepEqual(await db.read("account_departures"), []);
});

for (const method of ["insertAccount", "saveAccount"]) {
  test(`${method} uses the captured authority while a write is pending`, async (t) => {
    const { db, storage, withPlacement, insert } = await fixture(t);
    const saving = method === "saveAccount";
    const other = {
      ...account,
      did: `did:plc:${"b".repeat(24)}`,
      email: "other@example.test",
      handle: "other.example.test",
      pdsId: unrelated.id,
      pdsUrl: unrelated.url,
    };
    if (saving) {
      await insert(account);
      await insert(other);
    }
    const readDid = async (did) =>
      (
        await db.read("accounts", { where: eq(db.tables.accounts.did, did) })
      )[0];
    const otherBefore = await readDid(other.did);
    const intended = { ...account, pdsId: saving ? destination.id : source.id };
    await withPlacement(intended, async (placed) => {
      const expected = {
        ...intended,
        ...placed,
        metadata: { tag: "initial" },
      };
      const input = { ...expected, metadata: { ...expected.metadata } };
      const pending = storage[method](input);
      // There is no scheduling race: this runs before the write can resume
      // from its first await, on either database backend.
      Object.assign(input, other, { status: "departed", pdsRevision: 99 });
      input.metadata.tag = "mutated";
      await pending;

      const stored = await readDid(expected.did);
      assert.equal(stored.status, expected.status);
      assert.equal(stored.email, expected.email);
      assert.equal(stored.handle, expected.handle);
      assert.equal(stored.pds_id, expected.pdsId);
      assert.equal(stored.hosting_generation, saving ? 2 : 1);
      assert.deepEqual(JSON.parse(stored.data), expected);
      assert.deepEqual(await readDid(other.did), otherBefore);
      assert.equal(await storage.getHandleClaim(expected.handle), expected.did);
      assert.deepEqual(await storage.getEmailClaim(expected.email), {
        did: expected.did,
        purpose: "primary",
      });
      assert.deepEqual(await db.read("account_departures"), []);
    });
  });
}

test("hosting generation is owned by SQL and advances only on a settled host change", async (t) => {
  const { db, seeded, storage, insert, savePlacement, read, update } =
    await fixture(t);
  const supplied = { hostingGeneration: 71, hosting_generation: 72 };
  await insert({ ...account, ...supplied });
  const initial = await read();
  assert.equal(initial.hosting_generation, 1);
  for (const field of Object.keys(supplied))
    assert.ok(!Object.hasOwn(JSON.parse(initial.data), field), field);
  for (const generation of [0, -1, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(
      update({ hosting_generation: generation }),
      hasFailure("accounts_hosting_generation"),
    );
  if (db.backend === "sqlite")
    await assert.rejects(
      update({ hosting_generation: 1.5 }),
      hasFailure("accounts_hosting_generation"),
    );

  await update({
    data: JSON.stringify({ ...JSON.parse(initial.data), ...supplied }),
  });
  const live = await storage.getByDid(account.did);
  for (const field of Object.keys(supplied))
    assert.ok(!Object.hasOwn(live, field), field);
  for (const status of ["deactivated", "active"]) {
    await storage.saveAccount({
      ...live,
      status,
      ...supplied,
      emailVerified: true,
    });
    const stored = await read();
    assert.equal(stored.status, status);
    assert.equal(stored.hosting_generation, 1);
    assert.equal(JSON.parse(stored.data).emailVerified, true);
    for (const field of Object.keys(supplied))
      assert.ok(!Object.hasOwn(JSON.parse(stored.data), field), field);
  }
  await assert.rejects(
    storage.saveAccount({
      ...live,
      pdsId: destination.id,
      pdsUrl: destination.url,
    }),
    { code: "InvalidAccount" },
  );
  assert.equal((await read()).hosting_generation, 1);

  const revision = await seeded.registry.stageHostWithCredentials(
    {
      host: {
        hostId: source.id,
        serviceDid: source.did,
        publicUrl: source.url,
        internalUrl: source.url,
        order: 0,
      },
      credentials: { inboundToken: randomBytes(32).toString("base64url") },
    },
    1,
    "stage-successor",
  );
  const { attemptId } = await seeded.checks.begin(source.id, revision.revision);
  await seeded.checks.complete(
    source.id,
    revision.revision,
    attemptId,
    passingRegistryObservation,
  );
  await seeded.enrollment.promote(source.id, {
    revision: revision.revision,
    receiptId: attemptId,
    idempotencyKey: "promote-successor",
    configurationApplied: true,
    restartedBeforeCheck: true,
  });
  assert.equal((await read()).hosting_generation, 1);
  const effective = await seeded.registry.readHostRevision(
    source.id,
    revision.revision,
  );
  for (let pass = 0; pass < 2; pass++)
    await seeded.health.complete(
      await seeded.health.claim(
        source.id,
        revision.revision,
        30_000,
        0,
        seeded.policyFor(effective),
      ),
      { publicOk: true, internalOk: true },
    );
  await savePlacement(source);
  assert.equal(
    (await storage.getByDid(account.did)).pdsRevision,
    revision.revision,
  );
  assert.equal((await read()).hosting_generation, 1);

  for (const [host, generation] of [
    [destination, 2],
    [source, 3],
  ]) {
    await savePlacement(host);
    const stored = await read();
    assert.equal(stored.pds_id, host.id);
    assert.equal(stored.hosting_generation, generation);
    assert.equal(stored.sequence, initial.sequence);
  }
  await update({ hosting_generation: Number.MAX_SAFE_INTEGER });
  await assert.rejects(savePlacement(destination), {
    code: "IdentityConflict",
  });
  assert.equal((await read()).hosting_generation, Number.MAX_SAFE_INTEGER);
  assert.equal((await read()).pds_id, source.id);
  assert.deepEqual(await db.read("account_departures"), []);
});

/** The receipt of a synthetic settled departure of the fixture account, and
 * custody records of another account that no receipt may cite. */
async function historicalReceipt(db) {
  const now = await db.databaseTime();
  const foreignDid = `did:plc:${"b".repeat(24)}`;
  await Promise.all([
    ...["genesis", "predecessor", "move", "foreign"].map((cid) =>
      db.insert("custody_operations", {
        did: foreignDid,
        cid,
        operation: "{}",
      }),
    ),
    ...["foreign-pre-sign", "foreign-departure"].map((id) =>
      db.insert("custody_observations", {
        id,
        did: foreignDid,
        directory: "https://plc.example/",
        value: "{}",
      }),
    ),
  ]);
  await db.insert("custody_history", {
    id: "foreign-signed",
    did: foreignDid,
    cid: "move",
    kind: "signed",
    provenance: "fixture",
    at: new Date(now).toISOString(),
  });
  return departureReceipt(db, { did: account.did, source, now });
}

async function insertDestinationAccount(db) {
  const current = {
    ...account,
    pdsId: destination.id,
    pdsUrl: destination.url,
    pdsRevision: 1,
  };
  await db.insert("accounts", {
    did: current.did,
    email: current.email,
    handle: current.handle,
    status: current.status,
    pds_id: current.pdsId,
    sequence: 1,
    hosting_generation: 2,
    data: JSON.stringify(current),
  });
}

test("departure schema retains historical placement, and the reference proof reads each receipt with its settlement", async (t) => {
  const { db } = await fixture(t);
  // Isolate the historical reference from any retained placement reservation.
  await insertDestinationAccount(db);
  const assertHostClear = (host) =>
    db.transact(() => assertNoPdsHostReferences(db, host.id));
  await assertHostClear(source);
  await assertHostClear(unrelated);
  const receipt = await historicalReceipt(db);
  const insertReceipt = (overrides = {}) =>
    db.insert("account_departures", { ...receipt, ...overrides });
  for (const [column, value] of Object.entries({
    source_host_id: "missing-host",
    source_saved_revision: 99,
    source_effective_revision: 99,
    placement_anchor_cid: "foreign",
    predecessor_cid: "foreign",
    move_cid: "foreign",
    registration_operation_id: "missing",
    signing_operation_id: "missing",
    settlement_operation_id: "missing",
    signing_event_id: "missing",
    pre_sign_observation_id: "missing",
    observation_id: "missing",
  }))
    await assert.rejects(
      insertReceipt({ [column]: value }),
      hasFailure("foreign key"),
      column,
    );
  // Cross-DID custody history/observations and non-account DIDs are rejected.
  for (const [label, overrides] of [
    ["cross-did signing_event_id", { signing_event_id: "foreign-signed" }],
    [
      "cross-did pre_sign_observation_id",
      { pre_sign_observation_id: "foreign-pre-sign" },
    ],
    ["cross-did observation_id", { observation_id: "foreign-departure" }],
    [
      "missing account did",
      {
        did: `did:plc:${"b".repeat(24)}`,
        signing_event_id: "foreign-signed",
        pre_sign_observation_id: "foreign-pre-sign",
        observation_id: "foreign-departure",
      },
    ],
  ])
    await assert.rejects(
      insertReceipt(overrides),
      hasFailure("foreign key"),
      label,
    );
  for (const [column, constraint] of [
    ["hosting_generation", "departure_hosting_generation"],
    ["verifier_policy_generation", "departure_verifier_policy_generation"],
    ["settlement_fence", "departure_settlement_fence"],
    ["proof_version", "departure_proof_version"],
  ]) {
    for (const invalid of [0, -1, Number.MAX_SAFE_INTEGER + 1])
      await assert.rejects(
        insertReceipt({ [column]: invalid }),
        hasFailure(constraint),
        `${column}=${invalid}`,
      );
    if (db.backend === "sqlite")
      for (const nonInteger of [1.5, "1.5", "not-an-int"])
        await assert.rejects(
          insertReceipt({ [column]: nonInteger }),
          hasFailure(constraint),
          `${column}=${JSON.stringify(nonInteger)}`,
        );
  }
  for (const invalid of [
    { before_read_at_ms: -1 },
    { before_read_at_ms: receipt.inactive_read_at_ms + 1 },
    { inactive_read_at_ms: receipt.after_read_at_ms + 1 },
    { after_read_at_ms: receipt.cutoff_at_ms + 1 },
    { cutoff_at_ms: Number.MAX_SAFE_INTEGER + 1 },
  ])
    await assert.rejects(
      insertReceipt(invalid),
      hasFailure("departure_sample_order"),
    );
  if (db.backend === "sqlite") {
    const ordered = {
      before_read_at_ms: 10,
      inactive_read_at_ms: 20,
      after_read_at_ms: 30,
      cutoff_at_ms: 40,
    };
    for (const column of Object.keys(ordered))
      for (const nonInteger of [ordered[column] + 0.5, "1.5", "not-an-int"])
        await assert.rejects(
          insertReceipt({ ...ordered, [column]: nonInteger }),
          hasFailure("departure_sample_order"),
          `${column}=${JSON.stringify(nonInteger)}`,
        );
  }
  const nullableColumns = new Set([
    "signer_key",
    "signing_operation_id",
    "signing_event_id",
    "pre_sign_observation_id",
  ]);
  for (const column of Object.keys(receipt)) {
    if (nullableColumns.has(column)) continue;
    await assert.rejects(
      insertReceipt({ [column]: null }),
      hasFailure(db.backend === "sqlite" ? "not null" : "not-null"),
      column,
    );
  }
  // custody_kind and mutual-exclusivity CHECK constraints are enforced by SQL.
  for (const invalidKind of ["operator-offline", "unknown", ""])
    await assert.rejects(
      insertReceipt({ custody_kind: invalidKind }),
      hasFailure("departure_custody_kind"),
      `custody_kind=${JSON.stringify(invalidKind)}`,
    );
  const sampleSignerKey =
    "did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme";
  for (const [label, invalid] of [
    [
      "cooperative missing signing_operation_id",
      { signing_operation_id: null },
    ],
    ["cooperative missing signing_event_id", { signing_event_id: null }],
    [
      "cooperative missing pre_sign_observation_id",
      { pre_sign_observation_id: null },
    ],
    ["cooperative with signer_key", { signer_key: sampleSignerKey }],
    [
      "user-key-signed missing signer_key",
      {
        custody_kind: "user-key-signed",
        signer_key: null,
        signing_operation_id: null,
        signing_event_id: null,
        pre_sign_observation_id: null,
      },
    ],
    [
      "user-key-signed empty signer_key",
      {
        custody_kind: "user-key-signed",
        signer_key: "",
        signing_operation_id: null,
        signing_event_id: null,
        pre_sign_observation_id: null,
      },
    ],
    [
      "user-key-signed with signing_operation_id",
      {
        custody_kind: "user-key-signed",
        signer_key: sampleSignerKey,
        signing_event_id: null,
        pre_sign_observation_id: null,
      },
    ],
    [
      "user-key-signed with signing_event_id",
      {
        custody_kind: "user-key-signed",
        signer_key: sampleSignerKey,
        signing_operation_id: null,
        pre_sign_observation_id: null,
      },
    ],
    [
      "user-key-signed with pre_sign_observation_id",
      {
        custody_kind: "user-key-signed",
        signer_key: sampleSignerKey,
        signing_operation_id: null,
        signing_event_id: null,
      },
    ],
  ])
    await assert.rejects(
      insertReceipt(invalid),
      hasFailure("departure_custody_provenance"),
      label,
    );
  await insertReceipt();
  assert.deepEqual(await db.read("account_departures"), [receipt]);
  await assert.rejects(insertReceipt(), hasFailure("unique"));
  // A user-key-signed receipt with null cooperative columns and non-empty signer_key inserts cleanly.
  const userSignedReceipt = {
    ...receipt,
    hosting_generation: 3,
    custody_kind: "user-key-signed",
    signer_key: sampleSignerKey,
    signing_operation_id: null,
    signing_event_id: null,
    pre_sign_observation_id: null,
  };
  await insertReceipt(userSignedReceipt);
  assert.deepEqual(
    (await db.read("account_departures")).find(
      (row) => row.hosting_generation === 3,
    ),
    userSignedReceipt,
  );
  await db.remove(
    "account_departures",
    eq(db.tables.account_departures.hosting_generation, 3),
  );
  await assert.rejects(
    db.remove("accounts", eq(db.tables.accounts.did, receipt.did)),
    hasFailure("foreign key"),
  );
  // The key is the pair: neither column is unique on its own.
  const second = {
    did: `did:plc:${"c".repeat(24)}`,
    email: "second@example.test",
    handle: "second.example.test",
    pdsId: destination.id,
    pdsUrl: destination.url,
    pdsRevision: 1,
    status: "active",
  };
  await db.insert("accounts", {
    did: second.did,
    email: second.email,
    handle: second.handle,
    status: second.status,
    pds_id: second.pdsId,
    sequence: 2,
    hosting_generation: 2,
    data: JSON.stringify(second),
  });
  for (const cid of ["genesis", "predecessor", "move"])
    await db.insert("custody_operations", {
      did: second.did,
      cid,
      operation: "{}",
    });
  for (const id of ["second-pre-sign", "second-departure"])
    await db.insert("custody_observations", {
      id,
      did: second.did,
      directory: "https://plc.example/",
      value: "{}",
    });
  await db.insert("custody_history", {
    id: "second-signed",
    did: second.did,
    cid: "move",
    kind: "signed",
    provenance: "fixture",
    at: receipt.inactive_deactivated_at,
  });
  // Reusing another DID's custody history/observations is rejected.
  await assert.rejects(
    insertReceipt({ did: second.did }),
    hasFailure("foreign key"),
  );
  const secondReceipt = {
    ...receipt,
    did: second.did,
    signing_event_id: "second-signed",
    pre_sign_observation_id: "second-pre-sign",
    observation_id: "second-departure",
  };
  await insertReceipt({ hosting_generation: 2 });
  await insertReceipt(secondReceipt);
  const receipts = [
    receipt,
    { ...receipt, hosting_generation: 2 },
    secondReceipt,
  ];
  const keyOf = (row) => `${row.did} ${row.hosting_generation}`;
  await assert.rejects(
    db.remove(
      "custody_observations",
      eq(db.tables.custody_observations.id, receipt.observation_id),
    ),
    hasFailure("foreign key"),
  );
  // The reference proof reads every receipt together with the operation that
  // settled its departure. These receipts name an operation of no decoded
  // kind, so the proof cannot read the authority and clears no host.
  for (const host of [source, unrelated]) {
    const receiptReads = [];
    const observed = {
      ...db,
      async read(table, options) {
        const rows = await db.read(table, options);
        if (table === "account_departures") receiptReads.push(rows.length);
        return rows;
      },
    };
    await assert.rejects(
      db.transact(() => assertNoPdsHostReferences(observed, host.id)),
      { message: /^PdsEnrollmentReferencesUnmapped$/ },
      host.id,
    );
    assert.deepEqual(receiptReads, [receipts.length]);
  }
  const stored = new Map(
    (await db.read("account_departures")).map((row) => [keyOf(row), row]),
  );
  assert.equal(stored.size, receipts.length);
  for (const expected of receipts)
    assert.deepEqual(stored.get(keyOf(expected)), expected);
});

test("enrollment guard fails closed on undecoded departure receipts regardless of aliases or refusing kinds", async (t) => {
  const { db } = await fixture(t);
  await insertDestinationAccount(db);
  const receipt = await historicalReceipt(db);
  await db.insert("account_departures", receipt);
  const whereReceipt = eq(db.tables.account_departures.did, receipt.did);
  const checkHost = (host, refusing) =>
    db.transact(() => assertNoPdsHostReferences(db, host.id, refusing));

  for (const [host, refusing] of [
    [source, undefined],
    [source, new Set(["retention"])],
    [source, new Set(["placement", "history"])],
    [unrelated, undefined],
  ]) {
    await assert.rejects(checkHost(host, refusing), {
      message: /^PdsEnrollmentReferencesUnmapped$/,
    });
  }

  for (const override of [
    { source_service_did: unrelated.did },
    { source_plc_endpoint: unrelated.url },
    { inactive_request_origin: new URL(unrelated.url).origin },
    { source_service_did: "not-a-did" },
    { source_plc_endpoint: "http://source.example/" },
    { inactive_request_origin: "not-a-url" },
  ]) {
    await db.update("account_departures", override, whereReceipt);
    await assert.rejects(checkHost(source), {
      message: /^PdsEnrollmentReferencesUnmapped$/,
    });
    await assert.rejects(checkHost(unrelated, new Set(["placement"])), {
      message: /^PdsEnrollmentReferencesUnmapped$/,
    });
    await db.update("account_departures", receipt, whereReceipt);
  }
});

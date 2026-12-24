import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import assert from "node:assert/strict";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { eq } from "drizzle-orm";
import {
  completedDrainMove,
  countSigns,
  createAccountCalls,
  destinationRefusal,
  drainMove,
  effects,
  fixture,
  sourceChecks,
  takeDownBeforeAdmission,
  userMove,
} from "../support/migration-fixture.mjs";

test("a saved unfinished drain move that is no longer the account's current move is a conflict with no effect", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /connection loss/,
  );
  await f.db.delete("migration:operations", `migrate:${f.row.did}`);
  const before = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationConflict",
    message: "Saved migration changed",
  });
  assert.equal(await effects(f), before);
});

test("a drain move whose source and destination are the same host is refused with no effect", async (t) => {
  const f = await fixture(t);
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(
      drainMove(f, { sourcePdsId: "pds1", targetPdsId: "pds1" }),
    ),
    { error: "InvalidPds", status: 400 },
  );
  assert.equal(await effects(f), before);
  assert.deepEqual(f.state.calls, []);
});

test("a drain move for an account with another account operation pending is refused with no effect", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.accounts.ownership.run(
      f.row.did,
      { kind: "status", request: { status: "deactivated" } },
      async () => {
        await f.accounts.ownership.checkpoint(
          "status-pending",
          { status: "deactivated" },
          true,
        );
        throw new Error("interrupted status change");
      },
    ),
    /interrupted status change/,
  );
  const before = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationPending",
    status: 409,
  });
  assert.deepEqual(f.state.calls, sourceChecks);
  f.state.calls.length = 0;
  assert.equal(await effects(f), before);
  assert.deepEqual(await f.db.list("migration:history"), []);
});

test("replaying a completed drain move after the account moved on under another id answers the saved move with no effect", async (t) => {
  const f = await fixture(t, { thirdHost: true });
  const first = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(first, completedDrainMove(f));
  const onward = await f.migration.moveForDrain(
    drainMove(f, {
      sourcePdsId: "pds2",
      targetPdsId: "pds3",
      transferId: "transfer-2",
      drainId: "drain-2",
    }),
  );
  assert.deepEqual(onward, {
    ...completedDrainMove(f, "transfer-2"),
    pdsId: "pds3",
  });
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds3");
  const before = await effects(f);
  const operations = JSON.stringify(await f.db.read("authority_operations"));
  const replay = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(replay, first);
  assert.equal(await effects(f), before, "no PDS call and no stored change");
  assert.equal(
    JSON.stringify(await f.db.read("authority_operations")),
    operations,
    "no account operation was admitted",
  );
});

test("the retirement report reads the journal a real drain move writes", async (t) => {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { readRetirementBlockers } =
    await import("../../dist/src/database/drizzle/pds-retirement-blockers.js");
  const f = await fixture(t);
  // This fixture keeps its account in a key-value double. The report reads the
  // `accounts` table that the product's storage writes, so the move reads and
  // saves its account through that storage. Placement admission is not what
  // is under test here.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  assert.deepEqual(
    await f.migration.moveForDrain(drainMove(f)),
    completedDrainMove(f),
  );
  const source = await readRetirementBlockers(f.db, "pds1");
  // The journal says the move left pds1 and completed.
  assert.equal(source.retention.retainedSources, 1);
  assert.deepEqual(source.samples.retainedSources, [f.row.did]);
  assert.equal(source.operations.outboundMoves, 0);
  assert.deepEqual(source.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  const target = await readRetirementBlockers(f.db, "pds2");
  assert.equal(target.retention.retainedSources, 0);
  assert.deepEqual(target.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.deepEqual(target.samples.placements, [f.row.did]);
});

test("the drain worker moves a host's account with the real move and store, and completes the run after one PLC operation", async (t) => {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { createPdsDrainStore } =
    await import("../../dist/src/database/drizzle/pds-drain.js");
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const f = await fixture(t);
  // As in the retirement report test above: the drain store lists the
  // `accounts` table, so the move reads and saves its account through the
  // product storage that writes it.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const run = await drains.start("pds1", {
    revision: 1,
    expectedLifecycleVersion: 1,
    targetHostId: "pds2",
    commandKey: "drain-pds1",
  });
  assert.deepEqual(run.counts, {
    pending: 1,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  const predecessor = f.getCurrent();
  const log = (await f.accounts.plcClient.getAuditableLog()).length;
  const counter = countSigns(f);
  const drainHosts = createHostDrainer({
    hosts: async () => [{ hostId: "pds2" }, { hostId: "pds1" }],
    drains,
    move: (input) => f.migration.moveForDrain(input),
    transferStatus: (id) => f.migration.transferStatus(id),
    abandon: (id) => f.migration.abandonUnstarted(id),
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
  for (
    let pass = 0;
    pass < 3 && (await drains.read("pds1")).state === "active";
    pass++
  )
    await drainHosts();
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  // One move, and the item names it.
  const history = (await f.db.list("migration:history")).map(
    (entry) => entry.value,
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].phase, "complete");
  assert.deepEqual(history[0].authorization, {
    kind: "host-drain",
    drainId: run.id,
  });
  const items = await f.db.read("pds_host_drain_items");
  assert.equal(items.length, 1);
  assert.deepEqual(
    [
      items[0].did,
      items[0].state,
      items[0].transfer_id,
      items[0].last_error_code,
    ],
    [f.row.did, "complete", history[0].id, null],
  );
  // The account is on the destination, as the owner's own move leaves it.
  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.equal(f.getProofUsed(), false);
  assert.equal(createAccountCalls(f), 1);
  // Exactly one PLC operation was added: the head extends the predecessor and
  // is the journaled operation.
  assert.equal(counter.signs, 1);
  assert.equal((await f.accounts.plcClient.getAuditableLog()).length, log + 1);
  const head = f.getCurrent();
  assert.equal(head.prev, String(await cidForCbor(predecessor)));
  assert.deepEqual(head, history[0].plcOp);
});

// A drain move is admitted by its run.
test("a drain move whose run does not admit it is refused before anything is written", async (t) => {
  const f = await fixture(t);
  const asked = [];
  f.authorizeDrainMove = async (input) => {
    asked.push(input);
    throw new Error("PdsDrainConflict");
  };
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /PdsDrainConflict/,
  );
  assert.deepEqual(asked, [
    { drainId: "drain-1", did: f.row.did, transferId: "transfer-1" },
  ]);
  assert.deepEqual(f.state.calls, sourceChecks);
  f.state.calls.length = 0;
  assert.equal(await effects(f), before);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

test("a drain move is refused before anything is written when the migration has nobody to ask about its run", async (t) => {
  // A migration built without the drain store's answer admits no drain move.
  const f = await fixture(t, { drainAdmission: false });
  const untouched = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "PdsDrainConflict",
    status: 409,
  });
  assert.equal(await effects(f), untouched);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

test("a drain move fails closed before anything is written when accounts lacks readCurrentDepartureHold", async (t) => {
  const f = await fixture(t);
  delete f.accounts.readCurrentDepartureHold;
  const untouched = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "PdsDrainConflict",
    status: 409,
  });
  assert.equal(await effects(f), untouched);
  assert.deepEqual(f.state.calls, []);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
});

/** The fixture with its account in the `accounts` table that the drain store
 * lists, and a real drain store whose answer the move asks. `asked` records
 * every admission the move asks for. `startDrain` starts a run on pds1, to
 * pds2 unless told otherwise. With `thirdHost` a third PDS, pds3, is
 * registered. */
async function drainStoreFixture(t, { thirdHost = false } = {}) {
  const { createAccountStorage } =
    await import("../../dist/src/database/drizzle/account-storage.js");
  const { createPdsDrainStore } =
    await import("../../dist/src/database/drizzle/pds-drain.js");
  const f = await fixture(t, { thirdHost });
  // As in the retirement report test: the drain store lists the `accounts`
  // table, so the move reads and saves its account through the product
  // storage that writes it.
  const storage = createAccountStorage(f.db, async () => true);
  await storage.insertAccount(f.row);
  f.accounts.get = (did) => storage.getByDid(did);
  f.accounts.save = (row) => storage.saveAccount(row);
  const drains = createPdsDrainStore(f.db, f.registryLifecycle);
  const asked = [];
  f.authorizeDrainMove = (input) => {
    asked.push(input);
    return drains.assertAdmitted(input.drainId, input.did, input.transferId);
  };
  const startDrain = async (commandKey, targetHostId = "pds2") =>
    drains.start("pds1", {
      revision: 1,
      expectedLifecycleVersion: (await f.registryClient.readHost("pds1"))
        .lifecycleVersion,
      targetHostId,
      commandKey,
    });
  return { f, drains, asked, startDrain };
}

test("with the real drain store a new move is refused once its run is cancelled, and a move that already exists is resumed after the cancel and ends its item complete", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, asked, startDrain } = await drainStoreFixture(t);
  const did = f.row.did;
  // Admitted, then cancelled before the move wrote anything.
  const first = await startDrain("drain-pds1");
  await drains.recordAdmitted(first.id, did, "transfer-1");
  await drains.cancel("pds1", first.id, first.version);
  const refused = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f, { drainId: first.id })),
    /PdsDrainConflict/,
  );
  assert.deepEqual(asked, [
    { drainId: first.id, did, transferId: "transfer-1" },
  ]);
  assert.deepEqual(f.state.calls, sourceChecks);
  f.state.calls.length = 0;
  assert.equal(await effects(f), refused);

  // A new run. Its move is admitted by the store and starts, then stops
  // unfinished once its journal is written.
  const second = await startDrain("drain-pds1-again");
  const move = () =>
    f.migration.moveForDrain(
      drainMove(f, { drainId: second.id, transferId: "transfer-2" }),
    );
  await drains.recordAdmitted(second.id, did, "transfer-2");
  asked.length = 0;
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  let stopped = false;
  signer.signManagedMove = (...args) =>
    original(...args.slice(0, -1), async (...saved) => {
      await args.at(-1)(...saved);
      if (!stopped) {
        stopped = true;
        throw new Error("stopped after the signed journal");
      }
    });
  await assert.rejects(move(), /stopped after the signed journal/);
  assert.deepEqual(asked, [
    { drainId: second.id, did, transferId: "transfer-2" },
  ]);
  assert.equal(
    (await f.migration.transferStatus("transfer-2")).phase,
    "authorized",
  );
  // The cancel leaves that item to finish.
  const cancelled = await drains.cancel("pds1", second.id, second.version);
  assert.equal(cancelled.finishing, 1);
  // The store would refuse the move now. The move that exists is not asked.
  f.authorizeDrainMove = async () => {
    throw new Error("asked again");
  };
  assert.deepEqual(await move(), completedDrainMove(f, "transfer-2"));
  assert.equal((await f.accounts.get(did)).pdsId, "pds2");
  // The worker's pass over the cancelled run records what became of the item.
  const drainHosts = createHostDrainer({
    hosts: async () => [{ hostId: "pds1" }],
    drains,
    move: async () => {
      throw new Error("nothing may be started for a cancelled run");
    },
    transferStatus: (id) => f.migration.transferStatus(id),
    abandon: (id) => f.migration.abandonUnstarted(id),
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
  await drainHosts();
  const after = await drains.read("pds1");
  assert.equal(after.state, "cancelled");
  assert.equal(after.version, second.version + 1);
  assert.equal(after.finishing, 0);
  assert.deepEqual(after.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  const item = (await f.db.read("pds_host_drain_items")).find(
    (stored) => stored.drain_id === second.id,
  );
  assert.deepEqual(
    [item.state, item.transfer_id, item.last_error_code],
    ["complete", "transfer-2", null],
  );
  assert.equal(createAccountCalls(f), 1);
});

// Pauses the nth read of one account until released; the earlier reads pass.
// The account row is read after the pause, as a caller would see it then.
const holdAccountRead = (t, f, did, readNumber) => {
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  let reads = 0;
  t.mock.method(f.accounts, "get", async (queried) => {
    if (queried === did && ++reads === readNumber) {
      held.resolve();
      await release.promise;
    }
    return await f.db.get("accounts", queried);
  });
  return { held: held.promise, release: () => release.resolve() };
};

test("a transfer id taken by another account between planning and admission is a conflict and keeps the first record", async (t) => {
  const f = await fixture(t);
  const other = {
    ...f.row,
    did: "did:plc:other",
    handle: "bob.entryway.atmosbox.test",
    email: "bob@example.com",
  };
  await f.db.set("accounts", other.did, other);
  f.state.dids.add(other.did);
  const hold = holdAccountRead(t, f, other.did, 2);
  // The second account plans with a free id, then stops before its admission.
  const second = f.migration.moveForDrain(drainMove(f, { did: other.did }));
  await hold.held;
  const first = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(first, completedDrainMove(f));
  const record = await f.db.get("migration:history", "transfer-1");
  const before = await effects(f);
  hold.release();
  await assert.rejects(second, {
    error: "OperationConflict",
    message: "The transfer id was already used",
    status: 409,
  });
  assert.deepEqual(
    await f.db.get("migration:history", "transfer-1"),
    record,
    "the first move's record is kept",
  );
  assert.deepEqual(
    (await f.db.list("migration:history")).map(({ value }) => value.id),
    ["transfer-1"],
  );
  assert.equal((await f.migration.transferStatus("transfer-1")).did, f.row.did);
  assert.deepEqual(await f.db.get("accounts", other.did), other);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  await f.migration.moveForDrain(drainMove(f));
  assert.equal(await effects(f), before, "the first move still replays");
});

test("a repeated drain move whose account completed it after the history was read answers the saved move", async (t) => {
  const f = await fixture(t);
  const hold = holdAccountRead(t, f, f.row.did, 1);
  const input = drainMove(f, { transferId: "transfer-2" });
  // This call reads no history for the id, then stops before planning.
  const late = f.migration.moveForDrain(input);
  await hold.held;
  const first = await f.migration.moveForDrain(input);
  assert.deepEqual(first, completedDrainMove(f, "transfer-2"));
  const before = await effects(f);
  hold.release();
  assert.deepEqual(await late, first);
  assert.equal(await effects(f), before, "no PDS call and no stored change");
  assert.equal((await f.db.list("migration:history")).length, 1);
});

// Giving up a move that has not started, after a drain is cancelled.

/** Stops a drain move the moment its destination has answered its probe, as a
 * crash between that answer and the next step would. Nothing but the probe
 * has run. Returns the move's saved journal entry, still unfinished. */
async function stopAfterProbe(f, input = drainMove(f)) {
  const created = createAccountCalls(f);
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  try {
    await assert.rejects(
      f.migration.moveForDrain(input),
      /crash after the probe/,
    );
  } finally {
    client.getLastOp = getLastOp;
  }
  const saved = await f.db.get("migration:history", input.transferId);
  const attempts = f.db.tables.external_operation_attempts;
  assert.deepEqual(
    (
      await f.db.read("external_operation_attempts", {
        where: eq(attempts.operation_id, saved.authorityOperationId),
      })
    ).map((attempt) => [attempt.step, attempt.state]),
    [["probe-target", "acknowledged"]],
  );
  assert.equal(createAccountCalls(f), created);
  return saved;
}

/** What an abandoned move leaves behind: in both journal namespaces it ended
 * `refused` with `abandoned`, its reservation is released, its DID's transfer
 * claim is gone, and its authority operation is complete. */
async function assertAbandoned(f, transferId) {
  const saved = await f.db.get("migration:history", transferId);
  assert.equal(saved.phase, "refused");
  assert.equal(saved.abandoned, true);
  assert.deepEqual(
    await f.db.get("migration:operations", `migrate:${saved.did}`),
    saved,
    "both journal namespaces hold the same refused move",
  );
  const reservations = f.db.tables.pds_placement_reservations;
  assert.deepEqual(
    (
      await f.db.read("pds_placement_reservations", {
        where: eq(reservations.operation_id, saved.authorityOperationId),
      })
    ).map((reservation) => reservation.state),
    ["released"],
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  const operations = f.db.tables.authority_operations;
  const [operation] = await f.db.read("authority_operations", {
    where: eq(operations.id, saved.authorityOperationId),
  });
  assert.equal(operation.state, "complete");
  assert.equal(operation.pending, false);
  assert.deepEqual(await f.db.read("operation_admissions"), []);
}

/** The columns the ownership layer rewrites whenever an authority operation is
 * taken. An abandon takes the move's operation before it answers `kept`. */
const ownerColumns = [
  "worker_id",
  "attempt_id",
  "fence",
  "attempt_count",
  "lease_expires_at",
  "updated_at",
  "last_error_code",
];

const byText = (a, b) =>
  Number(JSON.stringify(a) > JSON.stringify(b)) -
  Number(JSON.stringify(a) < JSON.stringify(b));

/** Every row of every table, as text, to compare a database before and after
 * a call that must change nothing. */
async function everyTable(db) {
  const all = {};
  for (const table of Object.keys(db.tables)) {
    all[table] = (await db.read(table))
      .map((row) =>
        table === "authority_operations"
          ? Object.fromEntries(
              Object.entries(row).filter(
                ([column]) => !ownerColumns.includes(column),
              ),
            )
          : row,
      )
      .sort(byText);
  }
  return JSON.stringify(all);
}

/** The four custody tables, as text. */
const custodyTables = async (f) =>
  JSON.stringify(
    await Promise.all(
      [
        "custody_observations",
        "custody_history",
        "custody_operations",
        "migration_custody_inventory",
      ].map((table) => f.db.read(table)),
    ),
  );

// Once without the custody observation the product's accounts record before
// a move signs, and once with it. The observation is the one trace an abandon
// keeps on purpose, and the DID must move again all the same.
for (const observeCustody of [false, true])
  test(`a move stopped after its acknowledged probe is abandoned, ${observeCustody ? "with" : "without"} the custody observation the move recorded: its reservation and its claim are released, its journal is refused and abandoned, its authority operation is complete, and nothing reaches a PDS or the directory; the DID then moves to the same destination and back`, async (t) => {
    const f = await fixture(t, { observeCustody });
    await stopAfterProbe(f);
    const account = await f.accounts.get(f.row.did);
    const calls = f.state.calls.length;
    const directory = f.accounts.plcClient;
    let reads = 0;
    for (const method of ["getLastOp", "getAuditableLog"]) {
      const read = directory[method];
      directory[method] = async (...args) => {
        reads++;
        return read(...args);
      };
    }
    const custody = await custodyTables(f);
    assert.equal(
      JSON.parse(custody)[0].length > 0,
      observeCustody,
      "an observation is recorded only when the fixture observes custody",
    );
    assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
    assert.equal(f.state.calls.length, calls, "nothing was sent to either PDS");
    assert.equal(reads, 0, "nothing was sent to the directory");
    assert.equal(await custodyTables(f), custody);
    await assertAbandoned(f, "transfer-1");
    assert.deepEqual(await f.accounts.get(f.row.did), account);
    // A later ordinary move of that DID to the same destination succeeds, ...
    f.newProof("pds2");
    assert.equal(
      (await f.migration.importAccount(f.actor, userMove(f))).status,
      "complete",
    );
    // ... and so does a later move back to its first host. The abandoned move
    // is not a departure from it.
    assert.deepEqual(
      await f.migration.moveForDrain(
        drainMove(f, {
          sourcePdsId: "pds2",
          targetPdsId: "pds1",
          transferId: "transfer-2",
          drainId: "drain-2",
        }),
      ),
      { ...completedDrainMove(f, "transfer-2"), pdsId: "pds1" },
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  });

test("a move back to a retained host that had saved its return intent is abandoned, and a later move back to that host succeeds", async (t) => {
  const f = await fixture(t);
  await f.migration.moveForDrain(drainMove(f));
  const back = (transferId) =>
    drainMove(f, {
      sourcePdsId: "pds2",
      targetPdsId: "pds1",
      transferId,
      drainId: `drain-${transferId}`,
    });
  // The way back stops once it has read the retained host and saved what it
  // saw, before anything was signed.
  const returning = await stopAfterProbe(f, back("transfer-2"));
  assert.equal(returning.phase, "return-pending");
  assert.ok(returning.returnIntent);
  assert.equal(await f.migration.abandonUnstarted("transfer-2"), "abandoned");
  await assertAbandoned(f, "transfer-2");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.deepEqual(await f.migration.moveForDrain(back("transfer-3")), {
    ...completedDrainMove(f, "transfer-3"),
    pdsId: "pds1",
  });
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
});

test("a move whose probe attempt was rejected is abandoned the same way", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  const attempts = f.db.tables.external_operation_attempts;
  await f.db.update(
    "external_operation_attempts",
    {
      state: "rejected",
      result: JSON.stringify({
        status: 400,
        error: "InvalidRequest",
        reason: "invalid-signature",
      }),
    },
    eq(attempts.operation_id, saved.authorityOperationId),
  );
  assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
  await assertAbandoned(f, "transfer-1");
});

for (const [when, options, refuse, probes, replay] of [
  [
    "before its probe",
    { drainAfterReserve: true },
    (f) => f.migration.importAccount(f.actor, userMove(f)),
    [],
    destinationRefusal,
  ],
  [
    "after its probe",
    { drainAfterProbe: true },
    (f) => f.migration.moveForDrain(drainMove(f)),
    ["probe-target"],
    { error: "OperationConflict", status: 409 },
  ],
])
  test(`a move the destination refused after admission, ${when}, is abandoned, and its DID moves once the destination is enabled again`, async (t) => {
    const f = await fixture(t, options);
    await assert.rejects(refuse(f), { error: "PdsLifecycleIneligible" });
    const saved = await f.db.get(
      "migration:operations",
      `migrate:${f.row.did}`,
    );
    assert.notEqual(saved.phase, "refused", "the move is left unfinished");
    const [reservation] = await f.db.read("pds_placement_reservations");
    assert.equal(reservation.state, "refused");
    // After the probe the destination refused the key reservation itself: the
    // saved dispatch input names it, and no attempt of it was recorded.
    if (when === "after its probe")
      assert.match(reservation.dispatch_input, /reserve-target-key:/);
    const attempts = f.db.tables.external_operation_attempts;
    assert.deepEqual(
      (
        await f.db.read("external_operation_attempts", {
          where: eq(attempts.operation_id, saved.authorityOperationId),
        })
      ).map((attempt) => attempt.step),
      probes,
    );
    await f.registryLifecycle.transition("pds2", "enable", 1, 2, "enable");
    assert.equal(await f.migration.abandonUnstarted(saved.id), "abandoned");
    await assertAbandoned(f, saved.id);
    // The spent id still answers as a refused id, and starts nothing.
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f, { transferId: saved.id })),
      replay,
    );
    // A later move of the DID succeeds.
    f.newProof("pds2");
    assert.equal(
      (await f.migration.importAccount(f.actor, userMove(f))).status,
      "complete",
    );
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  });

/** Stops a drain move after its probe and writes `changes` into its journal,
 * in both namespaces. */
const rewriteJournal = async (f, changes) => {
  const saved = await stopAfterProbe(f);
  const rewritten = { ...saved, ...changes };
  await f.db.set("migration:history", saved.id, rewritten);
  await f.db.set("migration:operations", `migrate:${f.row.did}`, rewritten);
};

/** Moves that cannot be given up, each as a test leaves it. */
const startedMoves = [
  {
    name: "its probe attempt is still dispatched",
    prepare: async (f) => {
      f.state.failures.set("probe-loss", true);
      await assert.rejects(f.migration.moveForDrain(drainMove(f)));
    },
  },
  {
    name: "its probe attempt is recovery-approved",
    prepare: async (f) => {
      f.state.failures.set("probe-loss", true);
      await assert.rejects(f.migration.moveForDrain(drainMove(f)));
      await f.recover("observe");
    },
  },
  {
    name: "a reserve-target-key attempt exists",
    prepare: async (f) => {
      f.state.failures.set("pds2/com.atproto.server.reserveSigningKey", true);
      await assert.rejects(
        f.migration.moveForDrain(drainMove(f)),
        /connection loss/,
      );
    },
  },
  {
    name: "its journal holds a signed operation",
    prepare: (f) =>
      rewriteJournal(f, { plcOp: f.getCurrent(), plcOpCid: "signed" }),
  },
  {
    name: "its journal says it is complete",
    prepare: (f) => rewriteJournal(f, { phase: "complete" }),
  },
  {
    name: "its journal says it was refused",
    prepare: (f) => rewriteJournal(f, { phase: "refused" }),
  },
  {
    name: "it is complete",
    prepare: (f) => f.migration.moveForDrain(drainMove(f)),
  },
  {
    name: "its id names no move",
    transferId: "transfer-none",
    prepare: async () => {},
  },
  {
    name: "its account is on another host",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.set("accounts", f.row.did, { ...f.row, pdsId: "pds2" });
    },
  },
  {
    name: "its account no longer has the status it had at admission",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.set("accounts", f.row.did, {
        ...f.row,
        status: "deactivated",
      });
    },
  },
  {
    name: "it is no longer its account's current move",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.delete("migration:operations", `migrate:${f.row.did}`);
    },
  },
  {
    name: "its DID's transfer claim is gone",
    prepare: async (f) => {
      await stopAfterProbe(f);
      await f.db.remove(
        "active_did_transfers",
        eq(f.db.tables.active_did_transfers.did, f.row.did),
      );
    },
  },
];

for (const { name, transferId = "transfer-1", prepare } of startedMoves)
  test(`a move is kept, with nothing changed, when ${name}`, async (t) => {
    const f = await fixture(t);
    await prepare(f);
    const before = await everyTable(f.db);
    const calls = f.state.calls.length;
    assert.equal(await f.migration.abandonUnstarted(transferId), "kept");
    assert.equal(await everyTable(f.db), before);
    assert.equal(f.state.calls.length, calls);
  });

test("a move is kept while another worker holds its operation, and is abandoned once that worker has let go of it", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  const other = createOperationOwnership({
    store: createOperationOwnershipStore(f.db),
  });
  let letGo;
  const held = new Promise((resolve) => {
    letGo = resolve;
  });
  let hasTaken;
  const taken = new Promise((resolve) => {
    hasTaken = resolve;
  });
  const holding = other.resumePending(
    saved.did,
    saved.authorityOperationId,
    { kind: "managed-migration", request: { targetPdsId: saved.targetPdsId } },
    async () => {
      hasTaken();
      await held;
    },
  );
  await Promise.race([taken, holding]);
  try {
    const before = await everyTable(f.db);
    assert.equal(await f.migration.abandonUnstarted("transfer-1"), "kept");
    assert.equal(await everyTable(f.db), before);
  } finally {
    letGo();
    await holding;
  }
  assert.equal(await f.migration.abandonUnstarted("transfer-1"), "abandoned");
  await assertAbandoned(f, "transfer-1");
});

// Two workers on two connections: PostgreSQL only. A held pass that a failed
// assertion leaves pending fails at the runner's per-test limit
// (DATABASE_CONTRACT_TEST_TIMEOUT_MS) instead of hanging the suite.
const postgresqlOnly = {
  skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql",
};

test(
  "on two connections an abandon cannot take a move's operation while a resume holds it: the resume finishes the move and nothing of the abandon remains",
  postgresqlOnly,
  async (t) => {
    const f = await fixture(t);
    await stopAfterProbe(f);
    // The resume parks after its probe, where the move could still be given
    // up if the abandon could reach it.
    const client = f.accounts.plcClient;
    const getLastOp = client.getLastOp;
    let parked;
    const parking = new Promise((resolve) => {
      parked = resolve;
    });
    let go;
    const gate = new Promise((resolve) => {
      go = resolve;
    });
    client.getLastOp = async (...args) => {
      parked();
      await gate;
      return getLastOp(...args);
    };
    const resuming = f.migration.reconcile();
    // The resume must be parked when the abandon runs. One that ended first
    // would prove nothing: the move would be complete and kept either way.
    assert.equal(
      await Promise.race([
        parking.then(() => "parked"),
        resuming.then(
          () => "ended",
          (error) => `failed: ${error.message}`,
        ),
      ]),
      "parked",
    );
    try {
      const abandoner = await f.build(
        f.peer,
        createOperationOwnership({
          store: createOperationOwnershipStore(f.peer),
        }),
      );
      const before = await everyTable(f.db);
      assert.equal(await abandoner.abandonUnstarted("transfer-1"), "kept");
      assert.equal(await everyTable(f.db), before);
    } finally {
      go();
      client.getLastOp = getLastOp;
    }
    assert.equal((await resuming)[0].status, "complete");
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(createAccountCalls(f), 1);
  },
);

test(
  "on two connections a resume cannot take a move's operation while an abandon holds it: the abandon ends the move and the resume does not run",
  postgresqlOnly,
  async (t) => {
    const f = await fixture(t);
    await stopAfterProbe(f);
    // The abandon parks once it has taken the operation, before it writes.
    const peerStore = createOperationOwnershipStore(f.peer);
    let parked;
    const parking = new Promise((resolve) => {
      parked = resolve;
    });
    let go;
    const gate = new Promise((resolve) => {
      go = resolve;
    });
    let first = true;
    const abandoner = await f.build(
      f.peer,
      createOperationOwnership({
        store: {
          ...peerStore,
          async acquire(request) {
            const claim = await peerStore.acquire(request);
            if (first) {
              first = false;
              parked();
              await gate;
            }
            return claim;
          },
        },
      }),
    );
    const abandoning = abandoner.abandonUnstarted("transfer-1");
    await Promise.race([parking, abandoning]);
    try {
      // The resume asks for the same operation while the abandon holds it.
      const resumer = await f.build(
        f.db,
        createOperationOwnership({
          store: createOperationOwnershipStore(f.db),
        }),
      );
      assert.deepEqual(await resumer.reconcile(), [
        { did: f.row.did, status: "pending", error: "OperationPending" },
      ]);
      go();
      assert.equal(await abandoning, "abandoned");
    } finally {
      go();
    }
    await assertAbandoned(f, "transfer-1");
    assert.equal(createAccountCalls(f), 0);
  },
);

test("transferStatus says whether a move was abandoned, and a drain move under the abandoned id is refused and starts nothing", async (t) => {
  const f = await fixture(t);
  const saved = await stopAfterProbe(f);
  assert.equal((await f.migration.transferStatus(saved.id)).abandoned, false);
  assert.equal(await f.migration.abandonUnstarted(saved.id), "abandoned");
  const status = await f.migration.transferStatus(saved.id);
  assert.equal(status.phase, "refused");
  assert.equal(status.abandoned, true);
  const before = await everyTable(f.db);
  const calls = f.state.calls.length;
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "OperationConflict",
    status: 409,
  });
  assert.equal(await everyTable(f.db), before);
  assert.equal(f.state.calls.length, calls);
});

test("with the real drain store a cancelled run gives up the move that stopped after its probe: the item is abandoned, the account stays on its host as it was, and a new drain to another destination moves it", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, startDrain } = await drainStoreFixture(t, {
    thirdHost: true,
  });
  const did = f.row.did;
  const account = await f.accounts.get(did);
  const source = { ...f.state.source };
  const worker = (destination) =>
    createHostDrainer({
      hosts: async () => [{ hostId: "pds1" }],
      drains,
      move: (input) => f.migration.moveForDrain(input),
      transferStatus: (id) => f.migration.transferStatus(id),
      abandon: (id) => f.migration.abandonUnstarted(id),
      sourceReadable: async () => true,
      destinationEligible: async (hostId) => hostId === destination,
    });
  const run = await startDrain("drain-pds1");
  const item = async () =>
    (await f.db.read("pds_host_drain_items")).find(
      (row) => row.drain_id === run.id,
    );
  // The move stops the moment its destination answered the probe.
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  await worker("pds2")();
  client.getLastOp = getLastOp;
  const stopped = await item();
  assert.deepEqual(
    [stopped.state, stopped.transfer_id !== null, stopped.last_error_code],
    ["admitted", true, "DrainMoveFailed"],
  );
  // The operator cancels. The pass over the cancelled run gives the move up.
  assert.equal((await drains.cancel("pds1", run.id, run.version)).finishing, 1);
  await worker("pds2")();
  const givenUp = await item();
  assert.deepEqual(
    [givenUp.state, givenUp.transfer_id, givenUp.last_error_code],
    ["abandoned", stopped.transfer_id, null],
  );
  const cancelled = await drains.read("pds1");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.finishing, 0);
  assert.deepEqual(cancelled.counts, {
    pending: 0,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 1,
  });
  assert.deepEqual(cancelled.errors, []);
  await assertAbandoned(f, stopped.transfer_id);
  assert.deepEqual(await f.accounts.get(did), account);
  assert.deepEqual({ ...f.state.source }, source);
  assert.equal(await f.db.get("revocation", did), null);
  // A new drain to another destination moves the account from where it
  // stayed.
  const next = await startDrain("drain-pds1-again", "pds3");
  assert.deepEqual(next.counts, {
    pending: 1,
    admitted: 0,
    complete: 0,
    cancelled: 0,
    abandoned: 0,
  });
  for (
    let pass = 0;
    pass < 3 && (await drains.read("pds1")).state === "active";
    pass++
  )
    await worker("pds3")();
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, {
    pending: 0,
    admitted: 0,
    complete: 1,
    cancelled: 0,
    abandoned: 0,
  });
  assert.equal((await f.accounts.get(did)).pdsId, "pds3");
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds3/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

test("with the real drain store a new run started before the next pass no longer strands the older run: the older cancelled run's unstarted move is given up, and the new run then moves the account", async (t) => {
  const { createHostDrainer } =
    await import("../../dist/src/features/pds-registry/drain-hosts.js");
  const { f, drains, startDrain } = await drainStoreFixture(t, {
    thirdHost: true,
  });
  const did = f.row.did;
  const worker = (destination) =>
    createHostDrainer({
      hosts: async () => [{ hostId: "pds1" }],
      drains,
      move: (input) => f.migration.moveForDrain(input),
      transferStatus: (id) => f.migration.transferStatus(id),
      abandon: (id) => f.migration.abandonUnstarted(id),
      sourceReadable: async () => true,
      destinationEligible: async (hostId) => hostId === destination,
    });
  const item = async (drainId) =>
    (await f.db.read("pds_host_drain_items")).find(
      (row) => row.drain_id === drainId && row.did === did,
    );
  const first = await startDrain("drain-pds1");
  // The move stops the moment its destination answered the probe.
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("crash after the probe");
  };
  await worker("pds2")();
  client.getLastOp = getLastOp;
  const stopped = await item(first.id);
  assert.deepEqual(
    [stopped.state, stopped.last_error_code],
    ["admitted", "DrainMoveFailed"],
  );
  await drains.cancel("pds1", first.id, first.version);
  // A new run starts before any pass over the cancelled one. From here on it
  // is the host's current run.
  const second = await startDrain("drain-pds1-again", "pds3");
  assert.equal((await drains.read("pds1")).id, second.id);
  assert.equal((await item(first.id)).state, "admitted");
  // The first pass works the new run, whose move is refused while the old
  // move is pending, and then settles the older run.
  await worker("pds3")();
  const waiting = await item(second.id);
  assert.deepEqual(
    [
      waiting.state,
      waiting.transfer_id !== stopped.transfer_id,
      waiting.last_error_code,
    ],
    ["admitted", true, "OperationPending"],
  );
  const givenUp = await item(first.id);
  assert.deepEqual(
    [givenUp.state, givenUp.transfer_id, givenUp.last_error_code],
    ["abandoned", stopped.transfer_id, null],
  );
  assert.deepEqual(await drains.cancelledWithAdmitted("pds1"), []);
  await assertAbandoned(f, stopped.transfer_id);
  // The next pass starts the new run's move under the id it kept, and the
  // account moves.
  await worker("pds3")();
  const moved = await item(second.id);
  assert.deepEqual(
    [moved.state, moved.transfer_id, moved.last_error_code],
    ["complete", waiting.transfer_id, null],
  );
  const done = await drains.read("pds1");
  assert.equal(done.state, "complete");
  assert.equal((await f.accounts.get(did)).pdsId, "pds3");
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds3/com.atproto.server.createAccount",
    ).length,
    1,
  );
});

test("a takedown set after a drain move is planned stops it before its admission, and it runs once the takedown is reversed", async (t) => {
  const f = await fixture(t);
  const taken = takeDownBeforeAdmission(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "DrainAccountIneligible",
    status: 409,
  });
  assert.ok(taken.state);
  assert.equal(await effects(f), taken.state);
  assert.deepEqual(await f.db.list("migration:history"), []);

  await f.db.set("accounts", f.row.did, f.row);
  assert.deepEqual(
    await f.migration.moveForDrain(drainMove(f)),
    completedDrainMove(f),
  );
});

test("a drain move of blobs that cannot be copied is refused with no effect, and runs under the same id once they can", async (t) => {
  const f = await fixture(t);
  const [cid] = f.state.source.references;
  const refused = async (error) => {
    f.state.calls.length = 0;
    const before = await effects(f);
    await assert.rejects(f.migration.moveForDrain(drainMove(f)), error);
    f.state.calls.length = 0;
    assert.equal(await effects(f), before);
    assert.equal(await f.migration.transferStatus("transfer-1"), null);
    assert.equal(f.state.source.active, true);
  };
  f.state.takenDownBlobs.add(cid);
  await refused({ error: "MigrationBlobsUnavailable", status: 409 });
  f.state.takenDownBlobs.clear();
  f.state.source.references.add("another");
  f.config.migrationMaxBlobs = 1;
  await f.reopen();
  await refused({ error: "MigrationLimitExceeded", status: 409 });
  f.state.source.references.delete("another");
  assert.deepEqual(
    await f.migration.moveForDrain(drainMove(f)),
    completedDrainMove(f),
  );
});

test("a drain move for a taken-down account is refused with no effect, and runs once the takedown is reversed", async (t) => {
  const f = await fixture(t);
  await f.db.set("accounts", f.row.did, { ...f.row, takedownRef: "case-1" });
  const before = await effects(f);
  await assert.rejects(f.migration.moveForDrain(drainMove(f)), {
    error: "DrainAccountIneligible",
    status: 409,
  });
  assert.equal(await effects(f), before);
  assert.deepEqual(f.state.calls, []);

  await f.db.set("accounts", f.row.did, f.row);
  assert.deepEqual(
    await f.migration.moveForDrain(drainMove(f)),
    completedDrainMove(f),
  );
});

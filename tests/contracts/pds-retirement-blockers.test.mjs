import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import {
  blocksRetirement,
  readRetirementBlockers,
} from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { unfinishedModeWork } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { openTestDatabase } from "../support/database-fixture.mjs";
import {
  seedRegistry,
  insertPlacedAccount,
  withPlacedAccountWrite,
  placementClaimVerifier,
} from "../support/registry-fixture.mjs";
import { retirementFixtureRows } from "../support/retirement-fixture-rows.mjs";
import {
  departureHold,
  departureReceipt,
} from "../support/departure-fixture-rows.mjs";

const hosts = [
  {
    id: "source",
    did: "did:web:source.example",
    url: "https://source.example",
    internalUrl: "https://internal.source.example",
  },
  {
    id: "target",
    did: "did:web:target.example",
    url: "https://target.example",
    internalUrl: "https://internal.target.example",
  },
];
const didFor = (name) => `did:plc:${name.padEnd(24, "a").slice(0, 24)}`;
const urlFor = (hostId) => `https://${hostId}.example`;
const internalUrlFor = (hostId) => `https://internal.${hostId}.example`;
const purposes = [
  "incoming-arrival",
  "external-migration",
  "managed-migration",
  "registration",
  "unbound-key",
];
const noReservations = Object.fromEntries(
  purposes.map((purpose) => [purpose, 0]),
);
/** The report of a host that has nothing to retire against. */
const nothing = {
  placements: { active: 0, deactivated: 0, provisioning: 0, other: 0 },
  deletedAccounts: 0,
  departureHolds: 0,
  operations: {
    claimedArrivals: 0,
    reservations: noReservations,
    outboundMoves: 0,
    uncertainAttempts: 0,
    drain: "none",
    import: "none",
  },
  retention: { retainedSources: 0, reservedKeys: 0, released: null },
  samples: {
    placements: [],
    outboundMoves: [],
    retainedSources: [],
    departureHolds: [],
  },
};
const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? String(item) : item,
  );

/** A seeded registry with the enabled hosts `source` and `target`, and the
 * rows a report reads, written the way the product's own writers leave them. */
async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, hosts);
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "retirement-fixture",
  });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ports = { db, placement, ownership, storage };
  const registry = createPdsRegistry(db, seeded.keyring, () => seeded.trust);
  const drains = createPdsDrainStore(
    db,
    createPdsLifecycle(
      db,
      registry,
      createPdsHealthStore(db),
      () => seeded.trust,
      seeded.policyFor,
    ),
  );
  const now = await db.databaseTime();
  let serial = 0,
    arrivals = 0;
  const next = (prefix) => `${prefix}-${++serial}`;
  const rows = retirementFixtureRows({
    db,
    now,
    next,
    nextArrivalDid: () =>
      didFor(`arrival${String.fromCharCode(97 + arrivals++)}`),
    urlFor,
    internalUrlFor,
  });
  const { operationRow } = rows;
  return {
    db,
    drains,
    report: (hostId) => readRetirementBlockers(db, hostId),
    /** Account placed through the real placement authority. */
    place: (hostId, name, status = "active") =>
      insertPlacedAccount(ports, {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pdsId: hostId,
        pdsUrl: urlFor(hostId),
        status,
        createdAt: new Date().toISOString(),
      }),
    /** An account already placed elsewhere, saved onto `hostId` through the
     * storage write a completed move ends with. */
    async relocate(name, hostId) {
      const row = await storage.getByDid(didFor(name));
      assert.ok(row);
      await withPlacedAccountWrite(ports, { ...row, pdsId: hostId }, (placed) =>
        storage.saveAccount({ ...row, ...placed }),
      );
    },
    claimedArrival: rows.claimedArrival,
    reservation: (purpose, state, operation, hostId = "source") =>
      rows.reservation(purpose, state, operation, hostId),
    /** An external attempt aimed at `target`, under an operation of its own. */
    async attempt(target, state) {
      const id = next("attempt");
      const operationId = next("operation");
      await db.insert(
        "authority_operations",
        operationRow(operationId, "fixture", "pending"),
      );
      await db.insert("external_operation_attempts", {
        id,
        operation_id: operationId,
        step: "fixture-step",
        execution_attempt_id: "1",
        worker_id: "retirement-fixture",
        fence: 1,
        target,
        method: "fixture.method",
        intent_digest: "d".repeat(64),
        state,
        created_at: now,
        updated_at: now,
      });
      return id;
    },
    /** Settles an attempt the way acknowledgement or recovery would. */
    settleAttempt: (id, state) =>
      db.update(
        "external_operation_attempts",
        { state },
        eq(db.tables.external_operation_attempts.id, id),
      ),
    /** A row of the managed move's journal in `migration:history`, carrying
     * the handle and addresses a real record holds. */
    move: (id, fields) =>
      db.set("migration:history", id, {
        id,
        handle: `${id}.example.test`,
        sourcePdsUrl: urlFor("source"),
        targetPlcEndpoint: "https://plc.example",
        updatedAt: new Date(),
        ...fields,
      }),
    /** Every table's rows, in an order both dialects repeat. */
    async snapshot() {
      const tables = {};
      for (const name of Object.keys(db.tables))
        tables[name] = (await db.read(name)).map(stableJson).sort();
      return tables;
    },
  };
}

test("a host with no history reports nothing to retire against, and so does the other host", async (t) => {
  const { report } = await fixture(t);
  assert.deepEqual(await report("source"), nothing);
  assert.deepEqual(await report("target"), nothing);
});

test("a host with no stored revision has no report; a seeded host is not affected", async (t) => {
  const { report } = await fixture(t);
  await assert.rejects(report("no-such-host"), /PdsEnrollmentIdentityInvalid/);
  assert.deepEqual(await report("source"), nothing);
});

test("accounts on a host are counted by status and the live ones listed by DID; the other host counts only its own", async (t) => {
  const { place, report } = await fixture(t);
  await place("source", "alice");
  await place("source", "bob", "deactivated");
  await place("source", "carol", "provisioning");
  await place("source", "dan", "deleted");
  await place("target", "erin");
  const mine = await report("source");
  assert.deepEqual(mine.placements, {
    active: 1,
    deactivated: 1,
    provisioning: 1,
    other: 0,
  });
  assert.equal(mine.deletedAccounts, 1);
  // A deleted row is a count to release, not an account to move.
  assert.deepEqual(mine.samples.placements, [
    didFor("alice"),
    didFor("bob"),
    didFor("carol"),
  ]);
  const theirs = await report("target");
  assert.deepEqual(theirs.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.equal(theirs.deletedAccounts, 0);
  assert.deepEqual(theirs.samples.placements, [didFor("erin")]);
});

test("an account row of a status the report does not name is counted as other and its DID shown; a value that is not a DID is counted and not shown; the other host counts only its own", async (t) => {
  const { db, place, report } = await fixture(t);
  // Written past the storage, whose own check refuses the status.
  let sequence = 1_000_000;
  const stray = async (hostId, name, did, status) =>
    db.insert("accounts", {
      did,
      email: `${name}@example.test`,
      handle: `${name}.example.test`,
      pds_id: hostId,
      status,
      data: "{}",
      sequence: ++sequence,
    });
  await place("source", "alice");
  await stray("source", "stray", didFor("stray"), "lost");
  await stray("source", "broken", "handle.broken.example.test", "mystery");
  await stray("target", "theirs", didFor("theirs"), "lost");
  const mine = await report("source");
  assert.deepEqual(mine.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 2,
  });
  assert.deepEqual(mine.samples.placements, [didFor("alice"), didFor("stray")]);
  const theirs = await report("target");
  assert.deepEqual(theirs.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 1,
  });
  assert.deepEqual(theirs.samples.placements, [didFor("theirs")]);
});

test("open work on a host is its unfinished mode work, however that counts it, and no other host's", async (t) => {
  const { db, claimedArrival, reservation, report } = await fixture(t);
  await claimedArrival("source");
  await claimedArrival("source");
  await reservation("managed-migration", "dispatched", "running");
  await reservation("registration", "reserved", "missing");
  await reservation("registration", "dispatched", "pending");
  await reservation("unbound-key", "dispatched", "pending");
  // Settled, refused, released or never dispatched: no work left open.
  await reservation("incoming-arrival", "dispatched", "complete");
  await reservation("external-migration", "reserved", "complete");
  await reservation("external-migration", "refused", "running");
  await reservation("incoming-arrival", "released", "pending");
  const work = await unfinishedModeWork(db, "source");
  assert.deepEqual(work, {
    claimedArrivals: 2,
    reservations: {
      ...noReservations,
      "managed-migration": 1,
      registration: 2,
      "unbound-key": 1,
    },
    import: "none",
  });
  assert.deepEqual((await report("source")).operations, {
    ...nothing.operations,
    claimedArrivals: work.claimedArrivals,
    reservations: work.reservations,
  });
  assert.deepEqual((await report("target")).operations, nothing.operations);
});

test("a managed move out of a host counts until it is complete or refused, and never for its destination", async (t) => {
  const { move, report } = await fixture(t);
  await move("move-open", {
    did: didFor("alice"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "source-frozen",
  });
  await move("move-refused", {
    did: didFor("bob"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "refused",
    placementRefused: true,
  });
  await move("move-complete", {
    did: didFor("carol"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "complete",
  });
  const mine = await report("source");
  assert.equal(mine.operations.outboundMoves, 1);
  assert.deepEqual(mine.samples.outboundMoves, [didFor("alice")]);
  const theirs = await report("target");
  assert.equal(theirs.operations.outboundMoves, 0);
  assert.deepEqual(theirs.samples.outboundMoves, []);
});

test("a journal row nobody can read counts for the host it names as source, and a value that is not a DID is never shown", async (t) => {
  const { db, move, report } = await fixture(t);
  // Names the source but lacks the DID and the destination.
  await move("move-damaged", { sourcePdsId: "source", phase: "complete" });
  // Names no source at all.
  await move("move-orphan", {
    did: didFor("alice"),
    targetPdsId: "source",
    phase: "authorized",
  });
  // Names the other host.
  await move("move-theirs", { sourcePdsId: "target", phase: "authorized" });
  // Not JSON.
  await db.insert("key_value_state", {
    namespace: "migration:history",
    key: "move-broken",
    value: "{",
  });
  // A DID field that holds something else, on an open move and on a completed one.
  for (const [id, phase] of [
    ["move-leaky", "authorized"],
    ["move-leaky-complete", "complete"],
  ])
    await move(id, {
      did: `${id}@example.test`,
      sourcePdsId: "source",
      targetPdsId: "target",
      phase,
    });
  const text = JSON.stringify(await report("source"));
  const mine = JSON.parse(text);
  assert.equal(mine.operations.outboundMoves, 2);
  assert.deepEqual(mine.samples.outboundMoves, []);
  // The completed one still counts as retained: its copy may exist. It is not shown.
  assert.equal(mine.retention.retainedSources, 1);
  assert.deepEqual(mine.samples.retainedSources, []);
  for (const value of ["example.test", "https://", "plc"])
    assert.equal(text.includes(value), false, value);
  const theirs = await report("target");
  assert.equal(theirs.operations.outboundMoves, 1);
  assert.deepEqual(theirs.samples, nothing.samples);
});

test("an uncertain attempt aimed at any URL of a host counts there alone, and not once it is settled", async (t) => {
  const { attempt, settleAttempt, report } = await fixture(t);
  const internal = await attempt(internalUrlFor("source"), "dispatched");
  // The public URL, written the way a request names it.
  await attempt(`${urlFor("source")}/`, "recovery-approved");
  await attempt(urlFor("target"), "dispatched");
  await attempt("https://elsewhere.example", "dispatched");
  await attempt("not a url", "recovery-approved");
  await attempt(urlFor("source"), "rejected");
  assert.equal((await report("source")).operations.uncertainAttempts, 2);
  assert.equal((await report("target")).operations.uncertainAttempts, 1);
  await settleAttempt(internal, "acknowledged");
  assert.equal((await report("source")).operations.uncertainAttempts, 1);
});

test("a host reports a drain run only while the run is active, and never another host's", async (t) => {
  const { drains, report } = await fixture(t);
  assert.equal((await report("source")).operations.drain, "none");
  const run = await drains.start("source", {
    revision: 1,
    expectedLifecycleVersion: 1,
    commandKey: "drain-1",
    targetHostId: "target",
  });
  assert.equal((await report("source")).operations.drain, "active");
  assert.equal((await report("target")).operations.drain, "none");
  await drains.complete(run.id, run.version);
  assert.equal((await report("source")).operations.drain, "none");
});

test("a completed move leaves one retained source on the host it left, until the account is on that host again", async (t) => {
  const { place, relocate, move, report } = await fixture(t);
  await place("target", "alice");
  const out = {
    did: didFor("alice"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "complete",
  };
  await move("move-alice-out", out);
  let mine = await report("source");
  assert.equal(mine.retention.retainedSources, 1);
  assert.deepEqual(mine.samples.retainedSources, [didFor("alice")]);
  assert.equal((await report("target")).retention.retainedSources, 0);
  // A second completed move for the same DID is still one retained account.
  await move("move-alice-again", out);
  assert.equal((await report("source")).retention.retainedSources, 1);
  // Away and back: the source copy is in use again.
  await move("move-alice-back", {
    ...out,
    sourcePdsId: "target",
    targetPdsId: "source",
  });
  await relocate("alice", "source");
  mine = await report("source");
  assert.deepEqual(mine.retention, nothing.retention);
  assert.deepEqual(mine.samples.retainedSources, []);
  const theirs = await report("target");
  assert.equal(theirs.retention.retainedSources, 1);
  assert.deepEqual(theirs.samples.retainedSources, [didFor("alice")]);
});

test("a dispatched standalone key whose operation finished is a reserved key on its host; nothing else is", async (t) => {
  const { reservation, report } = await fixture(t);
  await reservation("unbound-key", "dispatched", "complete");
  await reservation("unbound-key", "dispatched", "complete");
  await reservation("unbound-key", "released", "complete");
  await reservation("unbound-key", "reserved", "complete");
  await reservation("unbound-key", "refused", "running");
  // Another purpose's allocation on the host is not a standalone key.
  await reservation("managed-migration", "dispatched", "complete");
  await reservation("registration", "dispatched", "complete");
  // Unfinished ones are open work, counted where they can be finished: an
  // operation still running is not a settled allocation.
  await reservation("unbound-key", "dispatched", "pending");
  await reservation("unbound-key", "dispatched", "running");
  await reservation("unbound-key", "dispatched", "missing");
  const mine = await report("source");
  assert.equal(mine.retention.reservedKeys, 2);
  assert.equal(mine.operations.reservations["unbound-key"], 3);
  const theirs = await report("target");
  assert.deepEqual(theirs.retention, nothing.retention);
  assert.deepEqual(theirs.operations.reservations, noReservations);
});

test("the report writes nothing: every table holds the same rows before and after", async (t) => {
  const f = await fixture(t);
  // Something in every field of the report.
  await f.place("source", "alice");
  await f.place("source", "bob", "deleted");
  await f.claimedArrival("source");
  await f.reservation("managed-migration", "dispatched", "running");
  await f.reservation("unbound-key", "dispatched", "complete");
  await f.move("move-open", {
    did: didFor("alice"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "source-frozen",
  });
  await f.move("move-away", {
    did: didFor("carol"),
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "complete",
  });
  await f.attempt(urlFor("source"), "dispatched");
  await f.drains.start("source", {
    revision: 1,
    expectedLifecycleVersion: 1,
    commandKey: "drain-1",
  });
  const before = await f.snapshot();
  const mine = await f.report("source");
  // The other host is the destination of the moves above and holds none of it.
  assert.deepEqual(await f.report("target"), nothing);
  assert.deepEqual(mine, {
    ...nothing,
    placements: { active: 1, deactivated: 0, provisioning: 0, other: 0 },
    deletedAccounts: 1,
    operations: {
      ...nothing.operations,
      claimedArrivals: 1,
      reservations: { ...noReservations, "managed-migration": 1 },
      outboundMoves: 1,
      uncertainAttempts: 1,
      drain: "active",
    },
    retention: { retainedSources: 1, reservedKeys: 1, released: null },
    samples: {
      placements: [didFor("alice")],
      outboundMoves: [didFor("alice")],
      retainedSources: [didFor("carol")],
      departureHolds: [],
    },
  });
  assert.deepEqual(await f.snapshot(), before);
});

test("samples hold at most 20 DIDs, ordered, and the other host's stay empty", async (t) => {
  const { place, move, report } = await fixture(t);
  const names = Array.from({ length: 23 }, (_value, index) =>
    String.fromCharCode(97 + index),
  );
  const dids = names.map(didFor);
  const away = names.map((name) => didFor(`away${name}`));
  // Written last to first, so the order in the samples is the report's own.
  for (const name of names.toReversed()) await place("source", name);
  for (const did of dids.toReversed())
    await move(`out-${did}`, {
      did,
      sourcePdsId: "source",
      targetPdsId: "target",
      phase: "authorized",
    });
  // These accounts have no row on the source host any more.
  for (const did of away.toReversed())
    await move(`gone-${did}`, {
      did,
      sourcePdsId: "source",
      targetPdsId: "target",
      phase: "complete",
    });
  const mine = await report("source");
  assert.equal(mine.placements.active, 23);
  assert.equal(mine.operations.outboundMoves, 23);
  assert.equal(mine.retention.retainedSources, 23);
  assert.deepEqual(mine.samples, {
    placements: dids.slice(0, 20),
    outboundMoves: dids.slice(0, 20),
    retainedSources: away.slice(0, 20),
    departureHolds: [],
  });
  // The destination of every move above shows none of them.
  assert.deepEqual(await report("target"), nothing);
});

test("a departed account row and an account_departures receipt count as retained sources, not placements, and block retirement", async (t) => {
  const { db, move, report, snapshot } = await fixture(t);
  const byOrder = (a, b) => Number(a > b) - Number(a < b);
  const [source] = hosts;
  const zoe = didFor("zoe");
  const amy = didFor("amy");
  // Direct inserts: a departed row on `source` (no receipt) and an active row
  // on `target` that has a departure receipt naming `source`.
  await db.insert("accounts", {
    did: zoe,
    email: "zoe@example.test",
    handle: "zoe.example.test",
    pds_id: "source",
    status: "departed",
    data: "{}",
    sequence: 1_000_001,
  });
  await db.insert("accounts", {
    did: amy,
    email: "amy@example.test",
    handle: "amy.example.test",
    pds_id: "target",
    status: "active",
    data: "{}",
    sequence: 1_000_002,
  });
  const receipt = await departureReceipt(db, {
    did: amy,
    source,
    now: await db.databaseTime(),
  });
  await db.insert("account_departures", receipt);

  const before = await snapshot();
  const mine = await report("source");
  assert.deepEqual(mine.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.equal(mine.deletedAccounts, 0);
  assert.deepEqual(mine.samples.placements, []);
  assert.equal(mine.retention.retainedSources, 2);
  assert.equal(mine.retention.released, null);
  assert.deepEqual(mine.samples.retainedSources, [zoe, amy].sort(byOrder));
  assert.equal(blocksRetirement(mine), true);
  assert.deepEqual(await snapshot(), before);

  const theirs = await report("target");
  assert.deepEqual(theirs.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  assert.deepEqual(theirs.samples.placements, [amy]);
  assert.equal(theirs.retention.retainedSources, 0);
  assert.deepEqual(theirs.samples.retainedSources, []);

  // Deduplication: a receipt for the departed row, a second receipt for the
  // same DID, and a completed outbound move for the same DID still count each
  // DID once.
  const zoeReceipt = await departureReceipt(db, {
    did: zoe,
    source,
    now: await db.databaseTime(),
    idPrefix: "zoe",
  });
  await Promise.all([
    db.insert("account_departures", zoeReceipt),
    db.insert("account_departures", { ...receipt, hosting_generation: 2 }),
    move("gone-amy", {
      did: amy,
      sourcePdsId: "source",
      targetPdsId: "target",
      phase: "complete",
    }),
  ]);
  const deduped = await report("source");
  assert.equal(deduped.retention.retainedSources, 2);
  assert.deepEqual(deduped.samples.retainedSources, [zoe, amy].sort(byOrder));
});

test("departed accounts and departure receipts order retained-source samples by DID and truncate at twenty", async (t) => {
  const { db, report } = await fixture(t);
  const byOrder = (a, b) => Number(a > b) - Number(a < b);
  const [source] = hosts;
  const now = await db.databaseTime();
  // 12 departed rows on `source` + 11 active rows on `target` with departure
  // receipts naming `source` = 23 distinct retained-source DIDs.
  const departedNames = Array.from({ length: 12 }, (_, i) => `dep${20 - i}`);
  const receiptNames = Array.from({ length: 11 }, (_, i) => `rec${20 - i}`);
  await Promise.all([
    ...departedNames.map((name, i) =>
      db.insert("accounts", {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pds_id: "source",
        status: "departed",
        data: "{}",
        sequence: 2_000_000 + i,
      }),
    ),
    ...receiptNames.map((name, i) =>
      db.insert("accounts", {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pds_id: "target",
        status: "active",
        data: "{}",
        sequence: 2_000_100 + i,
      }),
    ),
  ]);
  const receipts = await Promise.all(
    receiptNames.map((name) =>
      departureReceipt(db, {
        did: didFor(name),
        source,
        now,
        idPrefix: name,
      }),
    ),
  );
  await Promise.all(
    receipts.map((row) => db.insert("account_departures", row)),
  );
  const expected = [...departedNames, ...receiptNames]
    .map(didFor)
    .sort(byOrder);
  const mine = await report("source");
  assert.equal(mine.retention.retainedSources, 23);
  assert.equal(mine.samples.retainedSources.length, 20);
  assert.deepEqual(mine.samples.retainedSources, expected.slice(0, 20));
});

test("persisted departure holds are counted, sampled up to 20 ordered DIDs, isolated per host, and block retirement as open work", async (t) => {
  const { db, place, report, snapshot } = await fixture(t);
  const byOrder = (a, b) => Number(a > b) - Number(a < b);
  const now = await db.databaseTime();
  const names = Array.from(
    { length: 23 },
    (_value, index) => `hold${String.fromCharCode(97 + index)}`,
  );
  const dids = [];
  for (const name of names.toReversed()) {
    const did = didFor(name);
    await place("source", name);
    dids.push(did);
    await db.insert(
      "account_departure_holds",
      await departureHold(db, {
        did,
        source: "source",
        now,
        idPrefix: name,
      }),
    );
  }
  // A second hold row for an existing DID (gen 2) deduplicates cleanly.
  await db.insert(
    "account_departure_holds",
    await departureHold(db, {
      did: dids[0],
      source: "source",
      now,
      hostingGeneration: 2,
      idPrefix: "dup-gen2",
    }),
  );

  const before = await snapshot();
  const mine = await report("source");
  const expected = [...dids].sort(byOrder);
  assert.equal(mine.departureHolds, 23);
  assert.equal(mine.samples.departureHolds.length, 20);
  assert.deepEqual(mine.samples.departureHolds, expected.slice(0, 20));
  assert.equal(blocksRetirement(mine), true);
  assert.deepEqual(await report("target"), nothing);
  assert.deepEqual(await snapshot(), before);
});

test("same-host return clears source retainedSources once re-placed on source_host_id while different-host return retains it", async (t) => {
  const { db, report, snapshot } = await fixture(t);
  const [source] = hosts;
  const now = await db.databaseTime();
  const sameHostDid = didFor("same-return");
  const otherHostDid = didFor("other-return");
  await db.insert("accounts", {
    did: sameHostDid,
    email: "same@example.test",
    handle: "same.example.test",
    pds_id: "source",
    status: "departed",
    hosting_generation: 1,
    data: "{}",
    sequence: 3_000_001,
  });
  await db.insert("accounts", {
    did: otherHostDid,
    email: "other@example.test",
    handle: "other.example.test",
    pds_id: "source",
    status: "departed",
    hosting_generation: 1,
    data: "{}",
    sequence: 3_000_002,
  });
  await db.insert(
    "account_departures",
    await departureReceipt(db, {
      did: sameHostDid,
      source,
      now,
      idPrefix: "same-ret",
    }),
  );
  await db.insert(
    "account_departures",
    await departureReceipt(db, {
      did: otherHostDid,
      source,
      now,
      idPrefix: "other-ret",
    }),
  );

  // Before return, both departed DIDs count as retained sources on `source`.
  const beforeReturn = await report("source");
  assert.equal(beforeReturn.retention.retainedSources, 2);
  assert.equal(beforeReturn.placements.active, 0);

  // Re-place `sameHostDid` on `source` (gen 2, provisioning -> active) and
  // `otherHostDid` on `target` (gen 2, active).
  await db.update(
    "accounts",
    { status: "provisioning", hosting_generation: 2 },
    eq(db.tables.accounts.did, sameHostDid),
  );
  await db.update(
    "accounts",
    { pds_id: "target", status: "active", hosting_generation: 2 },
    eq(db.tables.accounts.did, otherHostDid),
  );

  const whileProvisioning = await report("source");
  assert.equal(whileProvisioning.placements.provisioning, 1);
  assert.equal(whileProvisioning.retention.retainedSources, 1);
  assert.deepEqual(whileProvisioning.samples.retainedSources, [otherHostDid]);

  await db.update(
    "accounts",
    { status: "active" },
    eq(db.tables.accounts.did, sameHostDid),
  );
  const before = await snapshot();
  const afterReturn = await report("source");
  assert.equal(afterReturn.placements.active, 1);
  assert.deepEqual(afterReturn.samples.placements, [sameHostDid]);
  assert.equal(afterReturn.retention.retainedSources, 1);
  assert.deepEqual(afterReturn.samples.retainedSources, [otherHostDid]);
  const targetReport = await report("target");
  assert.equal(targetReport.placements.active, 1);
  assert.deepEqual(targetReport.samples.placements, [otherHostDid]);
  assert.equal(targetReport.retention.retainedSources, 0);
  assert.deepEqual(await snapshot(), before);
});

test("pending or open imports block retirement, while completed or cancelled imports with no remaining accounts do not", async (t) => {
  const { db, report } = await fixture(t);
  const now = await db.databaseTime();

  await db.update(
    "pds_hosts",
    { onboarding_mode: "existing-stock", import_state: "pending" },
    eq(db.tables.pds_hosts.id, "source"),
  );
  const whilePending = await report("source");
  assert.equal(whilePending.operations.import, "pending");
  assert.equal(blocksRetirement(whilePending), true);
  assert.deepEqual(await report("target"), nothing);

  await db.insert("pds_host_imports", {
    id: "import-1",
    host_id: "source",
    revision: 1,
    export_digest: "a".repeat(64),
    expected_count: 5,
    imported_count: 2,
    trust_unconfirmed_emails: false,
    state: "open",
    command_key: "import-open",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: null,
  });
  const whileOpen = await report("source");
  assert.equal(whileOpen.operations.import, "open");
  assert.equal(blocksRetirement(whileOpen), true);
  assert.deepEqual(await report("target"), nothing);

  // An open import row takes precedence even if host.import_state was marked complete.
  await db.update(
    "pds_hosts",
    { import_state: "complete" },
    eq(db.tables.pds_hosts.id, "source"),
  );
  const openOverComplete = await report("source");
  assert.equal(openOverComplete.operations.import, "open");
  assert.equal(blocksRetirement(openOverComplete), true);

  await db.update(
    "pds_host_imports",
    { state: "completed", completed_at: now },
    eq(db.tables.pds_host_imports.id, "import-1"),
  );
  const afterCompleted = await report("source");
  assert.equal(afterCompleted.operations.import, "none");
  assert.equal(blocksRetirement(afterCompleted), false);
  assert.deepEqual(afterCompleted, nothing);

  await db.insert("pds_host_imports", {
    id: "import-2",
    host_id: "source",
    revision: 1,
    export_digest: "b".repeat(64),
    expected_count: 3,
    imported_count: 0,
    trust_unconfirmed_emails: false,
    state: "cancelled",
    command_key: "import-cancelled",
    request: "{}",
    created_at: now,
    updated_at: now,
    completed_at: now,
  });
  const afterCancelled = await report("source");
  assert.equal(afterCancelled.operations.import, "none");
  assert.equal(blocksRetirement(afterCancelled), false);
  assert.deepEqual(afterCancelled, nothing);
});

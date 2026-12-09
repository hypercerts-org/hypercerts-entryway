import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createHostDrainer } from "../../dist/src/features/pds-registry/drain-hosts.js";
import { HttpError } from "../../dist/src/http/http-error.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  insertPlacedAccount,
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

const didFor = (name) => `did:plc:${name.padEnd(24, "a").slice(0, 24)}`;
/** A drain towards the target. `null` starts one without a destination. */
const start = (target = "target") => ({
  revision: 1,
  expectedLifecycleVersion: 1,
  commandKey: "drain-1",
  ...(target ? { targetHostId: target } : {}),
});
const tally = (pending, admitted, complete) => ({
  pending,
  admitted,
  complete,
  cancelled: 0,
  abandoned: 0,
});
const byDid = (a, b) => Number(a.did > b.did) - Number(a.did < b.did);

/** A seeded registry with enabled hosts `source`, `target` and `other`, and a
 * drain store on each connection. PostgreSQL gets a second connection for
 * racing workers. */
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-drain-worker-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(configuration),
    peer = db.backend === "postgresql" ? await openDatabase(configuration) : db;
  t.after(async () => {
    if (peer !== db) await peer.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(
    db,
    ["source", "target", "other"].map((id, order) => ({
      id,
      did: `did:web:${id}.example`,
      url: `https://${id}.example`,
      order,
    })),
  );
  const placement = seeded.placement(db);
  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(db),
    workerId: "pds-drain-worker-fixture",
  });
  const ports = {
    db,
    placement,
    ownership,
    storage: createAccountStorage(
      db,
      placementClaimVerifier(placement, ownership),
    ),
  };
  const drainsFor = (connection) =>
    createPdsDrainStore(
      connection,
      createPdsLifecycle(
        connection,
        createPdsRegistry(connection, seeded.keyring, () => seeded.trust),
        createPdsHealthStore(connection),
        () => seeded.trust,
        seeded.policyFor,
      ),
    );
  const drains = drainsFor(db);
  const item = async (did) =>
    (await db.read("pds_host_drain_items")).find((row) => row.did === did);
  return {
    db,
    drains,
    peerDrains: drainsFor(peer),
    /** Account placed through the real placement authority. */
    async place(hostId, name) {
      await insertPlacedAccount(ports, {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pdsId: hostId,
        pdsUrl: `https://${hostId}.example`,
        status: "active",
        createdAt: new Date().toISOString(),
      });
      return didFor(name);
    },
    /** A row landing on a host after its drain started, as an in-flight signup would. */
    async land(hostId, name, sequence) {
      await db.insert("accounts", {
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pds_id: hostId,
        status: "active",
        data: "{}",
        sequence,
      });
      return didFor(name);
    },
    /** A later account operation's write to an account row: deactivated, deleted, or placed on another host. */
    async updateAccount(did, values) {
      await db.update("accounts", values, eq(db.tables.accounts.did, did));
    },
    report: (hostId = "source") => drains.read(hostId),
    /** Every stored item (by DID) and run, as the worker leaves them. */
    rows: async () => ({
      items: (await db.read("pds_host_drain_items")).sort(byDid),
      runs: await db.read("pds_host_drains"),
    }),
    item,
    /** State, transfer id and error code of one stored item. */
    stored: async (did) => {
      const { state, transfer_id, last_error_code } = await item(did);
      return [state, transfer_id, last_error_code];
    },
  };
}

/** The three migration operations the worker uses, as one double: `move`,
 * `transferStatus` and `abandon`. Every call is recorded, and each transfer
 * id keeps the phase its move is in. `behave` sets what a call leaves behind:
 * the phase of its move, and an error to throw. A call writes its move to its
 * journal once it is admitted; until then no move exists under the id.
 * `hold` keeps one account's calls at that point until released, and
 * `arrived` reports the next call. With `authorize`, a call asks it at that
 * point, as the real move asks the drain store inside its admission, and a
 * refusal leaves no move. With `db`, the journal is also the database's, as
 * the real move's is, so the store's cancel can tell which moves exist.
 * `abandon` gives up the moves of the accounts in `abandonable`, as the real
 * move gives up one that has not started, and keeps every other move. */
function moves({ db, authorize } = {}) {
  const phases = new Map();
  const calls = [];
  const arrivals = [];
  const holds = new Map();
  /** Accounts whose move `abandon` gives up; every other move it keeps. */
  const abandonable = new Set();
  /** Every transfer id the worker asked to give up. */
  const abandons = [];
  let behaviour = async () => ({ phase: "complete" });
  return {
    calls,
    phases,
    abandonable,
    abandons,
    behave(next) {
      behaviour = next;
    },
    /** Keeps every later call for this account before it writes its journal,
     * until the returned function is called. */
    hold(did) {
      let release;
      holds.set(
        did,
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      return release;
    },
    /** Resolves with the input of the next call. */
    arrived: () =>
      new Promise((resolve) => {
        arrivals.push(resolve);
      }),
    async move(input) {
      calls.push(input);
      for (const resolve of arrivals.splice(0)) resolve(input);
      await holds.get(input.did);
      await authorize?.(input);
      phases.set(input.transferId, {
        did: input.did,
        phase: "source-frozen",
        lastError: null,
      });
      // Only that a row exists matters, not what it holds.
      await db?.insert("key_value_state", {
        namespace: "migration:history",
        key: input.transferId,
        value: "the drain store does not read the journal",
      });
      const outcome = await behaviour(input);
      if (outcome.phase)
        Object.assign(phases.get(input.transferId), {
          phase: outcome.phase,
          lastError: outcome.lastError ?? null,
        });
      else {
        phases.delete(input.transferId);
        await db?.remove(
          "key_value_state",
          eq(db.tables.key_value_state.key, input.transferId),
        );
      }
      if (outcome.error) throw outcome.error;
      return {
        did: input.did,
        transferId: input.transferId,
        pdsId: input.targetPdsId,
        status: "complete",
      };
    },
    async transferStatus(transferId) {
      const move = phases.get(transferId);
      return move ? { id: transferId, abandoned: false, ...move } : null;
    },
    /** Answers as the real move does: "abandoned" for a move that has not
     * started, "kept" for any other. */
    async abandon(transferId) {
      abandons.push(transferId);
      const move = phases.get(transferId);
      if (!move || !abandonable.has(move.did)) return "kept";
      Object.assign(move, {
        phase: "refused",
        lastError: null,
        abandoned: true,
      });
      return "abandoned";
    },
  };
}

/** A worker on one connection. The gates are switches per host that record
 * what was asked of them: `unreadable` holds the hosts a move may not be
 * read from, `ineligible` the hosts it may not be placed on. */
function worker(
  f,
  m,
  {
    drains = f.drains,
    hosts = ["source"],
    observeDeparture,
    onPrecheckError,
  } = {},
) {
  const gate = { unreadable: new Set(), ineligible: new Set(), asked: [] };
  const drainHosts = createHostDrainer({
    hosts: async () => hosts.map((hostId) => ({ hostId })),
    drains,
    move: m.move,
    transferStatus: m.transferStatus,
    abandon: m.abandon,
    ...(observeDeparture ? { observeDeparture } : {}),
    ...(onPrecheckError ? { onPrecheckError } : {}),
    sourceReadable: async (hostId) => {
      gate.asked.push(`source:${hostId}`);
      return !gate.unreadable.has(hostId);
    },
    destinationEligible: async (hostId) => {
      gate.asked.push(`destination:${hostId}`);
      return !gate.ineligible.has(hostId);
    },
  });
  return { drainHosts, gate };
}

const moved = (m) => m.calls.map((call) => call.did);
/** Lets the database clock move on, as the 30 seconds between two passes do,
 * so that an item the worker has just written is listed after the others. */
const betweenPasses = () => new Promise((resolve) => setTimeout(resolve, 5));
/** `alice`, `bob` and `carol` placed on a host, in DID order. */
async function placeThree(f, hostId = "source") {
  const placed = [];
  for (const name of ["alice", "bob", "carol"])
    placed.push(await f.place(hostId, name));
  return placed;
}

/** The move answers `did` as the real move answers an account that is not
 * active on the source: `DrainAccountIneligible`, and no move is left behind.
 * Every other account's move completes. */
function refuseMoveFor(m, did) {
  m.behave(async (input) =>
    input.did === did
      ? {
          error: new HttpError(
            409,
            "DrainAccountIneligible",
            "Only an active account on the drained host can be moved",
          ),
        }
      : { phase: "complete" },
  );
}

test("three passes move three accounts one per pass in a stable order, and the run completes", async (t) => {
  const f = await fixture(t);
  const accounts = await placeThree(f);
  const run = await f.drains.start("source", start());
  const m = moves();
  // Every move is called under an id already saved on an admitted item.
  const atCall = [];
  m.behave(async (input) => {
    atCall.push([input, await f.stored(input.did)]);
    return { phase: "complete" };
  });
  const { drainHosts } = worker(f, m);
  const seen = [];
  for (let pass = 0; pass < 3; pass++) {
    await drainHosts();
    seen.push((await f.report()).counts);
  }
  assert.deepEqual(moved(m), accounts);
  assert.ok(
    m.calls.every(
      (call) =>
        call.sourcePdsId === "source" &&
        call.targetPdsId === "target" &&
        call.drainId === run.id,
    ),
  );
  for (const [input, stored] of atCall)
    assert.deepEqual(stored, ["admitted", input.transferId, null]);
  assert.equal(new Set(m.calls.map((call) => call.transferId)).size, 3);
  assert.deepEqual(seen, [tally(2, 0, 1), tally(1, 0, 2), tally(0, 0, 3)]);
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.equal(done.version, 2);
  for (const { did, transferId } of m.calls)
    assert.deepEqual(await f.stored(did), ["complete", transferId, null]);
  // A finished run is not worked again.
  await drainHosts();
  assert.equal(m.calls.length, 3);
});

test("a worker restarted on the same database continues where the last one stopped, and each account is moved once", async (t) => {
  const f = await fixture(t);
  const accounts = await placeThree(f);
  await f.drains.start("source", start());
  const m = moves();
  await worker(f, m).drainHosts();
  assert.equal(m.calls.length, 1);
  await worker(f, m).drainHosts();
  await worker(f, m).drainHosts();
  assert.deepEqual(moved(m), accounts);
  assert.equal(m.phases.size, 3, "one move per account");
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, tally(0, 0, 3));
  assert.deepEqual(done.errors, []);
});

test("a deactivated account keeps its transfer id: the item stays admitted with DrainAccountIneligible, the run stays open, and the others still move", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  await betweenPasses();
  // A deactivated account still has a live row on the host.
  await f.updateAccount(alice, { status: "deactivated" });
  const m = moves();
  refuseMoveFor(m, alice);
  const { drainHosts } = worker(f, m);

  await drainHosts();
  const id = (await f.item(alice)).transfer_id;
  assert.ok(id);
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "DrainAccountIneligible",
  ]);
  assert.equal(await m.transferStatus(id), null, "no move was left behind");
  assert.deepEqual((await f.report()).counts, tally(2, 1, 0));

  // The other accounts move first: the account just tried comes last.
  await drainHosts();
  await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol]);
  // Tried again under the same id, for as long as the account cannot move.
  await drainHosts();
  await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol, alice, alice]);
  assert.ok(m.calls.slice(3).every((call) => call.transferId === id));
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "DrainAccountIneligible",
  ]);
  let report = await f.report();
  assert.equal(report.state, "active", "a blocked account keeps the run open");
  assert.deepEqual(report.counts, tally(0, 1, 2));

  // The account can move again. Its move is started under the same id.
  await f.updateAccount(alice, { status: "active" });
  m.behave(async () => ({ phase: "complete" }));
  await drainHosts();
  assert.deepEqual(
    [m.calls.at(-1).did, m.calls.at(-1).transferId],
    [alice, id],
  );
  assert.deepEqual(await f.stored(alice), ["complete", id, null]);
  assert.equal(m.phases.size, 3, "one move per account");
  report = await f.report();
  assert.equal(report.state, "complete");
  assert.deepEqual(report.counts, tally(0, 0, 3));
});

test("an account whose move is left unfinished is left to reconciliation, shows the move's error, and completes when the move does", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  const m = moves();
  m.behave(async (input) =>
    input.did === carol
      ? {
          phase: "source-frozen",
          lastError: "OperationRecoveryRequired",
          error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
        }
      : { phase: "complete" },
  );
  const { drainHosts } = worker(f, m);
  // The last account's move stops unfinished. The two before it completed.
  for (let pass = 0; pass < 3; pass++) await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol]);
  const id = (await f.item(carol)).transfer_id;
  assert.equal((await m.transferStatus(id)).phase, "source-frozen");
  assert.deepEqual(await f.stored(carol), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  let report = await f.report();
  assert.equal(report.state, "active", "a stuck account keeps the run open");
  assert.deepEqual(report.counts, tally(0, 1, 2));

  // The move's later error is what the item shows. It is never called again,
  // and an account that still needs a move is started regardless.
  m.phases.get(id).lastError = "IdentityChanged";
  const late = await f.land("source", "frank", 1_000_001);
  await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol, late]);
  assert.deepEqual(await f.stored(carol), ["admitted", id, "IdentityChanged"]);
  report = await f.report();
  assert.equal(report.state, "active");
  assert.deepEqual(report.counts, tally(0, 1, 3));
  assert.deepEqual(report.errors, [
    { did: carol, errorCode: "IdentityChanged" },
  ]);

  // Reconciliation finishes the move; the worker only records it.
  Object.assign(m.phases.get(id), { phase: "complete", lastError: null });
  await drainHosts();
  assert.equal(m.calls.length, 4);
  assert.deepEqual(await f.stored(carol), ["complete", id, null]);
  report = await f.report();
  assert.equal(report.state, "complete");
  assert.deepEqual(report.counts, tally(0, 0, 4));
});

test("an account whose move is refused at admission returns to pending, and its next start uses a new transfer id", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  await betweenPasses();
  const m = moves();
  let refusals = 1;
  m.behave(async () =>
    refusals-- > 0
      ? {
          phase: "refused",
          lastError: null,
          error: new HttpError(
            409,
            "PdsLifecycleIneligible",
            "The destination cannot accept a new migration",
          ),
        }
      : { phase: "complete" },
  );
  const { drainHosts } = worker(f, m);

  await drainHosts();
  const spent = (await f.item(alice)).transfer_id;
  assert.equal((await m.transferStatus(spent)).phase, "refused");
  assert.deepEqual(await f.stored(alice), [
    "pending",
    spent,
    "PdsLifecycleIneligible",
  ]);
  assert.deepEqual((await f.report()).counts, tally(3, 0, 0));

  await drainHosts();
  await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol]);

  await drainHosts();
  const retry = m.calls.at(-1);
  assert.equal(retry.did, alice);
  assert.notEqual(retry.transferId, spent);
  assert.deepEqual(await f.stored(alice), ["complete", retry.transferId, null]);
  assert.equal(m.phases.get(spent).phase, "refused", "one id names one move");
  assert.equal(m.phases.size, 4, "the refused move and three completed moves");
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, tally(0, 0, 3));
});

test("nothing starts and no item changes while the source is unreadable, the destination is ineligible or the run has no destination; an open gate starts a move on the next pass", async (t) => {
  const f = await fixture(t);
  const [alice] = await placeThree(f);
  await f.place("other", "dave");
  await f.drains.start("source", start());
  await f.drains.start("other", start(null));
  const m = moves();
  const { drainHosts, gate } = worker(f, m, { hosts: ["source", "other"] });
  const before = await f.rows();
  for (const [closed, hostId] of [
    ["unreadable", "source"],
    ["ineligible", "target"],
  ]) {
    gate[closed].add(hostId);
    await drainHosts();
    assert.deepEqual(m.calls, [], closed);
    assert.deepEqual(await f.rows(), before, closed);
    gate[closed].clear();
  }

  await drainHosts();
  assert.deepEqual(moved(m), [alice]);
  const after = await f.rows();
  assert.deepEqual(
    after.items.filter((item) => item.did !== alice),
    before.items.filter((item) => item.did !== alice),
  );
  assert.deepEqual(after.runs, before.runs);
});

test("an account that lands on the host while a pass is moving another account is picked up and moved before the run completes", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  await f.drains.start("source", start());
  const m = moves();
  let late;
  // The account lands while the pass is already moving another one.
  m.behave(async (input) => {
    if (input.did === alice) late = await f.land("source", "frank", 1_000_001);
    return { phase: "complete" };
  });
  const { drainHosts } = worker(f, m);
  await drainHosts();
  assert.deepEqual(moved(m), [alice]);
  let report = await f.report();
  assert.equal(
    report.state,
    "active",
    "a run whose host still holds an account stays open",
  );
  assert.deepEqual(report.counts, tally(1, 0, 1));
  await drainHosts();
  assert.deepEqual(moved(m), [alice, late]);
  report = await f.report();
  assert.equal(report.state, "complete");
  assert.deepEqual(report.counts, tally(0, 0, 2));
});

test("hosts without an active run are left alone: nothing is moved, no item changes and no gate is asked", async (t) => {
  const f = await fixture(t);
  // A host with an account and no run.
  await f.place("target", "gina");
  // A finished run.
  const alice = await f.place("source", "alice");
  const finished = await f.drains.start("source", start());
  await f.drains.recordAdmitted(finished.id, alice, "transfer-done");
  await f.drains.recordOutcome(finished.id, alice, "transfer-done", {
    state: "complete",
    errorCode: null,
  });
  await f.drains.complete(finished.id, 1);
  // A cancelled run that still has an open item.
  await f.place("other", "bob");
  const cancelled = await f.drains.start("other", start());
  await f.db.update(
    "pds_host_drains",
    { state: "cancelled" },
    eq(f.db.tables.pds_host_drains.id, cancelled.id),
  );
  const m = moves();
  const asked = [];
  const { drainHosts, gate } = worker(f, m, {
    hosts: ["target", "source", "other"],
    drains: {
      ...f.drains,
      async topUp(...args) {
        asked.push("topUp");
        return f.drains.topUp(...args);
      },
      async listOpen(...args) {
        asked.push("listOpen");
        return f.drains.listOpen(...args);
      },
    },
  });
  const before = await f.rows();
  assert.deepEqual(
    before.items.map((item) => item.state),
    ["complete", "pending"],
  );
  await drainHosts();
  assert.deepEqual(m.calls, []);
  assert.deepEqual(gate.asked, []);
  // Nothing is added to any run, and a host with no run or a finished run is
  // not asked at all. Nor is a cancelled run that holds no `admitted` item:
  // the worker settles only one that still does, and this one's item is
  // `pending`.
  assert.deepEqual(asked, []);
  assert.deepEqual(await f.rows(), before);
});

test(
  "two workers on two connections move each account once, under one transfer id",
  { skip: process.env.CONTRACT_DATABASE_BACKEND !== "postgresql" },
  async (t) => {
    const f = await fixture(t);
    const accounts = await placeThree(f);
    accounts.push(await f.place("source", "dave"));
    await f.drains.start("source", start());
    const m = moves();
    // The moves of the run that are in flight at once, and the most seen.
    const flying = new Set();
    let mostInFlight = 0;
    // A move stays in flight long enough for the other worker to read its item.
    m.behave(async (input) => {
      flying.add(input.transferId);
      mostInFlight = Math.max(mostInFlight, flying.size);
      await new Promise((resolve) => setTimeout(resolve, 20));
      flying.delete(input.transferId);
      return { phase: "complete" };
    });
    const workers = [worker(f, m), worker(f, m, { drains: f.peerDrains })];
    for (let round = 0; round < 10; round++) {
      if ((await f.report()).state !== "active") break;
      await Promise.all(workers.map((other) => other.drainHosts()));
    }
    const done = await f.report();
    assert.equal(done.state, "complete");
    assert.deepEqual(done.counts, tally(0, 0, 4));
    const { items } = await f.rows();
    assert.equal(items.length, 4);
    assert.ok(items.every((item) => item.state === "complete"));
    assert.equal(mostInFlight, 1, "one move of the run is in flight at a time");
    for (const did of accounts) {
      const ids = new Set(
        m.calls
          .filter((call) => call.did === did)
          .map((call) => call.transferId),
      );
      assert.equal(ids.size, 1, `${did} was moved under one transfer id`);
      assert.equal(
        items.find((item) => item.did === did).transfer_id,
        [...ids][0],
      );
    }
    assert.equal(m.phases.size, 4, "one move per account");
  },
);

test(
  "a second worker that reads an item while the first is still admitting its move starts that move under the same id",
  // A held move that is never released must fail the test, not hang the
  // suite. On PostgreSQL the tests of this file have taken up to 72 seconds,
  // so the limit leaves room above the slowest of them.
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t);
    const [alice, bob, carol] = await placeThree(f);
    await f.drains.start("source", start());
    // The id the first worker saves must be stamped after the items were
    // made, or its item ties with the others and lists first.
    await betweenPasses();
    const m = moves();
    const admit = m.hold(alice);
    t.after(admit);
    const first = worker(f, m);
    const second = worker(f, m, { drains: f.peerDrains });
    // A pass that a failed assertion leaves pending must not reject unobserved.
    const unobserved = (pass) => void pass.catch(() => {});
    // The first worker saves its id, which puts its item behind the others,
    // and calls the move. The move has not written its journal yet.
    const held = m.arrived();
    const firstPass = first.drainHosts();
    unobserved(firstPass);
    await held;
    const id = (await f.item(alice)).transfer_id;
    assert.deepEqual(await f.stored(alice), ["admitted", id, null]);
    assert.equal(await m.transferStatus(id), null);
    // The other accounts come first for the second worker, and are not
    // admitted while alice's move is in flight. No move exists under the
    // saved id, so the second worker starts that same move. It does not take
    // a new id.
    const again = m.arrived();
    const secondPass = second.drainHosts();
    unobserved(secondPass);
    assert.deepEqual(await again, m.calls[0]);
    assert.deepEqual(await f.stored(bob), ["pending", null, null]);
    assert.deepEqual(await f.stored(carol), ["pending", null, null]);
    admit();
    await Promise.all([firstPass, secondPass]);
    assert.deepEqual(await f.stored(alice), ["complete", id, null]);
    assert.equal(m.phases.size, 1, "one move for alice");
    // The run goes on with the others once that move has ended.
    await first.drainHosts();
    await first.drainHosts();
    assert.deepEqual(moved(m), [alice, alice, bob, carol]);
    assert.equal(m.phases.size, 3, "one move per account");
    const done = await f.report();
    assert.equal(done.state, "complete");
    assert.deepEqual(done.counts, tally(0, 0, 3));
  },
);

test("a store failure on one host's run is reported once the pass is over and does not stop another host's run in that pass", async (t) => {
  const f = await fixture(t);
  // Id order meets the failing run (`other`) before the healthy one.
  const alice = await f.place("other", "alice");
  const bob = await f.place("source", "bob");
  const broken = await f.drains.start("other", start());
  await f.drains.start("source", start());
  const untouched = await f.item(alice);
  const m = moves();
  const { drainHosts } = worker(f, m, {
    hosts: ["source", "other"],
    drains: {
      ...f.drains,
      async listOpen(drainId, limit) {
        if (drainId === broken.id) throw new Error("StoreUnavailable");
        return f.drains.listOpen(drainId, limit);
      },
    },
  });
  await assert.rejects(
    drainHosts(),
    (error) =>
      error instanceof AggregateError &&
      error.errors.length === 1 &&
      error.errors[0].message === "StoreUnavailable",
  );
  assert.deepEqual(moved(m), [bob]);
  assert.deepEqual(await f.stored(bob), [
    "complete",
    m.calls[0].transferId,
    null,
  ]);
  assert.deepEqual(await f.item(alice), untouched);
});

for (const [left, change] of [
  ["deleted", { status: "deleted" }],
  ["departed", { status: "departed" }],
  ["placed on another host", { pds_id: "other" }],
])
  test(`an account ${left} after its item existed is released: its item is cancelled with no error code and no longer holds the run open`, async (t) => {
    const f = await fixture(t);
    const [alice, bob, carol] = await placeThree(f);
    await f.drains.start("source", start());
    await f.updateAccount(alice, change);
    const m = moves();
    refuseMoveFor(m, alice);
    const { drainHosts } = worker(f, m);

    await drainHosts();
    const id = (await f.item(alice)).transfer_id;
    assert.ok(id, "the id was saved before the call");
    assert.equal(await m.transferStatus(id), null, "no move was left behind");
    assert.deepEqual(await f.stored(alice), ["cancelled", id, null]);
    let report = await f.report();
    assert.equal(report.state, "active", "two accounts still to move");
    assert.deepEqual(report.counts, { ...tally(2, 0, 0), cancelled: 1 });
    assert.deepEqual(report.errors, []);

    await drainHosts();
    await drainHosts();
    assert.deepEqual(moved(m), [alice, bob, carol], "not tried again");
    assert.deepEqual(await f.stored(alice), ["cancelled", id, null]);
    report = await f.report();
    assert.equal(report.state, "complete");
    assert.deepEqual(report.counts, { ...tally(0, 0, 2), cancelled: 1 });
  });

test("an item whose move failed is not restarted while another move of the run progresses, and is restarted under its saved id once that one has ended", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  const m = moves();
  refuseMoveFor(m, alice);
  const first = worker(f, m);
  const second = worker(f, m);
  await first.drainHosts();
  const id = m.calls[0].transferId;
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "DrainAccountIneligible",
  ]);
  // The account can move again. Another worker holds bob's move in flight,
  // before it writes its journal.
  await f.updateAccount(alice, { status: "active" });
  m.behave(async () => ({ phase: "complete" }));
  const release = m.hold(bob);
  t.after(release);
  // A pass that a failed assertion leaves pending must not reject unobserved.
  const unobserved = (pass) => void pass.catch(() => {});
  const held = m.arrived();
  const passA = first.drainHosts();
  unobserved(passA);
  await held;
  // For the second worker the items list carol, alice, then bob. The store
  // refuses the admission of the first two: bob's item is progressing.
  const again = m.arrived();
  const passB = second.drainHosts();
  unobserved(passB);
  await again;
  assert.deepEqual(moved(m), [alice, bob, bob], "alice is not restarted");
  release();
  await Promise.all([passA, passB]);
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "DrainAccountIneligible",
  ]);
  assert.deepEqual(await f.stored(carol), ["pending", null, null]);
  // Nothing else is in flight: the move is started again under the same id,
  // after the one pending account before it.
  await first.drainHosts();
  await first.drainHosts();
  assert.deepEqual(moved(m), [alice, bob, bob, carol, alice]);
  assert.equal(m.calls.at(-1).transferId, id);
  assert.deepEqual(await f.stored(alice), ["complete", id, null]);
});

test("a pass in which the only admitted item is found refused still starts the next item in the same pass", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  const bob = await f.place("source", "bob");
  const run = await f.drains.start("source", start());
  const m = moves();
  // Alice's item is listed admitted with no error code, under an id whose
  // move exists.
  const id = "transfer-a";
  await f.drains.recordAdmitted(run.id, alice, id);
  m.phases.set(id, {
    did: alice,
    phase: "refused",
    lastError: "PdsLifecycleIneligible",
  });
  const { drainHosts } = worker(f, m);
  // The move is found refused: the item goes back to pending with the
  // move's error, and is not a move in progress.
  await drainHosts();
  assert.deepEqual(moved(m), [bob]);
  assert.deepEqual(await f.stored(alice), [
    "pending",
    id,
    "PdsLifecycleIneligible",
  ]);
  assert.deepEqual(await f.stored(bob), [
    "complete",
    m.calls[0].transferId,
    null,
  ]);
});

test("a pass in which a move of the run is progressing makes no admission and starts nothing for that run", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  await f.place("source", "bob");
  await f.drains.start("source", start());
  // Another node's move of alice is in flight: its item is admitted with no
  // error code and its move exists.
  await f.drains.recordAdmitted((await f.report()).id, alice, "transfer-a");
  const m = moves();
  m.phases.set("transfer-a", {
    did: alice,
    phase: "source-frozen",
    lastError: null,
  });
  const admissions = [];
  const { drainHosts } = worker(f, m, {
    drains: {
      ...f.drains,
      async recordAdmitted(...args) {
        admissions.push(args[1]);
        return f.drains.recordAdmitted(...args);
      },
    },
  });
  const before = await f.rows();
  await drainHosts();
  assert.deepEqual(admissions, []);
  assert.deepEqual(m.calls, []);
  assert.deepEqual(await f.rows(), before);
});

test("an unfinished move is never released, also when its account is already on the destination; the item completes with the move", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  const m = moves();
  m.behave(async (input) => {
    if (input.did !== carol) return { phase: "complete" };
    await f.updateAccount(carol, { pds_id: "target" });
    return {
      phase: "target-created",
      lastError: "OperationRecoveryRequired",
      error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
    };
  });
  const released = [];
  const { drainHosts } = worker(f, m, {
    drains: {
      ...f.drains,
      releaseDeparted: (...args) => {
        released.push(args);
        return f.drains.releaseDeparted(...args);
      },
    },
  });
  for (let pass = 0; pass < 3; pass++) await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol]);
  const id = (await f.item(carol)).transfer_id;
  assert.deepEqual(await f.stored(carol), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  assert.deepEqual((await f.report()).counts, tally(0, 1, 2));

  await drainHosts();
  await drainHosts();
  assert.deepEqual(
    released,
    [],
    "a move that exists is left to reconciliation",
  );
  assert.equal(m.calls.length, 3);
  assert.deepEqual(await f.stored(carol), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  assert.equal((await f.report()).state, "active");

  Object.assign(m.phases.get(id), { phase: "complete", lastError: null });
  await drainHosts();
  assert.deepEqual(await f.stored(carol), ["complete", id, null]);
  assert.deepEqual(released, []);
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.deepEqual(done.counts, tally(0, 0, 3));
});

test("the saved state of a move decides, never the thrown code: PdsLifecycleIneligible over an unfinished move keeps the item admitted under the same id", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  await f.drains.start("source", start());
  const m = moves();
  // The destination refused after admission. The move stays unfinished, and
  // every call under its id answers the refusal.
  m.behave(async (input) =>
    input.did === carol
      ? {
          phase: "authorized",
          lastError: "PdsLifecycleIneligible",
          error: new HttpError(
            409,
            "PdsLifecycleIneligible",
            "The destination cannot accept a new migration",
          ),
        }
      : { phase: "complete" },
  );
  const { drainHosts } = worker(f, m);
  for (let pass = 0; pass < 5; pass++) await drainHosts();
  const id = (await f.item(carol)).transfer_id;
  assert.deepEqual(
    moved(m),
    [alice, bob, carol],
    "the unfinished move is not started again under any id",
  );
  assert.deepEqual(await f.stored(carol), [
    "admitted",
    id,
    "PdsLifecycleIneligible",
  ]);
  assert.equal(m.phases.size, 3, "no second move under a new id");
  const report = await f.report();
  assert.equal(report.state, "active", "a blocked account keeps the run open");
  assert.deepEqual(report.counts, tally(0, 1, 2));
});

test("each run with an open gate starts its own move in a pass, and a closed gate holds only its own host", async (t) => {
  const f = await fixture(t);
  const here = [
    await f.place("source", "alice"),
    await f.place("source", "carol"),
  ];
  const there = [await f.place("other", "bob"), await f.place("other", "dave")];
  await f.drains.start("source", start());
  await f.drains.start("other", start());
  const m = moves();
  const { drainHosts, gate } = worker(f, m, { hosts: ["source", "other"] });

  await drainHosts();
  assert.deepEqual(
    moved(m),
    [there[0], here[0]],
    "one move per run, hosts in id order",
  );

  gate.unreadable.add("source");
  await drainHosts();
  assert.deepEqual(
    moved(m),
    [there[0], here[0], there[1]],
    "the other host's run goes on",
  );
  assert.deepEqual(await f.stored(here[1]), ["pending", null, null]);
  assert.equal((await f.report("other")).state, "complete");
  assert.equal((await f.report("source")).state, "active");

  gate.unreadable.clear();
  await drainHosts();
  assert.deepEqual(moved(m), [there[0], here[0], there[1], here[1]]);
  assert.equal((await f.report("source")).state, "complete");
});

test("a store write that was refused because the row changed first is dropped: the item is left alone and does not use the limit, and the pass resolves", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  const bob = await f.place("source", "bob");
  await f.drains.start("source", start());
  const m = moves();
  // Another node takes the first item between the worker's read and its
  // write, and finishes the run before the worker can.
  let taken = true;
  const { drainHosts } = worker(f, m, {
    drains: {
      ...f.drains,
      async recordAdmitted(...args) {
        if (taken) {
          taken = false;
          throw new Error("PdsDrainConflict");
        }
        return f.drains.recordAdmitted(...args);
      },
      async complete() {
        throw new Error("PdsDrainConflict");
      },
    },
  });
  const before = await f.item(alice);
  await drainHosts();
  assert.deepEqual(
    moved(m),
    [bob],
    "the next item is started in the same pass",
  );
  assert.deepEqual(await f.item(alice), before, "the taken item is left alone");

  await drainHosts();
  assert.deepEqual(moved(m), [bob, alice]);
  assert.deepEqual(await f.stored(alice), [
    "complete",
    m.calls[1].transferId,
    null,
  ]);
  assert.equal(
    (await f.report()).state,
    "active",
    "the store refused to complete the run; a later pass asks again",
  );
});

test("a cancelled run is only settled: nothing is started, added or ended, and each unfinished move ends its item complete or cancelled", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  const dave = await f.place("source", "dave");
  const run = await f.drains.start("source", start());
  const m = moves({ db: f.db });
  // After the first account moved, every move stops unfinished.
  const unfinished = {
    phase: "source-frozen",
    lastError: "OperationRecoveryRequired",
    error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
  };
  m.behave(async (input) =>
    input.did === alice ? { phase: "complete" } : unfinished,
  );
  const { drainHosts, gate } = worker(f, m);
  for (let pass = 0; pass < 3; pass++) await drainHosts();
  assert.deepEqual(moved(m), [alice, bob, carol]);
  const [bobId, carolId] = [await f.item(bob), await f.item(carol)].map(
    (item) => item.transfer_id,
  );
  // The operator cancels. The two unfinished moves are left to finish.
  const cancelled = await f.drains.cancel("source", run.id, run.version);
  assert.deepEqual(cancelled.counts, { ...tally(0, 2, 1), cancelled: 1 });
  assert.equal(cancelled.finishing, 2);
  const called = m.calls.length;
  const asked = gate.asked.length;
  // An account that lands now gets no item: the run is not added to.
  const late = await f.land("source", "frank", 1_000_001);
  await drainHosts();
  await drainHosts();
  assert.equal(m.calls.length, called, "no move is called");
  assert.equal(gate.asked.length, asked, "no gate is asked");
  assert.equal(await f.item(late), undefined);
  assert.deepEqual(await f.stored(bob), [
    "admitted",
    bobId,
    "OperationRecoveryRequired",
  ]);
  assert.deepEqual(await f.report(), {
    ...cancelled,
    errors: [
      { did: bob, errorCode: "OperationRecoveryRequired" },
      { did: carol, errorCode: "OperationRecoveryRequired" },
    ],
  });
  // One move completes; the other is refused.
  Object.assign(m.phases.get(bobId), { phase: "complete", lastError: null });
  Object.assign(m.phases.get(carolId), { phase: "refused", lastError: null });
  await drainHosts();
  assert.deepEqual(await f.stored(bob), ["complete", bobId, null]);
  assert.deepEqual(await f.stored(carol), [
    "cancelled",
    carolId,
    "PdsLifecycleIneligible",
  ]);
  // With nothing left open, the run is still the cancelled one.
  const after = await f.report();
  assert.equal(after.state, "cancelled");
  assert.equal(after.version, cancelled.version);
  assert.equal(after.finishing, 0);
  assert.deepEqual(after.counts, { ...tally(0, 0, 2), cancelled: 2 });
  assert.deepEqual(await f.stored(alice), [
    "complete",
    m.calls[0].transferId,
    null,
  ]);
  assert.deepEqual(await f.stored(dave), ["cancelled", null, null]);
  assert.deepEqual(moved(m), [alice, bob, carol]);
});

test(
  "a cancel that lands between an item's admission and its move's first write leaves the move refused and the item cancelled",
  // A held move that is never released must fail the test, not hang the
  // suite, on PostgreSQL as on SQLite.
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture(t);
    const [alice, bob] = [
      await f.place("source", "alice"),
      await f.place("source", "bob"),
    ];
    const run = await f.drains.start("source", start());
    const asked = [];
    const m = moves({
      authorize: (input) => {
        asked.push(input);
        return f.drains.assertAdmitted(
          input.drainId,
          input.did,
          input.transferId,
        );
      },
    });
    const admit = m.hold(alice);
    t.after(admit);
    const { drainHosts, gate } = worker(f, m);
    // A pass that a failed assertion leaves pending must not reject unobserved.
    const unobserved = (pass) => void pass.catch(() => {});
    const held = m.arrived();
    const pass = drainHosts();
    unobserved(pass);
    await held;
    const id = (await f.item(alice)).transfer_id;
    assert.deepEqual(await f.stored(alice), ["admitted", id, null]);
    // The operator cancels now. Nothing of the move exists yet, so its item
    // is cancelled with the rest.
    const cancelled = await f.drains.cancel("source", run.id, run.version);
    assert.deepEqual(cancelled.counts, { ...tally(0, 0, 0), cancelled: 2 });
    assert.equal(cancelled.finishing, 0);
    admit();
    await pass;
    // The move asked as it was about to write, and was refused.
    assert.deepEqual(asked, [
      {
        did: alice,
        sourcePdsId: "source",
        targetPdsId: "target",
        transferId: id,
        drainId: run.id,
      },
    ]);
    assert.deepEqual(moved(m), [alice], "nothing else is started");
    assert.equal(await m.transferStatus(id), null, "no move was left");
    assert.deepEqual(await f.stored(alice), ["cancelled", id, null]);
    assert.deepEqual(await f.stored(bob), ["cancelled", null, null]);
    assert.deepEqual(await f.report(), { ...cancelled, errors: [] });
    assert.deepEqual(gate.asked, ["source:source", "destination:target"]);
  },
);

test("the host's run is its active run, whatever the clock says of an earlier one: it is read, worked by a pass and cancelled", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  const first = await f.drains.start("source", start());
  await f.drains.cancel("source", first.id, first.version);
  const second = await f.drains.start(
    "source",
    // The host is draining since the first start moved its lifecycle version on.
    { ...start(), expectedLifecycleVersion: 2, commandKey: "drain-2" },
  );
  const stampEarlier = (values) =>
    f.db.update(
      "pds_host_drains",
      values,
      eq(f.db.tables.pds_host_drains.id, first.id),
    );
  // Both runs made in one millisecond.
  await stampEarlier({ created_at: second.createdAt });
  let run = await f.drains.read("source");
  assert.equal(run.id, second.id);
  assert.equal(run.state, "active");
  // And also when the clock calls the earlier run the later one.
  await stampEarlier({ created_at: second.createdAt + 1 });
  run = await f.drains.read("source");
  assert.equal(run.id, second.id);
  // A pass works that run: alice's move starts under its id and is left
  // unfinished.
  const m = moves({ db: f.db });
  m.behave(async () => ({
    phase: "source-frozen",
    lastError: "OperationRecoveryRequired",
    error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
  }));
  await worker(f, m).drainHosts();
  assert.deepEqual(moved(m), [alice]);
  assert.equal(m.calls[0].drainId, second.id);
  assert.deepEqual(
    (await f.db.read("pds_host_drain_items"))
      .filter((item) => item.drain_id === second.id)
      .map(({ state, transfer_id, last_error_code }) => [
        state,
        transfer_id,
        last_error_code,
      ]),
    [["admitted", m.calls[0].transferId, "OperationRecoveryRequired"]],
  );
  // The operator's cancel ends that run. The earlier one stays as it was.
  const cancelled = await f.drains.cancel("source", second.id, second.version);
  assert.equal(cancelled.id, second.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.version, second.version + 1);
  assert.equal(cancelled.finishing, 1);
  assert.equal(
    (await f.db.read("pds_host_drains")).find((run) => run.id === first.id)
      .version,
    first.version + 1,
  );
});

/** A cancelled run with one item `admitted` under a move that stopped
 * unfinished: what a cancel leaves to finish. */
async function cancelledWithUnfinishedMove(t) {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  const run = await f.drains.start("source", start());
  const m = moves({ db: f.db });
  m.behave(async () => ({
    phase: "source-frozen",
    lastError: "OperationRecoveryRequired",
    error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
  }));
  await worker(f, m).drainHosts();
  const id = (await f.item(alice)).transfer_id;
  const cancelled = await f.drains.cancel("source", run.id, run.version);
  assert.equal(cancelled.finishing, 1);
  return { f, m, alice, id, cancelled };
}

test("on a cancelled run one pass gives up the item whose move has not started: it calls abandon once, the item ends abandoned with no error, and finishing drops by one", async (t) => {
  const { f, m, alice, id, cancelled } = await cancelledWithUnfinishedMove(t);
  m.abandonable.add(alice);
  await worker(f, m).drainHosts();
  assert.deepEqual(m.abandons, [id]);
  assert.deepEqual(await f.stored(alice), ["abandoned", id, null]);
  const after = await f.report();
  assert.equal(after.state, "cancelled");
  assert.equal(after.finishing, cancelled.finishing - 1);
  assert.deepEqual(after.counts, { ...tally(0, 0, 0, 0), abandoned: 1 });
  assert.deepEqual(after.errors, []);
  // An item that ended is not asked about again, and nothing is started.
  await worker(f, m).drainHosts();
  assert.deepEqual(m.abandons, [id]);
  assert.deepEqual(moved(m), [alice]);
});

test("on a cancelled run the item of a move that cannot be given up stays admitted with its error, and completes when the move does", async (t) => {
  const { f, m, alice, id } = await cancelledWithUnfinishedMove(t);
  await worker(f, m).drainHosts();
  assert.deepEqual(m.abandons, [id]);
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  assert.equal((await f.report()).finishing, 1);
  // Asked again on the next pass, for as long as the move is unfinished.
  await worker(f, m).drainHosts();
  assert.deepEqual(m.abandons, [id, id]);
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  Object.assign(m.phases.get(id), { phase: "complete", lastError: null });
  await worker(f, m).drainHosts();
  assert.deepEqual(m.abandons, [id, id], "a move that ended is not asked");
  assert.deepEqual(await f.stored(alice), ["complete", id, null]);
  assert.equal((await f.report()).finishing, 0);
});

test(
  "a worker that dies between the abandon and its record leaves the item admitted; the next worker's pass ends it abandoned from what the move saved, without asking again",
  // A held pass that a failed assertion leaves pending must fail the test,
  // not hang the suite, on PostgreSQL as on SQLite.
  { timeout: 120_000 },
  async (t) => {
    const { f, m, alice, id } = await cancelledWithUnfinishedMove(t);
    m.abandonable.add(alice);
    // The first worker is told the move was given up and never gets to record
    // that: its pass does not come back.
    let gaveUp;
    const abandoned = new Promise((resolve) => {
      gaveUp = () => resolve("given up");
    });
    const dying = worker(f, {
      ...m,
      async abandon(transferId) {
        await m.abandon(transferId);
        gaveUp();
        await new Promise(() => {});
      },
    });
    // A pass that never comes back must not reject unobserved. A pass that
    // does come back did not give the move up.
    const pass = dying.drainHosts().catch(() => {});
    assert.equal(
      await Promise.race([abandoned, pass.then(() => "ended")]),
      "given up",
    );
    assert.equal((await m.transferStatus(id)).abandoned, true);
    assert.deepEqual(await f.stored(alice), [
      "admitted",
      id,
      "OperationRecoveryRequired",
    ]);
    await worker(f, m).drainHosts();
    assert.deepEqual(
      m.abandons,
      [id],
      "the move is not asked to be given up twice",
    );
    assert.deepEqual(await f.stored(alice), ["abandoned", id, null]);
    assert.equal((await f.report()).finishing, 0);
  },
);

test("what abandon answers is not read: the item ends abandoned only when the move's saved state says so, and stays admitted when the answer says abandoned but the move does not", async (t) => {
  const { f, m, alice, id } = await cancelledWithUnfinishedMove(t);
  // The move answers "abandoned", but its saved state, as after a crash, is
  // still unfinished.
  const answering = worker(f, {
    ...m,
    async abandon(transferId) {
      m.abandons.push(transferId);
      return "abandoned";
    },
  });
  await answering.drainHosts();
  assert.deepEqual(m.abandons, [id]);
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  assert.equal((await f.report()).finishing, 1);
  // Another node then gives the move up: the saved state ends the item.
  Object.assign(m.phases.get(id), {
    phase: "refused",
    lastError: null,
    abandoned: true,
  });
  await answering.drainHosts();
  assert.deepEqual(m.abandons, [id], "an ended move is not asked");
  assert.deepEqual(await f.stored(alice), ["abandoned", id, null]);
});

test("on an active run abandon is never called, not for an unfinished move nor for an item not started; only the pass after a cancel calls it", async (t) => {
  const f = await fixture(t);
  const [alice, bob] = [
    await f.place("source", "alice"),
    await f.place("source", "bob"),
  ];
  const run = await f.drains.start("source", start());
  const m = moves({ db: f.db });
  m.abandonable.add(alice).add(bob);
  m.behave(async () => ({
    phase: "source-frozen",
    lastError: "OperationRecoveryRequired",
    error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
  }));
  const { drainHosts, gate } = worker(f, m);
  await drainHosts();
  // The destination then stops taking accounts, so the second account is
  // never started.
  gate.ineligible.add("target");
  await drainHosts();
  const id = (await f.item(alice)).transfer_id;
  assert.deepEqual(await f.stored(alice), [
    "admitted",
    id,
    "OperationRecoveryRequired",
  ]);
  assert.deepEqual(await f.stored(bob), ["pending", null, null]);
  assert.deepEqual(m.abandons, []);
  // The cancel ends the run. Its pass gives up the unfinished move.
  const cancelled = await f.drains.cancel("source", run.id, run.version);
  assert.equal(cancelled.finishing, 1);
  await drainHosts();
  assert.deepEqual(m.abandons, [id]);
  assert.deepEqual(await f.stored(alice), ["abandoned", id, null]);
  assert.deepEqual(await f.stored(bob), ["cancelled", null, null]);
});

test("an older cancelled run of the host is settled on each pass too: its item that can be given up ends abandoned and its other item ends with its move, while only the newer run starts moves", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  const first = await f.drains.start("source", start());
  const m = moves({ db: f.db });
  m.abandonable.add(alice);
  // The first two moves stop unfinished; the third completes.
  const unfinished = {
    phase: "source-frozen",
    lastError: "OperationRecoveryRequired",
    error: new HttpError(409, "OperationRecoveryRequired", "Paused"),
  };
  m.behave(async (input) =>
    input.did === carol ? { phase: "complete" } : unfinished,
  );
  const { drainHosts } = worker(f, m);
  for (let pass = 0; pass < 3; pass++) await drainHosts();
  const itemOf = async (drainId, did) =>
    (await f.db.read("pds_host_drain_items")).find(
      (row) => row.drain_id === drainId && row.did === did,
    );
  const stored = async (drainId, did) => {
    const { state, transfer_id, last_error_code } = await itemOf(drainId, did);
    return [state, transfer_id, last_error_code];
  };
  const [aliceId, bobId] = [
    (await itemOf(first.id, alice)).transfer_id,
    (await itemOf(first.id, bob)).transfer_id,
  ];
  assert.equal(
    (await f.drains.cancel("source", first.id, first.version)).finishing,
    2,
  );
  // A new run starts before the next pass. It is the host's current run.
  const second = await f.drains.start("source", {
    ...start(),
    expectedLifecycleVersion: 2,
    commandKey: "drain-2",
  });
  assert.equal((await f.report()).id, second.id);
  const abandons = m.abandons.length;
  const started = m.calls.length;
  await drainHosts();
  // The newer run is worked: it starts one move, under its own id.
  assert.equal(m.calls.length, started + 1);
  assert.equal(m.calls.at(-1).drainId, second.id);
  // The older run is settled in the same pass. Both its unfinished moves are
  // asked; one is given up, and nothing is started for it.
  assert.deepEqual(m.abandons.slice(abandons), [aliceId, bobId]);
  assert.deepEqual(await stored(first.id, alice), ["abandoned", aliceId, null]);
  assert.deepEqual(await stored(first.id, bob), [
    "admitted",
    bobId,
    "OperationRecoveryRequired",
  ]);
  assert.deepEqual(await stored(first.id, carol), [
    "complete",
    (await itemOf(first.id, carol)).transfer_id,
    null,
  ]);
  // The older run's started move ends with it, on a later pass.
  Object.assign(m.phases.get(bobId), { phase: "complete", lastError: null });
  await drainHosts();
  assert.deepEqual(await stored(first.id, bob), ["complete", bobId, null]);
  assert.deepEqual(
    await f.drains.cancelledWithAdmitted("source"),
    [],
    "nothing of the older run is left to settle",
  );
  const again = m.abandons.length;
  await drainHosts();
  assert.equal(m.abandons.length, again, "an ended run is not asked again");
});

test("drain worker skips held accounts, releases pre-existing unstarted items when a hold lands, and completes the run", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  const now = await f.db.databaseTime();
  // Hold alice before starting the drain.
  await f.db.insert(
    "account_departure_holds",
    await departureHold(f.db, {
      did: alice,
      source: "source",
      now,
      idPrefix: "worker-alice",
    }),
  );
  const run = await f.drains.start("source", start());
  const m = moves({ db: f.db });
  // While bob is being moved, carol acquires a departure hold; when carol is
  // next visited, topUp cancels her unstarted item before move() is called.
  m.behave(async (input) => {
    if (input.did === bob) {
      await f.db.insert(
        "account_departure_holds",
        await departureHold(f.db, {
          did: carol,
          source: "source",
          now: now + 1,
          idPrefix: "worker-carol",
        }),
      );
    }
    return { phase: "complete" };
  });
  const { drainHosts } = worker(f, m);
  await drainHosts();
  await drainHosts();

  assert.deepEqual(moved(m), [bob]);
  assert.equal(await f.item(alice), undefined);
  assert.deepEqual(await f.stored(carol), ["cancelled", null, null]);
  assert.equal(
    (await f.db.read("accounts")).find((a) => a.did === alice).status,
    "active",
  );
  assert.equal(
    (await f.db.read("accounts")).find((a) => a.did === carol).status,
    "active",
  );
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.equal(done.counts.complete, 1);
  assert.equal(done.counts.cancelled, 1);
  assert.equal(run.id, done.id);
});

test("drain worker releases an admitted item via releaseDeparted when a hold lands between admission and move refusal", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  const now = await f.db.databaseTime();
  await f.drains.start("source", start());
  const m = moves({ db: f.db });
  // Hold lands after recordAdmitted, causing move() to refuse without writing a journal row.
  m.behave(async () => {
    await f.db.insert(
      "account_departure_holds",
      await departureHold(f.db, {
        did: alice,
        source: "source",
        now,
        idPrefix: "race-alice",
      }),
    );
    return {
      error: new HttpError(
        409,
        "DrainAccountIneligible",
        "Account has an active departure hold",
      ),
    };
  });
  const { drainHosts } = worker(f, m);
  await drainHosts();

  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.equal(done.counts.cancelled, 1);
  assert.equal(done.counts.complete, 0);
  assert.equal(
    (await f.db.read("accounts")).find((a) => a.did === alice).status,
    "active",
  );
});

test("Option 2A host-drain pre-check settles or holds silently departed accounts before move(), does not consume the pass limit, and defers in-flight departures", async (t) => {
  const f = await fixture(t);
  const [alice, bob, carol] = await placeThree(f);
  const now = await f.db.databaseTime();
  await f.drains.start("source", start());
  const m = moves({ db: f.db });
  const observed = [];
  const precheckErrors = [];
  const { drainHosts } = worker(f, m, {
    onPrecheckError: (info) => precheckErrors.push(info),
    observeDeparture: async (did, options) => {
      observed.push([did, options?.deferTransientHolds === true]);
      if (did === alice) {
        // Simulates a user-key-signed departure settling before move().
        await f.updateAccount(alice, { status: "departed" });
        return { kind: "applied" };
      }
      if (did === bob) {
        // Simulates an operator-offline or partial departure persisting a hold.
        await f.db.insert(
          "account_departure_holds",
          await departureHold(f.db, {
            did: bob,
            source: "source",
            now,
            idPrefix: "precheck-bob",
          }),
        );
        return { kind: "held" };
      }
      // Simulates a transient PLC outage on carol: logged and contained so move() still proceeds.
      throw new Error("CustodyEvidenceUnavailable");
    },
  });
  // Because pre-check cancels alice and bob before called() consumes the
  // per-pass move limit (1), a single pass cancels both and still moves carol.
  await drainHosts();

  assert.deepEqual(observed, [
    [alice, true],
    [bob, true],
    [carol, true],
  ]);
  assert.equal(precheckErrors.length, 1);
  assert.equal(precheckErrors[0].did, carol);
  assert.deepEqual(moved(m), [carol]);
  assert.deepEqual((await f.stored(alice))[0], "cancelled");
  assert.deepEqual((await f.stored(bob))[0], "cancelled");
  assert.deepEqual((await f.stored(carol))[0], "complete");
  const done = await f.report();
  assert.equal(done.state, "complete");
  assert.equal(done.counts.cancelled, 2);
  assert.equal(done.counts.complete, 1);
});

test("host-drain pre-check defers an in-flight departure without starting move() or persisting a hold", async (t) => {
  const f = await fixture(t);
  const alice = await f.place("source", "alice");
  await f.drains.start("source", start());
  const m = moves({ db: f.db });
  let phase = "mid-move";
  const { drainHosts } = worker(f, m, {
    observeDeparture: async (did, options) => {
      assert.equal(options?.deferTransientHolds, true);
      if (phase === "mid-move") {
        return {
          kind: "deferred",
          reason: "source-pds-not-deactivated",
          observedHeadCid: "bafy-mid",
        };
      }
      await f.updateAccount(did, { status: "departed" });
      return { kind: "applied" };
    },
  });

  await drainHosts();
  assert.deepEqual(moved(m), []);
  assert.deepEqual((await f.stored(alice))[0], "admitted");
  assert.equal((await f.stored(alice))[2], "DepartureInProgress");
  assert.equal((await f.report()).state, "active");

  phase = "settled";
  await drainHosts();
  assert.deepEqual(moved(m), []);
  assert.deepEqual((await f.stored(alice))[0], "cancelled");
  assert.equal((await f.report()).state, "complete");
});

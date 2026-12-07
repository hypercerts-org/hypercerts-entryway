import assert from "node:assert/strict";
import test from "node:test";
import { eq } from "drizzle-orm";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import {
  assertFreshPdsEnrollment,
  assertNoPdsHostReferences,
} from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { assertOperationsDecoded } from "../../dist/src/database/drizzle/pds-reference-proof.js";
import {
  blocksRetirement,
  readRetirementBlockers,
} from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { retirementFixtureRows } from "../support/retirement-fixture-rows.mjs";

const BLOCKED = { message: "PdsRetirementBlocked" };
const UNMAPPED = { message: "PdsEnrollmentReferencesUnmapped" };
const hostIds = ["host", "other"];
const hosts = hostIds.map((id) => ({
  id,
  did: `did:web:${id}.example`,
  url: `https://${id}.example`,
  internalUrl: `https://internal.${id}.example`,
}));
const urlFor = (hostId) => `https://${hostId}.example`;
const internalUrlFor = (hostId) => `https://internal.${hostId}.example`;
const didFor = (name) => `did:plc:${name.padEnd(24, "a").slice(0, 24)}`;
const statusMethod = "com.atproto.admin.updateSubjectStatus";
const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? String(item) : item,
  );

/**
 * Two associated hosts, `host` and `other`, in the serving phase. Both are
 * enabled while a case puts its records on one of them and are drained after
 * (`drainAll`), as a host is retired from `draining`. Every record is written
 * the way the product's own writers leave it, or as the row the report reads.
 */
async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  const seeded = await seedRegistry(db, hosts);
  const { lifecycle } = seeded;
  // The row alone: the account is not the evidence of a placement that the
  // proof would decode.
  const storage = createAccountStorage(db, async (row) =>
    Boolean(await seeded.registry.readHost(row.pdsId)),
  );
  const drains = createPdsDrainStore(db, lifecycle);
  const now = await db.databaseTime();
  let serial = 0;
  const next = (prefix) => `${prefix}-${++serial}`;
  // A DID holds base32 letters and the digits 2 to 7; a name is letters only.
  const letters = (prefix) => `${prefix}${String.fromCharCode(97 + ++serial)}`;
  const rows = retirementFixtureRows({
    db,
    now,
    next,
    nextArrivalDid: () => didFor(letters("arrival")),
    urlFor,
    internalUrlFor,
  });
  const { operationRow } = rows;
  const attemptRow = (operationId, fields) => ({
    id: next("attempt"),
    operation_id: operationId,
    step: "fixture-step",
    execution_attempt_id: "1",
    worker_id: "retirement-fixture",
    fence: 1,
    target: urlFor("host"),
    method: "fixture.method",
    intent_digest: "d".repeat(64),
    state: "dispatched",
    created_at: now,
    updated_at: now,
    ...fields,
  });
  const f = {
    db,
    seeded,
    lifecycle,
    drains,
    report: (hostId) => readRetirementBlockers(db, hostId),
    retire: (hostId, key = "retire") =>
      lifecycle.transition(hostId, "retire", 1, 2, key),
    async drainAll() {
      for (const id of hostIds)
        if ((await seeded.registry.readHost(id)).lifecycle === "enabled")
          await lifecycle.transition(id, "drain", 1, 1, `drain-${id}`);
    },
    /** An account row on the host; `pdsUrl` is the address it records. */
    account: (hostId, status = "active", pdsUrl = `${urlFor(hostId)}/`) => {
      const name = letters("account");
      return storage.insertAccount({
        did: didFor(name),
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pdsId: hostId,
        pdsUrl,
        pdsRevision: 1,
        status,
      });
    },
    /** An account row of a status the report does not name. No product
     * writer leaves one and the storage refuses the status, so the row is
     * placed through the storage and its status changed past it. */
    async strayAccount(hostId) {
      const name = letters("account");
      const did = didFor(name);
      await storage.insertAccount({
        did,
        email: `${name}@example.test`,
        handle: `${name}.example.test`,
        pdsId: hostId,
        pdsUrl: `${urlFor(hostId)}/`,
        pdsRevision: 1,
        status: "active",
      });
      await db.update(
        "accounts",
        { status: "lost" },
        eq(db.tables.accounts.did, did),
      );
    },
    claimedArrival: rows.claimedArrival,
    reservation: rows.reservation,
    /** A row of the managed move's journal, as the report reads it. */
    move: (did, fields) => {
      const id = next("move");
      return db.set("migration:history", id, {
        id,
        did,
        handle: `${id}.example.test`,
        targetPlcEndpoint: "https://plc.example",
        updatedAt: new Date(),
        ...fields,
      });
    },
    /** A request to the host whose outcome is not known. */
    async uncertainAttempt(hostId) {
      const operationId = next("operation");
      await db.insert(
        "authority_operations",
        operationRow(operationId, "fixture", "pending"),
      );
      await db.insert(
        "external_operation_attempts",
        attemptRow(operationId, { target: internalUrlFor(hostId) }),
      );
    },
    /** A completed status change whose one call went to `url`: a record that
     * only says the host was once called. */
    async statusCall(url) {
      const operationId = next("operation");
      await db.insert(
        "authority_operations",
        operationRow(operationId, "status", "complete"),
      );
      await db.insert(
        "external_operation_attempts",
        attemptRow(operationId, {
          step: statusMethod,
          method: statusMethod,
          target: url,
          state: "acknowledged",
        }),
      );
    },
    /** A completed move into the host whose destination creation was
     * repaired: its first key was superseded by the second, which the journal
     * names. */
    async unusedMoveKey(hostId) {
      const operationId = await f.reservation(
        "managed-migration",
        "dispatched",
        "complete",
        hostId,
      );
      await f.move(didFor("mover"), {
        sourcePdsId: "origin",
        targetPdsId: hostId,
        phase: "complete",
        authorityOperationId: operationId,
        signingKey: "did:key:used",
        kemKey: null,
      });
      for (const [step, key] of [
        ["reserve-target-key:first", "did:key:superseded"],
        ["reserve-target-key:second", "did:key:used"],
      ])
        await db.insert(
          "external_operation_attempts",
          attemptRow(operationId, {
            step,
            method: "com.atproto.server.reserveSigningKey",
            state: "acknowledged",
            result: JSON.stringify({ signingKey: key }),
          }),
        );
    },
    /** A run on the host that was started and then cancelled. */
    async cancelledRun(hostId) {
      const run = await drains.start(hostId, {
        revision: 1,
        expectedLifecycleVersion: 1,
        commandKey: `run-${hostId}`,
      });
      await drains.cancel(hostId, run.id, run.version);
    },
    async snapshot() {
      const tables = {};
      for (const name of Object.keys(db.tables))
        tables[name] = (await db.read(name))
          .map(stableJson)
          .sort((a, b) => Number(a > b) - Number(a < b));
      return tables;
    },
  };
  return f;
}

/**
 * One fixture of each class DR-1 and DR-2 name, each alone. `put` writes it on
 * a host before the hosts are drained; `shows` is the field of the report that
 * counts it.
 */
const classes = {
  "an active account": {
    put: (f, host) => f.account(host),
    shows: (report) => report.placements.active,
  },
  "a deactivated account": {
    put: (f, host) => f.account(host, "deactivated"),
    shows: (report) => report.placements.deactivated,
  },
  "a provisioning account": {
    put: (f, host) => f.account(host, "provisioning"),
    shows: (report) => report.placements.provisioning,
  },
  "an unfinished signup reservation": {
    put: (f, host) =>
      f.reservation("registration", "reserved", "missing", host),
    shows: (report) => report.operations.reservations.registration,
  },
  "a claimed arrival": {
    put: (f, host) => f.claimedArrival(host),
    shows: (report) => report.operations.claimedArrivals,
  },
  "an unfinished move out": {
    put: (f, host) =>
      f.move(didFor("leaver"), {
        sourcePdsId: host,
        targetPdsId: "origin",
        phase: "source-frozen",
      }),
    shows: (report) => report.operations.outboundMoves,
  },
  "an unfinished move in": {
    put: (f, host) =>
      f.reservation("managed-migration", "dispatched", "running", host),
    shows: (report) => report.operations.reservations["managed-migration"],
  },
  "an uncertain attempt to the host": {
    put: (f, host) => f.uncertainAttempt(host),
    shows: (report) => report.operations.uncertainAttempts,
  },
  "an active drain run": {
    put: (f, host) =>
      f.drains.start(host, {
        revision: 1,
        expectedLifecycleVersion: 1,
        commandKey: `run-${host}`,
      }),
    shows: (report) => Number(report.operations.drain === "active"),
  },
  "a retained source copy after a completed move": {
    put: (f, host) =>
      f.move(didFor("leaver"), {
        sourcePdsId: host,
        targetPdsId: "origin",
        phase: "complete",
      }),
    shows: (report) => report.retention.retainedSources,
  },
  "a standalone reserved key": {
    put: (f, host) =>
      f.reservation("unbound-key", "dispatched", "complete", host),
    shows: (report) => report.retention.reservedKeys,
  },
  "an unused key of a terminal move": {
    put: (f, host) => f.unusedMoveKey(host),
    shows: (report) => report.retention.reservedKeys,
  },
  "a deleted account's row": {
    put: (f, host) => f.account(host, "deleted"),
    shows: (report) => report.deletedAccounts,
  },
};

// PostgreSQL opens a schema per fixture.
const timeout = 120_000;

for (const [name, kind] of Object.entries(classes)) {
  test(`${name} on the host refuses its retirement`, { timeout }, async (t) => {
    const f = await fixture(t);
    await kind.put(f, "host");
    await f.drainAll();
    assert.equal(kind.shows(await f.report("host")), 1);
    await assert.rejects(f.retire("host"), BLOCKED);
    assert.equal(
      (await f.seeded.registry.readHost("host")).lifecycle,
      "draining",
    );
  });

  test(
    `${name} on the other host does not refuse the retirement of this one`,
    { timeout },
    async (t) => {
      const f = await fixture(t);
      await kind.put(f, "other");
      await f.drainAll();
      assert.equal(kind.shows(await f.report("other")), 1);
      assert.equal(blocksRetirement(await f.report("host")), false);
      // The proof may still stop on a record it cannot read; not for the host's own.
      const outcome = await f.retire("host").then(
        () => "retired",
        (error) => error.message,
      );
      assert.notEqual(outcome, "PdsRetirementBlocked");
    },
  );
}

test(
  "an account row of a status the report does not name is counted as other, and the report alone refuses the retirement",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.strayAccount("host");
    await f.drainAll();
    const report = await f.report("host");
    assert.deepEqual(report.placements, {
      active: 0,
      deactivated: 0,
      provisioning: 0,
      other: 1,
    });
    assert.equal(blocksRetirement(report), true);
    await assert.rejects(f.retire("host"), BLOCKED);
    assert.equal(
      (await f.seeded.registry.readHost("host")).lifecycle,
      "draining",
    );
  },
);

test(
  "an account row of a status the report does not name on another host does not refuse the retirement of this one",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.strayAccount("other");
    await f.drainAll();
    assert.equal((await f.report("other")).placements.other, 1);
    assert.equal(blocksRetirement(await f.report("host")), false);
    // The row records its own host, so the proof finds no reference to this one.
    assert.equal((await f.retire("host")).lifecycle, "retired");
  },
);

test(
  "a cancelled run with no move left does not block; one with a move still finishing blocks through the move",
  { timeout },
  async (t) => {
    await t.test("no move left", async (sub) => {
      const f = await fixture(sub);
      await f.cancelledRun("host");
      await f.drainAll();
      assert.equal((await f.report("host")).operations.drain, "none");
      assert.equal((await f.retire("host")).lifecycle, "retired");
    });
    await t.test("a move still finishing", async (sub) => {
      const f = await fixture(sub);
      await f.cancelledRun("host");
      await classes["an unfinished move out"].put(f, "host");
      await f.drainAll();
      const report = await f.report("host");
      assert.equal(report.operations.drain, "none");
      assert.equal(report.operations.outboundMoves, 1);
      await assert.rejects(f.retire("host"), BLOCKED);
    });
  },
);

test(
  "a host that only history references name retires, and associating a host with the same address is still refused",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.statusCall(urlFor("host"));
    await f.drainAll();
    assert.equal(blocksRetirement(await f.report("host")), false);
    // Association asks the proof for every kind of reference.
    await assert.rejects(
      f.db.transact(() => assertNoPdsHostReferences(f.db, "host")),
      {
        message: "PdsEnrollmentReferencesExist",
      },
    );
    const candidate = await f.seeded.registry.stageHost(
      {
        hostId: "later",
        serviceDid: "did:web:later.example",
        publicUrl: urlFor("later"),
        internalUrl: urlFor("later"),
        order: 3,
      },
      0,
      "stage-later",
    );
    await f.statusCall(urlFor("later"));
    await assert.rejects(
      f.db.transact(() => assertFreshPdsEnrollment(f.db, candidate)),
      { message: "PdsEnrollmentReferencesExist" },
    );
    assert.equal((await f.retire("host")).lifecycle, "retired");
  },
);

test(
  "a retire that is refused changes nothing, and asking again is refused again",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.account("host");
    await f.drainAll();
    const before = await f.snapshot();
    await assert.rejects(f.retire("host", "first"), BLOCKED);
    await assert.rejects(f.retire("host", "first"), BLOCKED);
    assert.deepEqual(await f.snapshot(), before);
    assert.equal(
      (await f.seeded.registry.readHost("host")).lifecycleVersion,
      2,
    );
  },
);

test(
  "an authority the proof cannot read answers unmapped, not blocked",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.db.set("unrecognized:namespace", "record", { note: "unknown" });
    await f.drainAll();
    assert.equal(blocksRetirement(await f.report("host")), false);
    await assert.rejects(f.retire("host"), UNMAPPED);
    assert.equal(
      (await f.seeded.registry.readHost("host")).lifecycle,
      "draining",
    );
  },
);

test(
  "the unused key of a terminal move is counted for its destination and for no other host",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.unusedMoveKey("host");
    assert.equal((await f.report("host")).retention.reservedKeys, 1);
    assert.deepEqual((await f.report("other")).retention, {
      retainedSources: 0,
      reservedKeys: 0,
    });
    // With a standalone key beside it, both are the host's reserved keys.
    await f.reservation("unbound-key", "dispatched", "complete", "host");
    assert.equal((await f.report("host")).retention.reservedKeys, 2);
  },
);

/**
 * A reference of one kind to `host`, named by a decoder the test registers,
 * for the operation the fixture wrote: where each call site of the comparison
 * sits, a reserved operation's placement and an unreserved operation's
 * references.
 */
async function proofOf(f, site, kind, refusing) {
  const [revision] = (await f.db.read("pds_host_revisions")).filter(
    (row) => row.host_id === "host",
  );
  const references = () => [{ kind, hostId: "host", revision }];
  const evidence = async () => {};
  const registry =
    site === "reserved"
      ? {
          byKind: new Map([
            [
              "registration",
              { placement: references, operation() {}, evidence },
            ],
          ]),
          unreservedByKind: new Map(),
          undecoded: {},
        }
      : {
          byKind: new Map(),
          unreservedByKind: new Map([["status", { references, evidence }]]),
          undecoded: {},
        };
  const candidate = {
    id: "host",
    dids: new Set(),
    endpoints: new Set(),
    canonicalDid: (value) => value,
    canonicalEndpoint: (value) => value,
    refusing,
  };
  return f.db.transact(() =>
    assertOperationsDecoded(f.db, candidate, registry),
  );
}

for (const site of ["reserved", "unreserved"])
  test(
    `the kinds that refuse reach the ${site} operation's comparison`,
    { timeout },
    async (t) => {
      const f = await fixture(t);
      if (site === "reserved")
        await f.reservation("registration", "dispatched", "complete", "host");
      else await f.statusCall(urlFor("elsewhere"));
      const retirement = new Set(["placement", "retention"]);
      for (const kind of ["placement", "retention", "history"]) {
        for (const refusing of [retirement, undefined]) {
          const refuses = refusing === undefined || refusing.has(kind);
          const outcome = proofOf(f, site, kind, refusing);
          if (refuses)
            await assert.rejects(outcome, {
              message: "PdsEnrollmentReferencesExist",
            });
          else await outcome;
        }
      }
    },
  );

test(
  "a record the proof finds that names the host refuses its retirement as blocked",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    // An account placed on the other host that records this host's address.
    await f.account("other", "active", urlFor("host"));
    await f.drainAll();
    assert.equal(blocksRetirement(await f.report("host")), false);
    await assert.rejects(f.retire("host"), BLOCKED);
  },
);

test(
  "a retention reference the report does not count refuses the retirement",
  { timeout },
  async (t) => {
    // A completed registration reservation with no account row: no work is
    // open and nothing is placed, so the report is clean, and the proof reads
    // the reservation as the copy of a host the account is not on.
    const refused = await fixture(t);
    await refused.reservation("registration", "dispatched", "complete", "host");
    await refused.drainAll();
    assert.equal(blocksRetirement(await refused.report("host")), false);
    await assert.rejects(refused.retire("host"), BLOCKED);
    assert.equal(
      (await refused.seeded.registry.readHost("host")).lifecycle,
      "draining",
    );
  },
);

test(
  "the same retention record on the other host does not refuse the retirement of this one",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.reservation("registration", "dispatched", "complete", "other");
    await f.drainAll();
    const outcome = await f.retire("host").then(
      () => "retired",
      (error) => error.message,
    );
    assert.notEqual(outcome, "PdsRetirementBlocked");
  },
);

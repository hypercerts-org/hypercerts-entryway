import assert from "node:assert/strict";
import test from "node:test";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { eq } from "drizzle-orm";
import { createAccountDepartureSettlement } from "../../dist/src/database/drizzle/account-departure.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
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
import https from "node:https";
import {
  createOperationOwnership,
  requestDigest,
} from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsRetention } from "../../dist/src/database/drizzle/pds-retention.js";
import { createPdsHealthSampler } from "../../dist/src/pds/registry-health-sampler.mjs";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { validateAuditObservation } from "../../dist/src/plc/observations.js";
import {
  placementClaimVerifier,
  seedRegistry,
} from "../support/registry-fixture.mjs";
import { retirementFixtureRows } from "../support/retirement-fixture-rows.mjs";
import { departureHold } from "../support/departure-fixture-rows.mjs";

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
  const retention = createPdsRetention(db);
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
    retention,
    /** The request a release of the host needs: the host's lifecycle version,
     * the counts the report shows now, every acknowledgement; `change` alters it. */
    async releaseRequest(hostId, change = (request) => request) {
      const report = await readRetirementBlockers(db, hostId);
      const host = await seeded.registry.readHost(hostId);
      return change({
        expectedLifecycleVersion: host.lifecycleVersion,
        expectedObligations: {
          retainedSources: report.retention.retainedSources,
          reservedKeys: report.retention.reservedKeys,
          deletedAccounts: report.deletedAccounts,
        },
        acknowledgements: {
          returnNoLongerPossible: true,
          operatorOwnsPdsDataAndBackups: true,
          spacesDataNotCarried: true,
        },
        commandKey: "release",
      });
    },
    release: async (hostId, change) =>
      retention.release(hostId, await f.releaseRequest(hostId, change)),
    /** The hosts one pass of the health sampler would claim, ordered. */
    async sampled() {
      const claimed = [];
      const sample = createPdsHealthSampler({
        registry: seeded.registry,
        verifier: { policyFor: () => "policy" },
        intervalMs: 1000,
        timeoutMs: 500,
        health: {
          claim: async (hostId) => {
            claimed.push(hostId);
            throw new Error("PdsHealthNotDue");
          },
        },
      });
      await sample();
      return claimed.sort((a, b) => Number(a > b) - Number(a < b));
    },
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
    /** A completed standalone key reservation as the product leaves it: the
     * operation, the reservation and one acknowledged `reserveSigningKey`
     * attempt. `shape` changes one record: `operation` and `reservation` are
     * rows' fields, `attempt` the attempt's, `firstAttempt: false` drops the
     * reservation's link to it. */
    async standaloneKey(hostId, shape = {}) {
      const operationId = next("operation");
      const attempt = next("attempt");
      await db.insert("authority_operations", {
        ...operationRow(operationId, "unbound-key", "complete"),
        ...shape.operation,
      });
      await db.insert("pds_placement_reservations", {
        id: next("reservation"),
        operation_id: operationId,
        purpose: "unbound-key",
        intent: "d".repeat(64),
        requested_host_id: null,
        host_id: hostId,
        revision: 1,
        target: internalUrlFor(hostId),
        public_target: urlFor(hostId),
        target_steps: JSON.stringify(["reserve-signing-key"]),
        state: "dispatched",
        first_attempt_id: shape.firstAttempt === false ? null : attempt,
        created_at: now,
        ...shape.reservation,
      });
      await db.insert(
        "external_operation_attempts",
        attemptRow(operationId, {
          id: attempt,
          step: "reserve-signing-key",
          method: "com.atproto.server.reserveSigningKey",
          target: urlFor(hostId),
          state: "acknowledged",
          result: JSON.stringify({ signingKey: `did:key:${attempt}` }),
          ...shape.attempt,
        }),
      );
      return operationId;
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
      released: null,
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

const CONFLICT = { message: "PdsRetentionConflict" };
const EXISTS = { message: "PdsEnrollmentReferencesExist" };

/** What a drained host keeps that the reference proof reads, with nobody placed
 * on it: a completed standalone key and a deleted account's row. */
async function retainAll(f, hostId) {
  await f.standaloneKey(hostId);
  await classes["a deleted account's row"].put(f, hostId);
}

test(
  "a drained host that keeps a key and a deleted row retires only after the operator releases them, and the destination keeps resolving",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.account("other");
    await f.drainAll();
    await assert.rejects(f.retire("host"), BLOCKED);
    assert.deepEqual(await f.sampled(), ["host", "other"]);
    const released = await f.release("host");
    assert.deepEqual(released, {
      hostId: "host",
      releasedBy: "operator",
      releasedAt: released.releasedAt,
      obligations: { retainedSources: 0, reservedKeys: 1, deletedAccounts: 1 },
    });
    const covered = (await f.report("host")).retention.released;
    assert.equal(covered.current, true);
    assert.equal(covered.releasedAt, released.releasedAt);
    assert.equal((await f.retire("host")).lifecycle, "retired");
    assert.deepEqual(await f.sampled(), ["other"]);
    const placement = f.seeded.placement();
    assert.equal(await placement.resolveCurrent("host", 1), undefined);
    assert.ok(await placement.resolveCurrent("other", 1));
  },
);

test(
  "a retained copy and an unused move key are released by their counts, and one that appears later is not covered",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await classes["a retained source copy after a completed move"].put(
      f,
      "host",
    );
    await f.unusedMoveKey("host");
    await f.drainAll();
    const released = await f.release("host");
    assert.deepEqual(released.obligations, {
      retainedSources: 1,
      reservedKeys: 1,
      deletedAccounts: 0,
    });
    let report = await f.report("host");
    assert.equal(report.retention.released.current, true);
    assert.equal(blocksRetirement(report), false);
    // A second retained copy, then a second unused key: each is a new
    // obligation the release did not see.
    for (const [index, appear] of [
      () =>
        f.move(didFor("second"), {
          sourcePdsId: "host",
          targetPdsId: "origin",
          phase: "complete",
        }),
      () => f.unusedMoveKey("host"),
    ].entries()) {
      await appear();
      report = await f.report("host");
      assert.equal(report.retention.released.current, false);
      assert.equal(blocksRetirement(report), true);
      await f.release("host", (request) => ({
        ...request,
        commandKey: `again-${index}`,
      }));
      report = await f.report("host");
      assert.equal(report.retention.released.current, true);
      assert.equal(blocksRetirement(report), false);
    }
  },
);

const refusals = {
  "a placement remains": { put: (f) => f.account("host") },
  "an unfinished move": {
    put: (f) => classes["an unfinished move out"].put(f, "host"),
  },
  "an active drain run": {
    put: (f) => classes["an active drain run"].put(f, "host"),
  },
  "an enabled host": { drain: false },
  "a stale lifecycle version": {
    change: (request) => ({ ...request, expectedLifecycleVersion: 1 }),
  },
  ...Object.fromEntries(
    ["retainedSources", "reservedKeys", "deletedAccounts"].map((name) => [
      `a wrong ${name} count`,
      {
        change: (request) => ({
          ...request,
          expectedObligations: {
            ...request.expectedObligations,
            [name]: request.expectedObligations[name] + 1,
          },
        }),
      },
    ]),
  ),
};

for (const [name, refusal] of Object.entries(refusals))
  test(
    `a release is refused and writes nothing when ${name}`,
    { timeout },
    async (t) => {
      const f = await fixture(t);
      await retainAll(f, "host");
      await refusal.put?.(f);
      if (refusal.drain !== false) await f.drainAll();
      const before = await f.snapshot();
      await assert.rejects(f.release("host", refusal.change), CONFLICT);
      assert.deepEqual(await f.snapshot(), before);
    },
  );

test(
  "an exact retry returns the first record, and the same key with another request conflicts, writing nothing",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.drainAll();
    const first = await f.release("host");
    const written = await f.snapshot();
    assert.deepEqual(await f.release("host"), first);
    assert.deepEqual(await f.snapshot(), written);
    await assert.rejects(
      f.release("host", (request) => ({
        ...request,
        expectedObligations: {
          ...request.expectedObligations,
          reservedKeys: 7,
        },
      })),
      CONFLICT,
    );
    assert.deepEqual(await f.snapshot(), written);
  },
);

const appearing = {
  "a newly deleted account's row": (f) => f.account("host", "deleted"),
  "a newly settled departure": (f) => insertDecodedDepartureReceipt(f, "host"),
  "a new standalone key": (f) => f.standaloneKey("host"),
};

for (const [name, appear] of Object.entries(appearing))
  test(
    `${name} after a release is not released: retire is refused again until a new release`,
    { timeout },
    async (t) => {
      const f = await fixture(t);
      await retainAll(f, "host");
      await f.drainAll();
      await f.release("host");
      await appear(f);
      const report = await f.report("host");
      assert.equal(report.retention.released.current, false);
      assert.equal(blocksRetirement(report), true);
      await assert.rejects(f.retire("host"), BLOCKED);
      await f.release("host", (request) => ({
        ...request,
        commandKey: "second",
      }));
      assert.equal((await f.report("host")).retention.released.current, true);
      assert.equal((await f.retire("host")).lifecycle, "retired");
    },
  );

test(
  "after a release the host cannot be enabled again",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.drainAll();
    await f.release("host");
    await assert.rejects(
      f.lifecycle.transition("host", "enable", 1, 2, "enable"),
      CONFLICT,
    );
    assert.equal(
      (await f.seeded.registry.readHost("host")).lifecycle,
      "draining",
    );
  },
);

test(
  "after retire a managed return to the host is refused and no request is made",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    const requests = [];
    for (const [target, method] of [
      [https, "request"],
      [globalThis, "fetch"],
    ])
      t.mock.method(target, method, (...call) => {
        requests.push(call[0]);
        throw new Error("UnexpectedRequest");
      });
    await retainAll(f, "host");
    await f.drainAll();
    await f.release("host");
    await f.retire("host");
    const attempts = await f.db.read("external_operation_attempts");
    const ownership = createOperationOwnership({
      store: createOperationOwnershipStore(f.db),
      workerId: "retirement-fixture",
    });
    await assert.rejects(
      ownership.run(
        "return:did:plc:leaver",
        { kind: "fixture-return", request: {}, completeOnReturn: true },
        () =>
          f.seeded
            .placement()
            .reserve(
              ownership.currentClaim,
              "managed-migration",
              "d".repeat(64),
              ["managed-migration:v1"],
              "host",
            ),
      ),
      /PdsLifecycleIneligible/,
    );
    assert.deepEqual(await f.db.read("external_operation_attempts"), attempts);
    assert.deepEqual(requests, []);
  },
);

test(
  "a release changes no row of another host, of any account, move or key, or of a drain run",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await retainAll(f, "other");
    await f.account("other");
    await f.drainAll();
    const { pds_host_retention_releases: none, ...before } = await f.snapshot();
    assert.deepEqual(none, []);
    await f.release("host");
    const { pds_host_retention_releases: written, ...after } =
      await f.snapshot();
    assert.equal(written.length, 1);
    assert.deepEqual(after, before);
  },
);

test(
  "a history reference to a released host does not stop its retirement",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.statusCall(urlFor("host"));
    await f.drainAll();
    await f.release("host");
    assert.equal((await f.retire("host")).lifecycle, "retired");
  },
);

test(
  "a placement reference to a released host still stops its retirement",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    // An account placed on the other host that records this host's address.
    await f.account("other", "active", urlFor("host"));
    await f.drainAll();
    await f.release("host");
    await assert.rejects(f.retire("host"), BLOCKED);
  },
);

test(
  "a host whose only rows are deleted accounts retires after a release, is refused before it, and its address stays refused for association",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.account("host", "deleted");
    await f.drainAll();
    const proof = (kinds) =>
      f.db.transact(() => assertNoPdsHostReferences(f.db, "host", kinds));
    // The row is a retention reference: refused only where retention refuses.
    await assert.rejects(proof(new Set(["placement", "retention"])), EXISTS);
    await proof(new Set(["placement"]));
    await assert.rejects(f.retire("host"), BLOCKED);
    await f.release("host");
    assert.equal((await f.retire("host")).lifecycle, "retired");
    await assertAddressRefused(f);
  },
);

/** Association at the host's address stays refused after its retirement: the
 * guard asks the proof for every kind of reference, and no other host can be
 * staged at the address. */
async function assertAddressRefused(f) {
  await assert.rejects(
    f.db.transact(() => assertNoPdsHostReferences(f.db, "host")),
    EXISTS,
  );
  await assert.rejects(
    f.db.transact(() =>
      assertFreshPdsEnrollment(f.db, {
        hostId: "host",
        serviceDid: "did:web:host.example",
        publicUrl: urlFor("host"),
        internalUrl: internalUrlFor("host"),
        order: 0,
        revision: 1,
        stagedIncomingMigration: false,
      }),
    ),
    EXISTS,
  );
  await assert.rejects(
    f.seeded.registry.stageHost(
      {
        hostId: "later",
        serviceDid: "did:web:later.example",
        publicUrl: urlFor("host"),
        internalUrl: internalUrlFor("later"),
        order: 3,
      },
      0,
      "stage-later",
    ),
    { message: "PdsEnrollmentAliasConflict" },
  );
}

const UNMAPPED_REFERENCES = { message: "PdsEnrollmentReferencesUnmapped" };
const retirementKinds = new Set(["placement"]);
const proofOfHost = (f, kinds = retirementKinds) =>
  f.db.transact(() => assertNoPdsHostReferences(f.db, "host", kinds));

test(
  "a host whose only retained record is a completed standalone key retires after a release, is refused without one, and its address stays refused",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await f.standaloneKey("host");
    await f.drainAll();
    assert.equal((await f.report("host")).retention.reservedKeys, 1);
    // The key is a retention reference: refused where retention refuses, read
    // and passed where it does not.
    await assert.rejects(
      proofOfHost(f, new Set(["placement", "retention"])),
      EXISTS,
    );
    await proofOfHost(f);
    await assert.rejects(f.retire("host"), BLOCKED);
    await f.release("host");
    assert.equal((await f.retire("host")).lifecycle, "retired");
    await assertAddressRefused(f);
  },
);

const unreadKeys = {
  "an unfinished operation": {
    operation: { state: "running", pending: true },
  },
  "a reservation that was not dispatched": {
    reservation: { state: "reserved" },
  },
  "a reservation without its first attempt": { firstAttempt: false },
  "an attempt whose outcome is not known": { attempt: { state: "dispatched" } },
  "an attempt of another method": {
    attempt: { method: "com.atproto.server.createAccount" },
  },
  "an attempt to another host": { attempt: { target: urlFor("other") } },
  "an attempt whose result names no key": {
    attempt: { result: JSON.stringify({}) },
  },
  "an attempt with no result": { attempt: { result: null } },
  "a reservation bound to an account's DID": {
    operation: { kind: "plc-reserve" },
  },
};

for (const [name, shape] of Object.entries(unreadKeys))
  test(
    `${name} is not a decoded standalone key: the proof answers unmapped`,
    { timeout },
    async (t) => {
      const f = await fixture(t);
      await f.standaloneKey("host", shape);
      await assert.rejects(proofOfHost(f), UNMAPPED_REFERENCES);
    },
  );

test(
  "a standalone key whose operation has another record is not decoded",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    const operationId = await f.standaloneKey("host");
    await proofOfHost(f);
    await f.db.set("operations", "journal", {
      id: "journal",
      did: didFor("other"),
      kind: "create",
      phase: "complete",
      authorityOperationId: operationId,
    });
    await assert.rejects(proofOfHost(f), UNMAPPED_REFERENCES);
  },
);

const departureDirectoryUrl = "https://plc.example.test";
const departureAt = "2026-01-02T03:04:05.000Z";
const unsignedFacts = ({ sig: _signature, ...unsigned }) => unsigned;

/** Insert a direct `departed` account row on `hostId` (storage rejects writes
 * with status `departed`). */
async function insertDepartedRow(f, hostId) {
  const did = didFor("departed");
  await f.db.insert("accounts", {
    did,
    email: "departed@example.test",
    handle: "departed.example.test",
    pds_id: hostId,
    status: "departed",
    data: JSON.stringify({
      did,
      email: "departed@example.test",
      handle: "departed.example.test",
      pdsId: hostId,
      pdsUrl: `${urlFor(hostId)}/`,
      pdsRevision: 1,
      status: "departed",
    }),
    sequence: 1_000_001,
  });
  return did;
}

/** Build a signed genesis + move PLC chain for a departure out of `hostId`. */
async function buildDepartureChain(hostId, handle) {
  const [hot, recovery, oldRepo, newRotation, newRepo] = await Promise.all(
    Array.from({ length: 5 }, () => Secp256k1Keypair.create()),
  );
  const { did, op: genesis } = await plc.createOp({
    signingKey: oldRepo.did(),
    rotationKeys: [recovery.did(), hot.did()],
    handle,
    pds: urlFor(hostId),
    signer: hot,
  });
  const envelope = async (operation) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified: false,
    createdAt: departureAt,
  });
  const anchor = await envelope(genesis);
  const move = await envelope(
    await plc.signOperation(
      {
        ...unsignedFacts(genesis),
        prev: anchor.cid,
        rotationKeys: [newRotation.did()],
        verificationMethods: { atproto: newRepo.did() },
        services: {
          atproto_pds: {
            type: "AtprotoPersonalDataServer",
            endpoint: "https://outside.example.test",
          },
        },
      },
      hot,
    ),
  );
  return { did, genesis, anchor, move };
}

/** Seed a real settled departure on an enabled `hostId` via registration,
 * `plc-sign`, and `createAccountDepartureSettlement`. */
async function settleDeparture(f, hostId) {
  const { db, seeded } = f;
  const placement = seeded.placement();
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store, heartbeatMs: 0 });
  const storage = createAccountStorage(
    db,
    placementClaimVerifier(placement, ownership),
  );
  const ledger = createCustodyInventoryStorage(db);
  const handle = "leaver.example.test";
  const email = "leaver@example.test";
  const { did, genesis, anchor, move } = await buildDepartureChain(
    hostId,
    handle,
  );
  const registrationOperationId = await ownership.run(
    `email:${email}`,
    { kind: "create", request: { email }, completeOnReturn: true },
    async () => {
      const claim = ownership.currentClaim;
      const steps = ["reserve-signing-key", "create-account"];
      const intent = { did };
      const intentDigest = requestDigest(intent);
      const placed = await placement.reserve(
        claim,
        "registration",
        intentDigest,
        steps,
        hostId,
      );
      const first = await placement.beginFirstDispatch(claim, placed.id, {
        step: steps[0],
        target: placed.public_target,
        method: "com.atproto.server.reserveSigningKey",
        intent,
        intentDigest,
      });
      assert.equal(first.kind, "dispatched");
      await store.acknowledgeExternal(claim, first.attempt, null);
      const second = await store.beginExternal(claim, {
        step: steps[1],
        target: placed.public_target,
        method: "com.atproto.server.createAccount",
        intentDigest,
      });
      await store.acknowledgeExternal(claim, second, null);
      await db.transact(async () => {
        await ownership.bindResource(did);
        await storage.insertAccount({
          did,
          email,
          handle,
          pdsId: placed.host_id,
          pdsRevision: placed.revision,
          pdsUrl: placed.public_target,
          status: "active",
          emailVerified: true,
        });
        await db.set("operations", `create:${did}`, {
          id: `create:${did}`,
          did,
          kind: "create",
          phase: "complete",
          at: new Date(departureAt),
          authorityOperationId: claim.operationId,
        });
        await db.set("registration:host-references", did, {
          operationId: claim.operationId,
          did,
          hostId: placed.host_id,
          revision: placed.revision,
          publicTarget: placed.public_target,
          internalTarget: placed.target,
          signedGenesis: genesis,
        });
        await ledger.recordSigned({
          id: `${claim.operationId}:genesis`,
          did,
          cid: anchor.cid,
          operation: unsignedFacts(genesis),
          kind: "signed",
          operationId: claim.operationId,
          provenance: "entryway-authorized",
          at: departureAt,
        });
      });
      await ledger.recordObservation(
        await validateAuditObservation(
          did,
          [anchor],
          claim.operationId,
          departureDirectoryUrl,
        ),
      );
      return claim.operationId;
    },
  );
  const { signingEventId, signingOperationId, preSignObservation } =
    await ownership.accountStep(
      did,
      { kind: "plc-sign", request: unsignedFacts(move.operation) },
      async () => {
        const signingOperationId = ownership.currentClaim.operationId;
        const preSignObservation = await validateAuditObservation(
          did,
          [anchor],
          signingOperationId,
          departureDirectoryUrl,
        );
        await ledger.recordObservation(preSignObservation);
        const signingEventId = `${signingOperationId}:release`;
        await ledger.recordSigned({
          id: signingEventId,
          did,
          cid: move.cid,
          operation: unsignedFacts(move.operation),
          kind: "signed",
          operationId: signingOperationId,
          provenance: "entryway-authorized",
          at: departureAt,
        });
        return { signingEventId, signingOperationId, preSignObservation };
      },
    );
  const hostRecord = hosts.find((item) => item.id === hostId);
  const settlement = createAccountDepartureSettlement(
    {
      db,
      ownership,
      directoryUrl: departureDirectoryUrl,
      placement,
      registryVerifier: snapshotPdsRegistryVerifier(seeded.verifier),
    },
    async (expected, admit) => {
      const beforeReadAtMs = await db.databaseTime();
      const observation = await validateAuditObservation(
        did,
        [anchor, move],
        expected.claim.operationId,
        departureDirectoryUrl,
      );
      const inactiveReadAtMs = await db.databaseTime();
      const afterReadAtMs = await db.databaseTime();
      await admit({
        did,
        hostingGeneration: expected.hostingGeneration,
        custody: {
          kind: "cooperative-plc-sign",
          registrationOperationId,
          placementAnchorCid: anchor.cid,
          signingEventId,
          signingOperationId,
          preSignObservationId: preSignObservation.id,
          predecessorCid: anchor.cid,
          moveCid: move.cid,
          observation,
        },
        inactive: {
          method: "com.atproto.admin.getAccountInfo",
          did,
          hostId,
          effectiveRevision: 1,
          serviceDid: hostRecord.did,
          requestOrigin: new URL(hostRecord.internalUrl).origin,
          verifierPolicyGeneration: expected.source.verifierPolicyGeneration,
          verifierPolicyFingerprint: expected.source.verifierPolicyFingerprint,
          deactivatedAt: departureAt,
        },
        bracket: {
          headBefore: observation.snapshot.headCid,
          headAfter: observation.snapshot.headCid,
          beforeReadAtMs,
          inactiveReadAtMs,
          afterReadAtMs,
        },
      });
    },
  );
  const result = await settlement.observeAndSettle(did);
  assert.equal(result.kind, "applied");
  return result.record;
}

/** Insert a complete, proof-decodable settled departure (`departed` account
 * row, registration, `plc-sign`, and `account_departures` receipt) on
 * `sourceHostId` (works even while the host is already draining). */
async function insertDecodedDepartureReceipt(f, sourceHostId) {
  const { db } = f;
  const ledger = createCustodyInventoryStorage(db);
  const now = await db.databaseTime();
  const handle = "receipt-later.example.test";
  const email = "receipt-later@example.test";
  const { did, genesis, anchor, move } = await buildDepartureChain(
    sourceHostId,
    handle,
  );
  const op = (id, kind) => ({
    id,
    kind,
    request_digest: "fixture",
    state: "complete",
    fence: 1,
    attempt_count: 1,
    pending: false,
    phase: "complete",
    created_at: now,
    updated_at: now,
  });
  const regOpId = "later-departure:reg";
  const signOpId = "later-departure:sign";
  const settleOpId = "later-departure:settle";
  const sourcePublicUrl = `${urlFor(sourceHostId)}/`;
  const sourceInternalUrl = `${internalUrlFor(sourceHostId)}/`;
  const intentDigest = requestDigest({ did });
  await Promise.all([
    db.insert("authority_operations", op(regOpId, "create")),
    db.insert("authority_operations", op(signOpId, "plc-sign")),
    db.insert("authority_operations", op(settleOpId, "account-departure")),
  ]);
  await Promise.all([
    db.insert("pds_placement_reservations", {
      id: "later-departure:res",
      operation_id: regOpId,
      purpose: "registration",
      intent: intentDigest,
      requested_host_id: sourceHostId,
      host_id: sourceHostId,
      revision: 1,
      target: sourceInternalUrl,
      public_target: sourcePublicUrl,
      target_steps: JSON.stringify(["reserve-signing-key", "create-account"]),
      state: "dispatched",
      first_attempt_id: "later-departure:attempt-1",
      created_at: now,
    }),
    db.insert("external_operation_attempts", {
      id: "later-departure:attempt-1",
      operation_id: regOpId,
      step: "reserve-signing-key",
      execution_attempt_id: "1",
      worker_id: "retirement-fixture",
      fence: 1,
      target: sourcePublicUrl,
      method: "com.atproto.server.reserveSigningKey",
      intent_digest: intentDigest,
      state: "acknowledged",
      created_at: now,
      updated_at: now,
    }),
    db.insert("external_operation_attempts", {
      id: "later-departure:attempt-2",
      operation_id: regOpId,
      step: "create-account",
      execution_attempt_id: "1",
      worker_id: "retirement-fixture",
      fence: 1,
      target: sourcePublicUrl,
      method: "com.atproto.server.createAccount",
      intent_digest: intentDigest,
      state: "acknowledged",
      created_at: now,
      updated_at: now,
    }),
    db.insert("accounts", {
      did,
      email,
      handle,
      pds_id: sourceHostId,
      status: "departed",
      data: JSON.stringify({
        did,
        email,
        handle,
        pdsId: sourceHostId,
        pdsUrl: sourcePublicUrl,
        pdsRevision: 1,
        status: "departed",
      }),
      sequence: 1_000_002,
    }),
    db.set("operations", `create:${did}`, {
      id: `create:${did}`,
      did,
      kind: "create",
      phase: "complete",
      at: new Date(departureAt),
      authorityOperationId: regOpId,
    }),
    db.set("registration:host-references", did, {
      operationId: regOpId,
      did,
      hostId: sourceHostId,
      revision: 1,
      publicTarget: sourcePublicUrl,
      internalTarget: sourceInternalUrl,
      signedGenesis: genesis,
    }),
  ]);
  await ledger.recordSigned({
    id: `${regOpId}:genesis`,
    did,
    cid: anchor.cid,
    operation: unsignedFacts(genesis),
    kind: "signed",
    operationId: regOpId,
    provenance: "entryway-authorized",
    at: departureAt,
  });
  await ledger.recordObservation(
    await validateAuditObservation(
      did,
      [anchor],
      regOpId,
      departureDirectoryUrl,
    ),
  );
  const preSignObservation = await validateAuditObservation(
    did,
    [anchor],
    signOpId,
    departureDirectoryUrl,
  );
  await ledger.recordObservation(preSignObservation);
  const signingEventId = `${signOpId}:release`;
  await ledger.recordSigned({
    id: signingEventId,
    did,
    cid: move.cid,
    operation: unsignedFacts(move.operation),
    kind: "signed",
    operationId: signOpId,
    provenance: "entryway-authorized",
    at: departureAt,
  });
  const settleObservation = await validateAuditObservation(
    did,
    [anchor, move],
    settleOpId,
    departureDirectoryUrl,
  );
  await ledger.recordObservation(settleObservation);
  const sourceHost = hosts.find((item) => item.id === sourceHostId);
  await db.insert("account_departures", {
    did,
    hosting_generation: 1,
    source_host_id: sourceHostId,
    source_saved_revision: 1,
    source_effective_revision: 1,
    source_service_did: sourceHost.did,
    source_plc_endpoint: sourceHost.url,
    inactive_request_origin: new URL(sourceHost.internalUrl).origin,
    verifier_policy_generation: 1,
    verifier_policy_fingerprint: "fixture",
    inactive_deactivated_at: departureAt,
    placement_anchor_cid: anchor.cid,
    predecessor_cid: anchor.cid,
    move_cid: move.cid,
    registration_operation_id: regOpId,
    signing_operation_id: signOpId,
    settlement_operation_id: settleOpId,
    signing_event_id: signingEventId,
    pre_sign_observation_id: preSignObservation.id,
    observation_id: settleObservation.id,
    head_before_cid: settleObservation.snapshot.headCid,
    head_after_cid: settleObservation.snapshot.headCid,
    before_read_at_ms: now,
    inactive_read_at_ms: now,
    after_read_at_ms: now,
    cutoff_at_ms: now,
    settlement_attempt_id: "later-departure:attempt",
    settlement_fence: 1,
    proof_version: 1,
  });
}

test(
  "a host with a settled departure retires after a release, is refused before it, and its address stays refused for association",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    const receipt = await settleDeparture(f, "host");
    await f.drainAll();
    const before = await f.report("host");
    assert.deepEqual(before.placements, {
      active: 0,
      deactivated: 0,
      provisioning: 0,
      other: 0,
    });
    assert.equal(before.retention.retainedSources, 1);
    assert.deepEqual(before.samples.retainedSources, [receipt.did]);
    assert.equal(blocksRetirement(before), true);
    await assert.rejects(
      proofOfHost(f, new Set(["placement", "retention"])),
      EXISTS,
    );
    await proofOfHost(f);
    await assert.rejects(f.retire("host"), BLOCKED);
    const released = await f.release("host");
    assert.deepEqual(released.obligations, {
      retainedSources: 1,
      reservedKeys: 0,
      deletedAccounts: 0,
    });
    const afterRelease = await f.report("host");
    assert.equal(afterRelease.retention.released.current, true);
    assert.equal(blocksRetirement(afterRelease), false);
    assert.equal((await f.retire("host")).lifecycle, "retired");
    await assertAddressRefused(f);
  },
);

test(
  "a bare departed account row after a release invalidates the release and fails closed on retire without a receipt",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.drainAll();
    await f.release("host");
    await insertDepartedRow(f, "host");
    const report = await f.report("host");
    assert.equal(report.retention.released.current, false);
    assert.equal(blocksRetirement(report), true);
    await assert.rejects(f.retire("host"), BLOCKED);
    await f.release("host", (request) => ({
      ...request,
      commandKey: "second",
    }));
    assert.equal((await f.report("host")).retention.released.current, true);
    await assert.rejects(f.retire("host"), UNMAPPED);
  },
);

test(
  "a persisted departure hold blocks host retirement even after an earlier retention release and never blocks retiring an unrelated host",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    await retainAll(f, "host");
    await f.drainAll();
    // Release existing retention obligations first.
    await f.release("host");
    assert.equal((await f.report("host")).retention.released.current, true);

    // Now seed an active account on `host` with a valid persisted departure hold.
    const now = await f.db.databaseTime();
    const regOpId = "held-departure:reg";
    const sourcePublicUrl = `${urlFor("host")}/`;
    const sourceInternalUrl = `${internalUrlFor("host")}/`;
    const { genesis, anchor } = await buildDepartureChain(
      "host",
      "held.example.test",
    );
    const ledger = createCustodyInventoryStorage(f.db);
    const intentDigest = requestDigest({ did: anchor.did });
    await f.db.insert("authority_operations", {
      id: regOpId,
      kind: "create",
      request_digest: "fixture",
      state: "complete",
      fence: 1,
      attempt_count: 1,
      pending: false,
      phase: "complete",
      created_at: now,
      updated_at: now,
    });
    await f.db.insert("pds_placement_reservations", {
      id: "held-departure:res",
      operation_id: regOpId,
      purpose: "registration",
      intent: intentDigest,
      requested_host_id: "host",
      host_id: "host",
      revision: 1,
      target: sourceInternalUrl,
      public_target: sourcePublicUrl,
      target_steps: JSON.stringify(["reserve-signing-key", "create-account"]),
      state: "dispatched",
      first_attempt_id: "held-departure:attempt-1",
      created_at: now,
    });
    await Promise.all([
      f.db.insert("external_operation_attempts", {
        id: "held-departure:attempt-1",
        operation_id: regOpId,
        step: "reserve-signing-key",
        execution_attempt_id: "1",
        worker_id: "retirement-fixture",
        fence: 1,
        target: sourcePublicUrl,
        method: "com.atproto.server.reserveSigningKey",
        intent_digest: intentDigest,
        state: "acknowledged",
        created_at: now,
        updated_at: now,
      }),
      f.db.insert("external_operation_attempts", {
        id: "held-departure:attempt-2",
        operation_id: regOpId,
        step: "create-account",
        execution_attempt_id: "2",
        worker_id: "retirement-fixture",
        fence: 1,
        target: sourcePublicUrl,
        method: "com.atproto.server.createAccount",
        intent_digest: intentDigest,
        state: "acknowledged",
        created_at: now,
        updated_at: now,
      }),
    ]);
    await f.db.insert("accounts", {
      did: anchor.did,
      email: "held@example.test",
      handle: "held.example.test",
      pds_id: "host",
      status: "active",
      hosting_generation: 1,
      data: JSON.stringify({
        did: anchor.did,
        email: "held@example.test",
        handle: "held.example.test",
        pdsId: "host",
        pdsRevision: 1,
        pdsUrl: sourcePublicUrl,
        status: "active",
      }),
      sequence: 2_000_001,
    });
    await f.db.set("operations", `create:${anchor.did}`, {
      id: `create:${anchor.did}`,
      did: anchor.did,
      kind: "create",
      phase: "complete",
      at: new Date(now),
      authorityOperationId: regOpId,
    });
    await f.db.set("registration:host-references", anchor.did, {
      operationId: regOpId,
      did: anchor.did,
      hostId: "host",
      revision: 1,
      publicTarget: sourcePublicUrl,
      internalTarget: sourceInternalUrl,
      signedGenesis: genesis,
    });
    const { sig: _sig, ...unsignedGenesis } = genesis;
    await ledger.recordSigned({
      id: `${regOpId}:genesis`,
      did: anchor.did,
      cid: anchor.cid,
      operation: unsignedGenesis,
      kind: "signed",
      operationId: regOpId,
      provenance: "entryway-authorized",
      at: new Date(now).toISOString(),
    });
    await ledger.recordObservation(
      await validateAuditObservation(
        anchor.did,
        [anchor],
        regOpId,
        "https://plc.example.test",
      ),
    );
    await f.db.insert(
      "account_departure_holds",
      await departureHold(f.db, {
        did: anchor.did,
        source: "host",
        now,
        observedHeadCid: anchor.cid,
        idPrefix: "retire-hold",
      }),
    );

    const report = await f.report("host");
    assert.equal(report.departureHolds, 1);
    assert.deepEqual(report.samples.departureHolds, [anchor.did]);
    assert.equal(blocksRetirement(report), true);

    // Retention release cannot bypass an active hold; retirement stays blocked.
    await assert.rejects(f.retire("host"), BLOCKED);
    await assert.rejects(
      f.db.transact(() =>
        assertNoPdsHostReferences(f.db, "host", new Set(["placement"])),
      ),
      { message: /^PdsEnrollmentReferencesExist$/ },
    );

    // An unrelated host sees zero departure holds and retires cleanly.
    const otherReport = await f.report("other");
    assert.equal(otherReport.departureHolds, 0);
    assert.deepEqual(otherReport.samples.departureHolds, []);
    await f.db.transact(() => assertNoPdsHostReferences(f.db, "other"));
  },
);

test(
  "a settled departure receipt remains proof-decodable as historical after same-host return and clears source retainedSources",
  { timeout },
  async (t) => {
    const f = await fixture(t);
    const receipt = await settleDeparture(f, "host");
    // Same-host return to `host` at hosting_generation 2.
    await f.db.update(
      "accounts",
      {
        pds_id: "host",
        status: "active",
        hosting_generation: 2,
        data: JSON.stringify({
          did: receipt.did,
          email: "leaver@example.test",
          handle: "leaver.example.test",
          pdsId: "host",
          pdsUrl: `${urlFor("host")}/`,
          pdsRevision: 1,
          status: "active",
        }),
      },
      eq(f.db.tables.accounts.did, receipt.did),
    );
    const sourceReport = await f.report("host");
    assert.equal(sourceReport.placements.active, 1);
    assert.equal(sourceReport.retention.retainedSources, 0);
    assert.deepEqual(sourceReport.samples.retainedSources, []);
    // Unrelated host decodes the historical receipt cleanly; `host` refuses as placement.
    await f.db.transact(() => assertNoPdsHostReferences(f.db, "other"));
    await assert.rejects(
      f.db.transact(() =>
        assertNoPdsHostReferences(f.db, "host", new Set(["placement"])),
      ),
      EXISTS,
    );
    // Reverting hosting_generation to match the receipt while active fails closed as unmapped.
    await f.db.update(
      "accounts",
      { hosting_generation: 1 },
      eq(f.db.tables.accounts.did, receipt.did),
    );
    await assert.rejects(
      f.db.transact(() => assertNoPdsHostReferences(f.db, "other")),
      UNMAPPED_REFERENCES,
    );
  },
);

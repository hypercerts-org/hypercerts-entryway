import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Secp256k1Keypair } from "@atproto/crypto";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { readRetirementBlockers } from "../../dist/src/database/drizzle/pds-retirement-blockers.js";
import { unfinishedModeWork } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  seedRegistry,
  insertPlacedAccount,
  withPlacedAccountWrite,
  placementClaimVerifier,
} from "../support/registry-fixture.mjs";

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
  placements: { active: 0, deactivated: 0, provisioning: 0 },
  deletedAccounts: 0,
  operations: {
    claimedArrivals: 0,
    reservations: noReservations,
    outboundMoves: 0,
    uncertainAttempts: 0,
    drain: "none",
  },
  retention: { retainedSources: 0, reservedKeys: 0 },
  references: "mapped",
  samples: { placements: [], outboundMoves: [], retainedSources: [] },
};
const stableJson = (value) =>
  JSON.stringify(value, (_key, item) =>
    typeof item === "bigint" ? String(item) : item,
  );

/** A seeded registry with the enabled hosts `source` and `target`, and the
 * rows a report reads, written the way the product's own writers leave them. */
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-retirement-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const verifier = {
    targets: new Map(
      hosts
        .flatMap((host) => [host.url, host.internalUrl])
        .map((url) => [new URL(url).origin, ["127.0.0.1"]]),
    ),
    ca: Buffer.from("fixture"),
  };
  const seeded = await seedRegistry(db, hosts, { verifier });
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
  /** An authority operation of a fixture row, in the state named. */
  const operationRow = (id, kind, operation) => ({
    id,
    kind,
    request_digest: "d".repeat(64),
    state: operation === "complete" ? "complete" : "running",
    worker_id: null,
    attempt_id: null,
    fence: 1,
    attempt_count: 1,
    lease_expires_at: null,
    pending: operation === "pending",
    phase: operation === "complete" ? "complete" : "admitted",
    created_at: now,
    updated_at: now,
  });
  return {
    db,
    seeded,
    placement,
    storage,
    verifier,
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
    /** A claimed arrival on a host that has neither completed nor cancelled. */
    async claimedArrival(hostId) {
      const id = next("arrival");
      const did = didFor(`arrival${String.fromCharCode(97 + arrivals++)}`);
      await db.insert("arrivals", {
        operation_id: id,
        did,
        did_root: did,
        claim_operation_id: next("claim"),
        active: 1,
        user_id: `user-${id}`,
        email: `${id}@example.test`,
        handle: `${id}.example.test`,
        pds_id: hostId,
        pds_revision: 1,
        staged_incoming_migration: false,
        endpoint: urlFor(hostId),
        plc_endpoint: null,
        source_plc_head: "head",
        source_endpoint: null,
        source_predecessor: "{}",
        source_facts: "{}",
        approved_rotation_keys: "[]",
        version: 1,
        generation: 1,
        created_at: now,
        updated_at: now,
      });
    },
    /** A placement reservation on a host. `operation` is the state of its
     * authority operation: missing, running, pending or complete. */
    async reservation(purpose, state, operation, hostId = "source") {
      const operationId = next("operation");
      if (operation !== "missing")
        await db.insert(
          "authority_operations",
          operationRow(operationId, purpose, operation),
        );
      await db.insert("pds_placement_reservations", {
        id: next("reservation"),
        operation_id: operationId,
        purpose,
        intent: "d".repeat(64),
        requested_host_id: null,
        host_id: hostId,
        revision: 1,
        target: internalUrlFor(hostId),
        public_target: urlFor(hostId),
        target_steps: "[]",
        state,
        created_at: now,
      });
    },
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
  });
  assert.equal(theirs.deletedAccounts, 0);
  assert.deepEqual(theirs.samples.placements, [didFor("erin")]);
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

test("a journal row nobody can read counts for the host it names as source and lends the report no text", async (t) => {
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
  // A DID field that holds something else.
  await move("move-leaky", {
    did: "leaky@example.test",
    sourcePdsId: "source",
    targetPdsId: "target",
    phase: "authorized",
  });
  const text = JSON.stringify(await report("source"));
  const mine = JSON.parse(text);
  assert.equal(mine.operations.outboundMoves, 2);
  assert.deepEqual(mine.samples.outboundMoves, []);
  for (const value of ["example.test", "https://", "plc"])
    assert.equal(text.includes(value), false, value);
  const theirs = await report("target");
  assert.equal(theirs.operations.outboundMoves, 1);
  assert.deepEqual(theirs.samples.outboundMoves, []);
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

test("a signup-only authority is mapped for the signup host and for a bystander; one unknown state row makes both unmapped", async (t) => {
  const { db, placement, verifier, report } = await fixture(t);
  // One real signup: the only history the reference proof reads today.
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const signingKey = await Secp256k1Keypair.create();
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () =>
      queueMicrotask(() => {
        const result = new URL(url).pathname.endsWith("reserveSigningKey")
          ? { signingKey: signingKey.did() }
          : {};
        const response = Readable.from([JSON.stringify(result)]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      });
    return request;
  });
  const accounts = await createAccounts({
    db,
    config: {
      plcRecoveryKeyDid: offline.did(),
      plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
    placement,
    registryVerifier: verifier,
  });
  accounts.plcClient.getAuditableLog = async () => {
    throw Object.assign(new Error("offline"), { status: 503 });
  };
  const created = await accounts.create({
    email: "alice@example.test",
    handle: "alice.example",
    pdsId: "source",
    pdsSelection: "implicit",
  });
  assert.equal(created.status, "active");
  const mine = await report("source");
  assert.equal(mine.references, "mapped");
  assert.deepEqual(mine.placements, {
    active: 1,
    deactivated: 0,
    provisioning: 0,
  });
  const theirs = await report("target");
  assert.equal(theirs.references, "mapped");
  assert.deepEqual(theirs.placements, nothing.placements);
  await db.set("unclassified-workflow", "entry", { value: "opaque" });
  assert.equal((await report("source")).references, "mapped");
  assert.equal((await report("target")).references, "unmapped");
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
  await f.db.set("unclassified-workflow", "entry", { value: "opaque" });
  const before = await f.snapshot();
  const mine = await f.report("source");
  // The bystander's proof runs to the row it cannot read.
  assert.equal((await f.report("target")).references, "unmapped");
  assert.deepEqual(mine, {
    ...nothing,
    placements: { active: 1, deactivated: 0, provisioning: 0 },
    deletedAccounts: 1,
    operations: {
      ...nothing.operations,
      claimedArrivals: 1,
      reservations: { ...noReservations, "managed-migration": 1 },
      outboundMoves: 1,
      uncertainAttempts: 1,
      drain: "active",
    },
    retention: { retainedSources: 1, reservedKeys: 1 },
    samples: {
      placements: [didFor("alice")],
      outboundMoves: [didFor("alice")],
      retainedSources: [didFor("carol")],
    },
  });
  assert.deepEqual(await f.snapshot(), before);
});

test("samples hold at most 20 DIDs, ordered", async (t) => {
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
  });
});

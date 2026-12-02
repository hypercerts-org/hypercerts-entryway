import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";
import {
  assertNoUnfinishedModeWork,
  unfinishedModeWork,
} from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";

const purposes = [
  "incoming-arrival",
  "external-migration",
  "managed-migration",
  "registration",
  "unbound-key",
];
const hosts = [
  {
    id: "host",
    did: "did:web:host.example",
    url: "https://host.example",
    internalUrl: "https://internal.host.example",
  },
  {
    id: "other",
    did: "did:web:other.example",
    url: "https://other.example",
    internalUrl: "https://internal.other.example",
  },
];
const none = Object.fromEntries(purposes.map((purpose) => [purpose, 0]));

async function modeFixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  await seedRegistry(db, hosts);
  const now = await db.databaseTime();
  let serial = 0;
  const next = (prefix) => `${prefix}-${++serial}`;
  return {
    db,
    async arrival(overrides = {}) {
      const id = next("arrival");
      await db.insert("arrivals", {
        operation_id: id,
        did: `did:plc:${"a".repeat(24)}`,
        did_root: null,
        claim_operation_id: null,
        active: 1,
        user_id: `user-${id}`,
        email: `${id}@example.test`,
        handle: `${id}.example.test`,
        pds_id: "host",
        pds_revision: 1,
        staged_incoming_migration: false,
        endpoint: "https://host.example",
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
        ...overrides,
      });
    },
    claimedArrival(overrides = {}) {
      const did = `did:plc:${String.fromCharCode(97 + (serial % 26)).repeat(24)}`;
      serial += 1;
      return this.arrival({
        did,
        did_root: did,
        claim_operation_id: next("claim"),
        ...overrides,
      });
    },
    /** operation: "missing" | "running" | "pending" | "complete". */
    async reservation(purpose, state, operation, hostId = "host") {
      const operationId = next("operation");
      if (operation !== "missing")
        await db.insert("authority_operations", {
          id: operationId,
          kind: purpose,
          request_digest: "d".repeat(64),
          state: operation === "complete" ? "complete" : "running",
          worker_id: null,
          attempt_id: null,
          fence: 1,
          attempt_count: 1,
          lease_expires_at: null,
          pending: operation === "pending",
          phase: "admitted",
          created_at: now,
          updated_at: now,
        });
      await db.insert("pds_placement_reservations", {
        id: next("reservation"),
        operation_id: operationId,
        purpose,
        intent: "d".repeat(64),
        requested_host_id: null,
        host_id: hostId,
        revision: 1,
        target: "https://host.example",
        public_target: "https://host.example",
        target_steps: "[]",
        state,
        created_at: now,
      });
    },
  };
}

test("an unfinished claimed arrival blocks a mode change", async (t) => {
  const fixture = await modeFixture(t);
  await fixture.claimedArrival();
  assert.deepEqual(await unfinishedModeWork(fixture.db, "host"), {
    claimedArrivals: 1,
    reservations: none,
  });
  await assert.rejects(
    fixture.db.transact(() => assertNoUnfinishedModeWork(fixture.db, "host")),
    /PdsModeChangeBlocked/,
  );
});

for (const purpose of purposes)
  for (const state of ["reserved", "dispatched"])
    for (const operation of ["missing", "running", "pending"])
      test(`a ${state} ${purpose} reservation with a ${operation} operation blocks a mode change`, async (t) => {
        const fixture = await modeFixture(t);
        await fixture.reservation(purpose, state, operation);
        assert.deepEqual(await unfinishedModeWork(fixture.db, "host"), {
          claimedArrivals: 0,
          reservations: { ...none, [purpose]: 1 },
        });
        await assert.rejects(
          fixture.db.transact(() =>
            assertNoUnfinishedModeWork(fixture.db, "host"),
          ),
          /PdsModeChangeBlocked/,
        );
      });

test("finished, unclaimed, refused, released and foreign work does not block", async (t) => {
  const fixture = await modeFixture(t);
  // Unclaimed offer prepared under the old mode: refused later, not blocking.
  await fixture.arrival();
  // Completed claimed arrival.
  await fixture.claimedArrival({
    active: 0,
    did_root: null,
    deactivated_at: 1,
    bound_at: 2,
    activation_method: "fixture",
    completed_at: 3,
  });
  // Cancelled claimed arrival.
  await fixture.claimedArrival({
    active: 0,
    did_root: null,
    cancelled_at: 1,
  });
  for (const purpose of purposes) {
    await fixture.reservation(purpose, "refused", "running");
    await fixture.reservation(purpose, "released", "pending");
    await fixture.reservation(purpose, "reserved", "complete");
    await fixture.reservation(purpose, "dispatched", "complete");
    await fixture.reservation(purpose, "reserved", "running", "other");
  }
  await fixture.claimedArrival({ pds_id: "other" });
  assert.deepEqual(await unfinishedModeWork(fixture.db, "host"), {
    claimedArrivals: 0,
    reservations: none,
  });
  await fixture.db.transact(() =>
    assertNoUnfinishedModeWork(fixture.db, "host"),
  );
  assert.equal(
    (await unfinishedModeWork(fixture.db, "other")).claimedArrivals,
    1,
  );
});

test("each kind of unfinished work is counted separately", async (t) => {
  const fixture = await modeFixture(t);
  await fixture.claimedArrival();
  await fixture.claimedArrival();
  await fixture.reservation("managed-migration", "dispatched", "running");
  await fixture.reservation("registration", "reserved", "missing");
  await fixture.reservation("registration", "dispatched", "pending");
  assert.deepEqual(await unfinishedModeWork(fixture.db, "host"), {
    claimedArrivals: 2,
    reservations: { ...none, "managed-migration": 1, registration: 2 },
  });
});

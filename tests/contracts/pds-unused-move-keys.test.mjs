import assert from "node:assert/strict";
import test from "node:test";
import { unusedMoveKeys } from "../../dist/src/database/drizzle/pds-unused-move-keys.js";
import { openTestDatabase } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";

// A repaired destination creation leaves one key allocation no record of the
// move names. The rows are written the way the product's move leaves them.

const hosts = [
  {
    id: "source",
    did: "did:web:source.example",
    url: "https://source.example",
  },
  {
    id: "target",
    did: "did:web:target.example",
    url: "https://target.example",
  },
];
const key = (name) => `did:key:${name.padEnd(46, "k")}`;
const FIRST_KEY = key("first");
const LAST_KEY = key("last");
const KEM_KEY = key("kem");

/**
 * A seeded registry and a writer of managed moves into a host: a reservation,
 * its authority operation, its key reservations and its journal.
 * `keys` names the keys its reservations allocated, the last being the one
 * the journal names as its repository key.
 */
async function fixture(t) {
  const db = await openTestDatabase();
  t.after(() => db.close());
  await seedRegistry(db, hosts);
  const now = await db.databaseTime();
  const read = (hostId) => unusedMoveKeys(db, hostId);
  let serial = 0;
  return {
    db,
    read,
    async move({
      hostId = "target",
      state = "dispatched",
      operation = "complete",
      pending = false,
      phase = "complete",
      keys = [LAST_KEY],
      kemKey,
      purpose = "managed-migration",
      acknowledged = true,
    } = {}) {
      const id = `move-${++serial}`;
      const timestamp = new Date(now).toISOString();
      if (operation !== "missing")
        await db.insert("authority_operations", {
          id,
          kind: "managed-migration",
          request_digest: "d".repeat(64),
          state: operation,
          worker_id: null,
          attempt_id: null,
          fence: 1,
          attempt_count: 1,
          lease_expires_at: null,
          pending,
          phase: "complete",
          created_at: now,
          updated_at: now,
        });
      await db.insert("pds_placement_reservations", {
        id: `reservation-${id}`,
        operation_id: id,
        purpose,
        intent: "d".repeat(64),
        requested_host_id: null,
        host_id: hostId,
        revision: 1,
        target: `https://${hostId}.example`,
        public_target: `https://${hostId}.example`,
        target_steps: '["managed-migration:v1"]',
        state,
        created_at: now,
      });
      const ids = [];
      for (const [index, allocated] of keys.entries()) {
        const attempt = `attempt-${id}-${index}`;
        ids.push(attempt);
        await db.insert("external_operation_attempts", {
          id: attempt,
          operation_id: id,
          step: `reserve-target-key:record-${index}`,
          execution_attempt_id: "1",
          worker_id: "fixture",
          fence: 1,
          target: `https://${hostId}.example`,
          method: "com.atproto.server.reserveSigningKey",
          intent_digest: "d".repeat(64),
          state: acknowledged ? "acknowledged" : "dispatched",
          result: JSON.stringify({ signingKey: allocated }),
          created_at: now,
          updated_at: now,
        });
      }
      if (kemKey !== undefined) {
        const attempt = `attempt-${id}-kem`;
        ids.push(attempt);
        await db.insert("external_operation_attempts", {
          id: attempt,
          operation_id: id,
          step: "reserve-target-kem-key:record-0",
          execution_attempt_id: "1",
          worker_id: "fixture",
          fence: 1,
          target: `https://${hostId}.example`,
          method: "com.atproto.server.reserveKemKey",
          intent_digest: "d".repeat(64),
          state: "acknowledged",
          result: JSON.stringify({ kemKey }),
          created_at: now,
          updated_at: now,
        });
      }
      await db.set("migration:history", id, {
        id,
        did: `did:plc:${id.padEnd(24, "a")}`,
        handle: `${id}.example`,
        sourcePdsId: "source",
        phase,
        authorizedAt: timestamp,
        updatedAt: timestamp,
        authorityOperationId: id,
        signingKey: keys.at(-1),
        ...(typeof kemKey === "string" ? { kemKey } : {}),
      });
      return { id, ids };
    },
  };
}

test("the keys of completed moves into a host that no record of the move names are its unused ones, by attempt id", async (t) => {
  const { read, move } = await fixture(t);
  assert.deepEqual(await read("target"), []);
  // A repaired destination creation: the journal names the second key only.
  const repaired = await move({ keys: [FIRST_KEY, LAST_KEY] });
  assert.deepEqual(await read("target"), [repaired.ids[0]]);
  assert.deepEqual(await read("source"), []);
  // The order does not depend on the database's: ids are ordered.
  const later = await move({ keys: [key("other"), key("final")] });
  assert.deepEqual(
    await read("target"),
    [repaired.ids[0], later.ids[0]].sort(),
  );
  // A host nobody moved into.
  assert.deepEqual(await read("elsewhere"), []);
});

test("a move that uses every key it reserved, or reserved none, leaves nothing", async (t) => {
  const { read, move } = await fixture(t);
  await move({ keys: [LAST_KEY] });
  // A KEM key the journal names is in use; a host that allocated none allocated nothing.
  await move({ keys: [LAST_KEY], kemKey: KEM_KEY });
  await move({ keys: [LAST_KEY], kemKey: null });
  // A return: no key was reserved.
  await move({ keys: [] });
  // The key is compared by value whatever the step's suffix says.
  await move({ keys: [LAST_KEY, LAST_KEY] });
  assert.deepEqual(await read("target"), []);
});

test("a repaired move that also reserved a KEM key its journal names leaves only its superseded key", async (t) => {
  const { read, move } = await fixture(t);
  const repaired = await move({ keys: [FIRST_KEY, LAST_KEY], kemKey: KEM_KEY });
  assert.deepEqual(await read("target"), [repaired.ids[0]]);
});

test("a move that is not complete, or not a move into the host, is left out", async (t) => {
  const { read, move } = await fixture(t);
  // Open work: counted elsewhere.
  await move({ operation: "running" });
  await move({ operation: "pending", pending: true });
  await move({ state: "released" });
  await move({ state: "reserved" });
  await move({ phase: "target-created" });
  await move({ acknowledged: false });
  await move({ purpose: "unbound-key" });
  // A repaired move into another host is that host's obligation, not this one's.
  const elsewhere = await move({
    hostId: "source",
    keys: [FIRST_KEY, LAST_KEY],
  });
  assert.deepEqual(await read("target"), []);
  assert.deepEqual(await read("source"), [elsewhere.ids[0]]);
});

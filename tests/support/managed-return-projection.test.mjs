import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readManagedReturnProjection } from "./managed-return-projection.mjs";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE key_value_state(namespace TEXT, key TEXT, value TEXT);
    CREATE TABLE authority_operations(id TEXT, state TEXT, pending INTEGER, phase TEXT, attempt_id TEXT);
    CREATE TABLE active_did_transfers(did TEXT, operation_id TEXT, transfer_kind TEXT);
    CREATE TABLE pds_placement_reservations(id TEXT, operation_id TEXT, host_id TEXT, revision INTEGER, target TEXT, state TEXT);
    CREATE TABLE accounts(did TEXT, pds_id TEXT, status TEXT);
    CREATE TABLE external_operation_attempts(id TEXT, operation_id TEXT, execution_attempt_id TEXT, step TEXT, target TEXT, method TEXT, state TEXT, created_at INTEGER);
  `);
  const operation = {
    id: "move",
    did,
    authorityOperationId: "authority",
    phase: "blobs-imported",
    sourcePdsId: "c",
    targetPdsId: "a",
    plcOpCid: "cid",
    plcOp: { prev: "previous", sig: "secret-fixture" },
  };
  db.prepare("INSERT INTO key_value_state VALUES (?, ?, ?)").run(
    "migration:operations",
    `migrate:${did}`,
    JSON.stringify(operation),
  );
  db.prepare("INSERT INTO authority_operations VALUES (?, ?, ?, ?, ?)").run(
    "authority",
    "running",
    1,
    "blobs-imported",
    "execution",
  );
  db.prepare("INSERT INTO active_did_transfers VALUES (?, ?, ?)").run(
    did,
    "move",
    "managed",
  );
  db.prepare(
    "INSERT INTO pds_placement_reservations VALUES (?, ?, ?, ?, ?, ?)",
  ).run("placement", "authority", "a", 1, "https://a.example", "dispatched");
  db.prepare("INSERT INTO accounts VALUES (?, ?, ?)").run(did, "c", "pending");
  const insert = db.prepare(
    "INSERT INTO external_operation_attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run(
    "attempt",
    "authority",
    "execution",
    "publish-retained-return:cid",
    "https://plc.example",
    "plc.sendOperation",
    "dispatched",
    1,
  );
  insert.run(
    "unrelated",
    "authority",
    "execution",
    "other",
    "https://plc.example",
    "other",
    "completed",
    2,
  );
  return db;
}

test("projection reads only the selected owner and exact return attempt", (t) => {
  const db = fixture(t);
  const projection = readManagedReturnProjection(db, did);
  assert.equal(projection.operation.id, "move");
  assert.equal(projection.operation.predecessor, "previous");
  assert.equal(projection.attemptCount, 1);
  assert.equal(projection.attempts[0].id, "attempt");
  assert.equal(projection.placement.id, "placement");
  assert.equal(JSON.stringify(projection).includes("secret-fixture"), false);
  db.prepare("UPDATE active_did_transfers SET operation_id = ?").run("foreign");
  assert.throws(() => readManagedReturnProjection(db, did));
});

test("projection fails closed if owner evidence is missing", (t) => {
  const db = fixture(t);
  db.exec("DELETE FROM pds_placement_reservations");
  assert.throws(
    () => readManagedReturnProjection(db, did),
    /ManagedReturnEvidenceMissing/,
  );
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  assertStagedCutoverAdded,
  readStagedArrivalProjection,
} from "./incoming-staged-projection.mjs";

const did = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
  CREATE TABLE arrivals(operation_id TEXT,did TEXT,claim_operation_id TEXT,pds_id TEXT,pds_revision INTEGER,staged_incoming_migration INTEGER,endpoint TEXT,plc_endpoint TEXT,source_plc_head TEXT,approved_rotation_keys TEXT,recovery_key TEXT,canonical_handoff_cid TEXT,active INTEGER,deactivated_at INTEGER,bound_at INTEGER,activation_at INTEGER,completed_at INTEGER);
  CREATE TABLE operation_admissions(resource TEXT, operation_id TEXT);
  CREATE TABLE authority_operations(id TEXT);
  CREATE TABLE pds_placement_reservations(id TEXT,operation_id TEXT,host_id TEXT,revision INTEGER,public_target TEXT);
  CREATE TABLE arrival_reservations(operation_id TEXT,signing_key TEXT);
  CREATE TABLE external_operation_attempts(id TEXT,operation_id TEXT,execution_attempt_id TEXT,step TEXT,target TEXT,method TEXT,state TEXT,created_at INTEGER);
  CREATE TABLE arrival_signed_operations(operation_id TEXT,kind TEXT,cid TEXT);
  CREATE TABLE active_did_transfers(did TEXT,operation_id TEXT,transfer_kind TEXT);
  `);
  db.prepare("INSERT INTO active_did_transfers VALUES (?,?,?)").run(
    did,
    "arrival",
    "incoming",
  );
  const custody = {
    version: 1,
    mode: "staged",
    entrywayKey: "public-entryway",
    retireRotationKeys: [],
    approvedRotationKeys: ["public-first", "public-second"],
  };
  db.prepare(
    "INSERT INTO arrivals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "arrival",
    did,
    "authority",
    "pds1",
    4,
    1,
    "https://pds.example/",
    "https://pds.example",
    "prior-cid",
    JSON.stringify(custody),
    "public-recovery",
    null,
    1,
    1,
    2,
    null,
    null,
  );
  db.prepare("INSERT INTO operation_admissions VALUES (?,?)").run(
    `arrival:${did}`,
    "authority",
  );
  db.prepare("INSERT INTO authority_operations VALUES (?)").run("authority");
  db.prepare("INSERT INTO pds_placement_reservations VALUES (?,?,?,?,?)").run(
    "booking",
    "authority",
    "pds1",
    4,
    "https://pds.example/",
  );
  db.prepare("INSERT INTO arrival_reservations VALUES (?,?)").run(
    "arrival",
    "public-repository-key",
  );
  db.prepare(
    "INSERT INTO external_operation_attempts VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    "initial",
    "authority",
    "execution",
    "incoming-creation",
    "https://pds.example/",
    "com.atproto.server.createAccount",
    "acknowledged",
    1,
  );
  return db;
}

test("owner-scoped staged projection preserves tuple, ordered key digest and safe attempts", (t) => {
  const db = fixture(t);
  const view = readStagedArrivalProjection(db, "arrival", did);
  assert.equal(view.tuple.placementId, "booking");
  assert.deepEqual(view.tuple.claim, {
    did,
    operationId: "arrival",
    transferKind: "incoming",
  });
  assert.equal(
    view.tuple.approvedRotationKeysDigest,
    createHash("sha256")
      .update(
        JSON.stringify(["public-recovery", "public-first", "public-second"]),
      )
      .digest("hex"),
  );
  assert.equal(view.attemptCount, 1);
  assert.equal(JSON.stringify(view).includes("public-repository-key"), false);
  assert.equal(JSON.stringify(view).includes("public-recovery"), false);
  assert.throws(() => readStagedArrivalProjection(db, "other", did));
  db.prepare("UPDATE operation_admissions SET operation_id = ?").run("foreign");
  assert.throws(
    () => readStagedArrivalProjection(db, "arrival", did),
    /StagedArrivalAdmissionMismatch/,
  );
});

test("the shared DID claim row stays owned by the incoming arrival", (t) => {
  const db = fixture(t);
  const claimIs = (operationId, transferKind) => {
    db.prepare(
      "UPDATE active_did_transfers SET operation_id = ?, transfer_kind = ?",
    ).run(operationId, transferKind);
  };
  const before = readStagedArrivalProjection(db, "arrival", did);
  assert.deepEqual(before.tuple.claim, {
    did,
    operationId: "arrival",
    transferKind: "incoming",
  });
  assert.deepEqual(
    readStagedArrivalProjection(db, "arrival", did).tuple,
    before.tuple,
  );
  claimIs("foreign", "incoming");
  assert.throws(
    () => readStagedArrivalProjection(db, "arrival", did),
    /StagedArrivalClaimMissing/,
  );
  claimIs("arrival", "managed");
  assert.throws(
    () => readStagedArrivalProjection(db, "arrival", did),
    /StagedArrivalClaimMissing/,
  );
  db.prepare("DELETE FROM active_did_transfers WHERE did = ?").run(did);
  assert.throws(
    () => readStagedArrivalProjection(db, "arrival", did),
    /StagedArrivalClaimMissing/,
  );
});

test("only one new acknowledged cutover is accepted", (t) => {
  const db = fixture(t);
  const before = readStagedArrivalProjection(db, "arrival", did);
  db.prepare("INSERT INTO arrival_signed_operations VALUES (?,?,?)").run(
    "arrival",
    "destination-move",
    "signed-cid",
  );
  db.prepare(
    "INSERT INTO external_operation_attempts VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    "cutover",
    "authority",
    "execution",
    "incoming-cutover",
    "https://plc.example",
    "com.atproto.identity.submitPlcOperation",
    "acknowledged",
    2,
  );
  const after = readStagedArrivalProjection(db, "arrival", did);
  assert.doesNotThrow(() =>
    assertStagedCutoverAdded(before, after, "signed-cid"),
  );
  assert.throws(() =>
    assertStagedCutoverAdded(
      before,
      { ...after, attemptCount: 3 },
      "signed-cid",
    ),
  );
  assert.throws(() =>
    assertStagedCutoverAdded(
      before,
      { ...after, signedCid: "foreign" },
      "signed-cid",
    ),
  );
  db.prepare(
    "UPDATE external_operation_attempts SET target = ? WHERE id = ?",
  ).run("https://user:password@example.test", "cutover");
  assert.throws(
    () => readStagedArrivalProjection(db, "arrival", did),
    /UnsafeAttemptTarget/,
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { pdsVerifierPolicy } from "../../dist/src/pds/registry-targets.mjs";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsEnrollment } from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsLifecycle } from "../../dist/src/database/drizzle/pds-lifecycle.js";
import { createPdsPlacement } from "../../dist/src/database/drizzle/pds-placement.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { assertCompletedSignupReferences } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import { parsePdsRegistryKeyring } from "../../dist/src/database/pds-registry-crypto.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";

const UNMAPPED = /PdsEnrollmentReferencesUnmapped/;
const EXISTS = /PdsEnrollmentReferencesExist/;
const hosts = ["one", "two", "three"];

/**
 * Two real, completed and observed signups on hosts `one` and `two`, beside an
 * associated, empty host `three`. Built through the product registration path.
 */
async function world(t) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-reference-proof-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const trust = {
    issuer: "https://entryway.example",
    serviceDid: "did:web:entryway.example",
    jwtPublicKeyHex: "public",
    plcRotationKeyDid: "did:key:fixture",
  };
  const verifier = {
    targets: new Map(
      hosts.map((id) => [`https://${id}.example`, ["127.0.0.1"]]),
    ),
    ca: Buffer.from("fixture"),
  };
  const policyFor = (revision) => pdsVerifierPolicy(revision, verifier);
  const registry = createPdsRegistry(
    db,
    parsePdsRegistryKeyring({
      activeKeyId: "key",
      keys: { key: randomBytes(32).toString("base64") },
    }),
    () => trust,
  );
  const checks = createPdsOutboundCheckStore(db, () => trust, policyFor);
  const health = createPdsHealthStore(db);
  const enrollment = createPdsEnrollment(db, registry, checks);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    health,
    () => trust,
    policyFor,
  );
  for (const id of hosts) {
    await registry.stageHostWithCredentials(
      {
        host: {
          hostId: id,
          serviceDid: `did:web:${id}.example`,
          publicUrl: `https://${id}.example`,
          internalUrl: `https://${id}.example`,
          order: 1,
        },
        credentials: {
          outboundPassword: randomBytes(32).toString("base64url"),
          inboundToken: randomBytes(32).toString("base64url"),
        },
      },
      0,
      `stage-${id}`,
    );
    const attempt = await checks.begin(id, 1);
    const receipt = await checks.complete(id, 1, attempt.attemptId, {
      publicDidOk: true,
      internalDidOk: true,
      publicMetadataOk: true,
      internalMetadataOk: true,
      adminAttempted: true,
      adminOk: true,
      reason: "ok",
    });
    const attestation = await enrollment.attest(id, {
      revision: 1,
      receiptId: receipt.receiptId,
      idempotencyKey: `attest-${id}`,
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    });
    await enrollment.associate(id, {
      revision: 1,
      attestationId: attestation.attestationId,
      idempotencyKey: `associate-${id}`,
    });
    if (id === "three") continue;
    for (let i = 0; i < 2; i++)
      await health.complete(
        await health.claim(
          id,
          1,
          30_000,
          0,
          policyFor(await registry.readHostRevision(id, 1)),
        ),
        { publicOk: true, internalOk: true },
      );
    await lifecycle.transition(id, "enable", 1, 0, `enable-${id}`);
  }
  const signingKey = await Secp256k1Keypair.create();
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () =>
      queueMicrotask(() => {
        const response = Readable.from([
          JSON.stringify(
            new URL(url).pathname.endsWith("reserveSigningKey")
              ? { signingKey: signingKey.did() }
              : {},
          ),
        ]);
        response.statusCode = 200;
        response.headers = { "content-type": "application/json" };
        respond(response);
      });
    return request;
  });
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const accounts = await createAccounts({
    db,
    config: {
      plcRecoveryKeyDid: offline.did(),
      plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
    placement: createPdsPlacement(db, () => trust, policyFor),
    registryVerifier: verifier,
  });
  // The directory publishes exactly the signed genesis the registration saved.
  accounts.plcClient.getAuditableLog = async (did) => {
    const operation = (await db.get("registration:host-references", did))
      .signedGenesis;
    return [
      {
        did,
        operation,
        cid: String(await cidForCbor(operation)),
        nullified: false,
        createdAt: new Date().toISOString(),
      },
    ];
  };
  const signups = {};
  for (const id of ["one", "two"]) {
    const account = await accounts.create({
      email: `${id}@example.test`,
      handle: `${id}-user.example`,
      pdsId: id,
      pdsSelection: "explicit",
    });
    assert.equal(account.pdsId, id);
    const reservation = (await db.read("pds_placement_reservations")).find(
      (row) => row.host_id === id,
    );
    signups[id] = { did: account.did, operationId: reservation.operation_id };
  }
  const guard = (hostId) =>
    db.transact(() => assertNoPdsHostReferences(db, hostId));
  const proof = (hostId, dids = [], endpoints = []) =>
    db.transact(() =>
      assertCompletedSignupReferences(
        db,
        hostId,
        new Set(dids),
        new Set(endpoints),
        (value) => value,
        (value) => value,
      ),
    );
  /** Run `change` inside a transaction that is always rolled back. */
  const rolledBack = async (change, verdict, host = "three") => {
    await assert.rejects(
      db.transact(async () => {
        await change();
        await assert.rejects(assertNoPdsHostReferences(db, host), verdict);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  };
  const run = (statement) => db.execute(statement, "run");
  return { db, signups, guard, proof, rolledBack, run };
}

test("a host holding no signup passes and each signup host is refused", async (t) => {
  const { guard, proof } = await world(t);
  await guard("three");
  await proof("three");
  for (const id of ["one", "two"]) {
    await assert.rejects(guard(id), EXISTS);
    // The proof alone, without the account step of the guard.
    await assert.rejects(proof(id), EXISTS);
  }
});

test("one signup missing or altered in any piece stays unmapped beside a valid one", async (t) => {
  const { db, signups, guard, rolledBack, run } = await world(t);
  await guard("three");
  const { did, operationId } = signups.one;
  const other = signups.two;
  const signed = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  const pieces = {
    "reservation is removed": () =>
      run(
        sql`DELETE FROM pds_placement_reservations WHERE operation_id = ${operationId}`,
      ),
    "reservation is not a registration": () =>
      run(
        sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
      ),
    "attempt is removed": () =>
      run(
        sql`DELETE FROM external_operation_attempts WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation is not complete": () =>
      run(
        sql`UPDATE authority_operations SET state = 'running' WHERE id = ${operationId}`,
      ),
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "journal is altered": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        phase: "dispatched",
      }),
    "host reference is removed": () =>
      db.delete("registration:host-references", did),
    "host reference is altered": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        revision: 2,
      }),
    "signed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "custody record is removed": () =>
      run(sql`DELETE FROM custody_operations WHERE did = ${did}`),
    "custody record is altered": () =>
      run(
        sql`UPDATE custody_operations SET operation = '{}' WHERE did = ${did}`,
      ),
    "observation is altered": () =>
      run(
        sql`UPDATE custody_observations SET directory = 'https://elsewhere.example' WHERE did = ${did}`,
      ),
    "target steps are altered": () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    "inventory is removed": () =>
      run(sql`DELETE FROM migration_custody_inventory WHERE did = ${did}`),
    "a second signed event is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "second-signed-event",
      }),
    "an event of another kind is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "extra-event",
        kind: "observed",
        provenance: "directory-observed-publication",
      }),
    "an event with no operation is added": async () =>
      db.insert("custody_history", {
        ...(await signed()),
        id: "unowned-event",
        operation_id: null,
      }),
    "a custody record with no event is added": () =>
      db.insert("custody_operations", {
        did,
        cid: "bafyreiextra",
        operation: "{}",
      }),
    "a pending custody refresh is keyed to another account": () =>
      db.set("custody:refresh-pending", "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
        error: "CustodyEvidenceUnavailable",
        operationId,
      }),
    "a pending custody refresh is malformed": () =>
      db.set("custody:refresh-pending", did, {
        error: "SomethingElse",
        operationId,
      }),
    "signed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "observed event is re-pointed to the other signup": () =>
      run(
        sql`UPDATE custody_history SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
    "attempt is re-pointed to the other signup": () =>
      run(
        sql`UPDATE external_operation_attempts SET operation_id = ${other.operationId} WHERE operation_id = ${operationId} AND step = 'create-account'`,
      ),
    "journal is re-pointed to the other signup": async () =>
      db.set("operations", `create:${did}`, {
        ...(await db.get("operations", `create:${did}`)),
        authorityOperationId: other.operationId,
      }),
    "host reference is re-pointed to the other signup": async () =>
      db.set("registration:host-references", did, {
        ...(await db.get("registration:host-references", did)),
        operationId: other.operationId,
      }),
    "observed event is removed": () =>
      run(
        sql`DELETE FROM custody_history WHERE operation_id = ${operationId} AND kind = 'observed'`,
      ),
  };
  for (const [name, change] of Object.entries(pieces))
    await t.test(name, () => rolledBack(change, UNMAPPED));
});

test("a signup whose custody refresh is pending is still accepted", async (t) => {
  const { db, signups, guard } = await world(t);
  const { did, operationId } = signups.one;
  await assert.rejects(
    db.transact(async () => {
      await db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId,
      });
      await assertNoPdsHostReferences(db, "three");
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );
  await guard("three");
});

test("evidence that no decoder or class accounts for is unmapped", async (t) => {
  const { db, signups, rolledBack, run } = await world(t);
  const { operationId } = signups.one;
  const [operation] = (await db.read("authority_operations")).filter(
    (row) => row.id === operationId,
  );
  const stray = (kind) => ({ ...operation, id: `stray-${kind}`, kind });
  await t.test("an operation of a kind with no decoder", () =>
    rolledBack(
      () =>
        run(
          sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
        ),
      UNMAPPED,
    ),
  );
  await t.test("an operation with no reservation", () =>
    rolledBack(
      () => db.insert("authority_operations", stray("create")),
      UNMAPPED,
    ),
  );
  await t.test("an attempt whose operation has no reservation", () =>
    rolledBack(async () => {
      await db.insert("authority_operations", stray("create"));
      const [attempt] = (await db.read("external_operation_attempts")).filter(
        (row) => row.operation_id === operationId,
      );
      await db.insert("external_operation_attempts", {
        ...attempt,
        id: "stray-attempt",
        operation_id: "stray-create",
      });
    }, UNMAPPED),
  );
  await t.test("an operation admission", () =>
    rolledBack(
      () =>
        db.insert("operation_admissions", {
          resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
          operation_id: operationId,
        }),
      UNMAPPED,
    ),
  );
  await t.test("a row in an unknown state namespace", () =>
    rolledBack(
      () => db.set("unclassified-workflow", "entry", { opaque: true }),
      UNMAPPED,
    ),
  );
  await t.test("a journal naming an operation that has no reservation", () =>
    rolledBack(
      () =>
        db.set("operations", "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb", {
          id: "create:did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
          kind: "create",
          phase: "complete",
          authorityOperationId: "no-such-operation",
        }),
      UNMAPPED,
    ),
  );
});

test("a host reference is refused before later evidence is read", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { did, operationId } = signups.one;
  // Reservation purpose, state and revision come first, then the candidate
  // check, then the operation, journal and custody checks.
  for (const [name, change] of Object.entries({
    "journal is removed": () => db.delete("operations", `create:${did}`),
    "attempt is not acknowledged": () =>
      run(
        sql`UPDATE external_operation_attempts SET state = 'unknown' WHERE operation_id = ${operationId}`,
      ),
    "operation has no decoder": () =>
      run(
        sql`UPDATE authority_operations SET kind = 'custody-observe' WHERE id = ${operationId}`,
      ),
  }))
    await t.test(name, async () => {
      await assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), EXISTS);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      );
    });
  await t.test("reservation of another purpose is unmapped first", () =>
    assert.rejects(
      db.transact(async () => {
        await run(
          sql`UPDATE pds_placement_reservations SET purpose = 'managed-migration' WHERE operation_id = ${operationId}`,
        );
        await assert.rejects(proof("one"), UNMAPPED);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    ),
  );
});

test("refusals made after the reservation loop never replace a host reference", async (t) => {
  const { db, signups, proof, run } = await world(t);
  const { operationId } = signups.one;
  const refused = (name, change, verdict) =>
    t.test(name, () =>
      assert.rejects(
        db.transact(async () => {
          await change();
          await assert.rejects(proof("one"), verdict);
          throw new Error("rollback-reference-proof");
        }),
        /rollback-reference-proof/,
      ),
    );
  const signedEvent = async () =>
    (await db.read("custody_history")).find(
      (row) => row.operation_id === operationId && row.kind === "signed",
    );
  // Answered after every reservation passed: the host reference still wins.
  await refused(
    "a history event that belongs to no operation",
    async () =>
      db.insert("custody_history", {
        ...(await signedEvent()),
        id: "unowned-event",
        operation_id: null,
      }),
    EXISTS,
  );
  await refused(
    "a journal row that is not JSON",
    () =>
      run(
        sql`INSERT INTO key_value_state (namespace, key, value) VALUES ('operations', 'broken', '{')`,
      ),
    EXISTS,
  );
  await refused(
    "a custody record no signed event claims",
    () =>
      db.insert("custody_operations", {
        did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
        cid: "bafyreiextra",
        operation: "{}",
      }),
    EXISTS,
  );
  await refused(
    "an operation admission",
    () =>
      db.insert("operation_admissions", {
        resource: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
        operation_id: operationId,
      }),
    EXISTS,
  );
  await refused(
    "a row in an unknown state namespace",
    () => db.set("unclassified-workflow", "entry", { opaque: true }),
    EXISTS,
  );
  await refused(
    "target steps of the reservation are wrong",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    EXISTS,
  );
  // Answered before the host reference is compared: these win.
  await refused(
    "an operation with no reservation",
    async () =>
      db.insert("authority_operations", {
        ...(await db.read("authority_operations")).find(
          (row) => row.id === operationId,
        ),
        id: "unreserved-operation",
      }),
    UNMAPPED,
  );
  await refused(
    "a reservation that is not dispatched",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET state = 'refused' WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
  await refused(
    "a reservation on a revision that was never associated",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET revision = 2 WHERE operation_id = ${operationId}`,
      ),
    UNMAPPED,
  );
});

test("a candidate sharing only a service identity or only an endpoint is refused", async (t) => {
  const { proof } = await world(t);
  await proof("three");
  await assert.rejects(proof("candidate", ["did:web:one.example"]), EXISTS);
  await assert.rejects(
    proof("candidate", [], ["https://two.example/"]),
    EXISTS,
  );
  await proof(
    "candidate",
    ["did:web:other.example"],
    ["https://other.example"],
  );
});

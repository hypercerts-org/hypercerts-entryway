import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import { openDatabase } from "../../dist/src/database/connection.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { assertCompletedSignupReferences } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import { hostFreeState } from "../../dist/src/database/drizzle/pds-reference-proof.js";
import { approvalVersion } from "../../dist/src/database/oauth-approval.mjs";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";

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
  const seeded = await seedRegistry(
    db,
    hosts.map((id) => ({
      id,
      did: `did:web:${id}.example`,
      url: `https://${id}.example`,
    })),
    { activate: false },
  );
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
    placement: seeded.placement(db),
    registryVerifier: seeded.verifier,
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
  /** Run `change` in a transaction that is always rolled back; the guard must pass. */
  const accepted = (change, host = "three") =>
    assert.rejects(
      db.transact(async () => {
        await change();
        await assertNoPdsHostReferences(db, host);
        throw new Error("rollback-reference-proof");
      }),
      /rollback-reference-proof/,
    );
  return { db, accounts, signups, guard, proof, rolledBack, accepted, run };
}

const OTHER_ACCOUNT = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const STATUS_CHANGE = "com.atproto.admin.updateSubjectStatus";
const ACCOUNT_DELETION = "com.atproto.admin.deleteAccount";

/**
 * `change` is made, then `check`, the guard or the proof alone, must refuse
 * the host with `verdict`. The transaction is always rolled back.
 */
const refusedThen = (f, check, change, verdict, host = "three") =>
  assert.rejects(
    f.db.transact(async () => {
      await change();
      await assert.rejects(check(host), verdict);
      throw new Error("rollback-reference-proof");
    }),
    /rollback-reference-proof/,
  );

/**
 * Run one account action through the product code. Returns the authority
 * operation it created, its attempt and its journal row, with a way to alter
 * each of the three.
 */
async function performed(db, action) {
  const before = new Set(
    (await db.read("authority_operations")).map((row) => row.id),
  );
  await action();
  const [operation] = (await db.read("authority_operations")).filter(
    (row) => !before.has(row.id),
  );
  const [attempt] = (await db.read("external_operation_attempts")).filter(
    (row) => row.operation_id === operation.id,
  );
  const [journal] = (await db.list("operations")).filter(
    ({ value }) => value.authorityOperationId === operation.id,
  );
  return {
    operation,
    attempt,
    journal,
    alter: {
      operation: (changes) =>
        db.update("authority_operations", changes, sql`id = ${operation.id}`),
      attempt: (changes) =>
        db.update(
          "external_operation_attempts",
          changes,
          sql`id = ${attempt.id}`,
        ),
      journal: (changes) =>
        db.set("operations", journal.key, { ...journal.value, ...changes }),
    },
  };
}

/** A custody history event of a signup, to be copied for another operation. */
const historyEventOf = async (db, operationId, kind) =>
  (await db.read("custody_history")).find(
    (row) => row.operation_id === operationId && row.kind === kind,
  );

/**
 * A copy of an account's custody observation: valid, recorded for another
 * account, under another id and naming another operation.
 */
async function observationNamed(db, did, id, operationId) {
  const row = (await db.read("custody_observations")).find(
    (item) => item.did === did,
  );
  const value = JSON.parse(row.value);
  value.did = OTHER_ACCOUNT;
  value.id = id;
  value.snapshot.eventId = id;
  value.operationId = operationId;
  return { ...row, did: OTHER_ACCOUNT, id, value: JSON.stringify(value) };
}

/** A custody inventory of that other account that pairs the observation `id`. */
async function inventoryPairing(db, did, id) {
  const row = (await db.read("migration_custody_inventory")).find(
    (item) => item.did === did,
  );
  const value = JSON.parse(row.value);
  value.did = OTHER_ACCOUNT;
  value.observation.eventId = id;
  return {
    did: OTHER_ACCOUNT,
    updated_at: row.updated_at,
    value: JSON.stringify(value),
  };
}

/** The copied observation with an inventory of its own, so that the two pair. */
async function observedWithInventory(db, did, id, operationId) {
  await db.insert(
    "migration_custody_inventory",
    await inventoryPairing(db, did, id),
  );
  await db.insert(
    "custody_observations",
    await observationNamed(db, did, id, operationId),
  );
}

/**
 * Every way a completed status change or account deletion can differ from
 * what its writer leaves. Alone, each keeps the authority unmapped.
 */
function actionAlterations({ db, signups }, action) {
  const { operation, attempt, journal, alter } = action;
  const { did, kind } = journal.value;
  const deletion = kind === "delete";
  const otherMethod = deletion ? STATUS_CHANGE : ACCOUNT_DELETION;
  const signup = signups.one.did === did ? signups.one : signups.two;
  const observation = () =>
    observationNamed(db, did, "altered-observation", operation.id);
  const second = (changes) =>
    db.insert("external_operation_attempts", {
      ...attempt,
      id: "second-attempt",
      ...changes,
    });
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "there is no attempt": () =>
      db.remove("external_operation_attempts", sql`id = ${attempt.id}`),
    "an attempt is of another method": () =>
      alter.attempt({ method: otherMethod }),
    "an attempt is of another step": () => alter.attempt({ step: otherMethod }),
    "an attempt is not acknowledged": () =>
      alter.attempt({ state: "dispatched" }),
    "a second attempt is not acknowledged": () =>
      second({ state: "dispatched" }),
    "an attempt went to no host": () =>
      alter.attempt({ target: "https://nowhere.example/" }),
    "an attempt's target is not a URL": () =>
      alter.attempt({ target: "one.example" }),
    "a second attempt went to another host": () =>
      second({ target: "https://three.example/" }),
    "a second attempt went to no host": () =>
      second({ target: "https://nowhere.example/" }),
    "a signed custody event claims the operation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, signup.operationId, "signed")),
        id: "altered-event",
        operation_id: operation.id,
      }),
    "an observed custody event names the operation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, signup.operationId, "observed")),
        id: "altered-observed-event",
        operation_id: operation.id,
      }),
    "a custody observation names the operation": async () =>
      db.insert("custody_observations", await observation()),
    "a custody inventory pairs an observation of the operation": () =>
      observedWithInventory(db, did, "altered-observation", operation.id),
    "a host-reference row names the operation": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: operation.id,
      }),
    "a pending-refresh row names the operation": () =>
      db.set("custody:refresh-pending", OTHER_ACCOUNT, {
        error: "CustodyEvidenceUnavailable",
        operationId: operation.id,
      }),
    "the journal is not complete": () =>
      alter.journal({ phase: "pds-pending" }),
    "the journal is of another kind": () =>
      alter.journal({ kind: deletion ? "status" : "delete" }),
    "the journal has a field its writer does not set": () =>
      alter.journal(deletion ? { status: "active" } : { unexpected: true }),
    "the journal's id is not its key": () =>
      alter.journal({ id: `${journal.key}:elsewhere` }),
    "the journal's key does not name its account": () =>
      alter.journal({ did: OTHER_ACCOUNT }),
    "the journal's account is not a string": async () => {
      await db.delete("operations", journal.key);
      await db.set("operations", `${kind}:null`, {
        ...journal.value,
        id: `${kind}:null`,
        did: null,
      });
    },
    "a second journal row names the operation": () =>
      db.set("operations", `${kind}:${OTHER_ACCOUNT}`, {
        ...journal.value,
        id: `${kind}:${OTHER_ACCOUNT}`,
        did: OTHER_ACCOUNT,
      }),
  };
}

/**
 * An operation of a kind no decoder reads: unfinished, or with one piece of
 * evidence beside its row. Nothing accounts for it, so the proof refuses it
 * before any host is compared.
 */
function unaccountedAlterations({ db, signups }, { operation, attempt }) {
  const id = "unaccounted-operation";
  const bare = (changes = {}) =>
    db.insert("authority_operations", {
      ...operation,
      id,
      kind: "custody-observe",
      ...changes,
    });
  const beside = async (evidence) => {
    await bare();
    await evidence();
  };
  return {
    "an operation with no evidence is not complete": () =>
      bare({ state: "running" }),
    "an operation with no evidence is pending": () => bare({ pending: true }),
    "an operation of an undecoded kind has an attempt": () =>
      beside(() =>
        db.insert("external_operation_attempts", {
          ...attempt,
          id: "unaccounted-attempt",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has a custody history event": () =>
      beside(async () =>
        db.insert("custody_history", {
          ...(await historyEventOf(db, signups.one.operationId, "signed")),
          id: "unaccounted-event",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has an observed custody event": () =>
      beside(async () =>
        db.insert("custody_history", {
          ...(await historyEventOf(db, signups.one.operationId, "observed")),
          id: "unaccounted-observed-event",
          operation_id: id,
        }),
      ),
    "an operation of an undecoded kind has a custody observation": () =>
      beside(async () =>
        db.insert(
          "custody_observations",
          await observationNamed(
            db,
            signups.one.did,
            "unaccounted-observation",
            id,
          ),
        ),
      ),
    "an operation of an undecoded kind has a custody observation and inventory":
      () =>
        beside(() =>
          observedWithInventory(
            db,
            signups.one.did,
            "unaccounted-observation",
            id,
          ),
        ),
    "an operation of an undecoded kind has a journal row": () =>
      beside(() =>
        db.set("operations", `handle:${OTHER_ACCOUNT}`, {
          id: `handle:${OTHER_ACCOUNT}`,
          kind: "handle",
          did: OTHER_ACCOUNT,
          phase: "complete",
          authorityOperationId: id,
        }),
      ),
    "an operation of an undecoded kind has a host-reference row": () =>
      beside(async () =>
        db.set("registration:host-references", OTHER_ACCOUNT, {
          ...(await db.get("registration:host-references", signups.one.did)),
          did: OTHER_ACCOUNT,
          operationId: id,
        }),
      ),
    "an operation of an undecoded kind has a pending-refresh row": () =>
      beside(() =>
        db.set("custody:refresh-pending", OTHER_ACCOUNT, {
          error: "CustodyEvidenceUnavailable",
          operationId: id,
        }),
      ),
  };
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
  const { db, signups, rolledBack, accepted, run } = await world(t);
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
  // Completed, with no reservation and nothing beside its row: no host is named.
  await t.test("an operation with no reservation", () =>
    accepted(() => db.insert("authority_operations", stray("create"))),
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
  // Refused in the reservation's own turn, right after its candidate check:
  // the host reference still wins.
  await refused(
    "target steps of the reservation are wrong",
    () =>
      run(
        sql`UPDATE pds_placement_reservations SET target_steps = '[]' WHERE operation_id = ${operationId}`,
      ),
    EXISTS,
  );
  // Completed, with no reservation and nothing beside its row: no host is named.
  await refused(
    "an operation with no reservation",
    async () =>
      db.insert("authority_operations", {
        ...(await db.read("authority_operations")).find(
          (row) => row.id === operationId,
        ),
        id: "unreserved-operation",
      }),
    EXISTS,
  );
  // Answered before the host reference is compared: these win.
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

test("deactivating and reactivating an account no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.setStatus(did, "active");
  // Two completed status operations without a reservation, as the product leaves them.
  const reserved = new Set(
    (await f.db.read("pds_placement_reservations")).map(
      (row) => row.operation_id,
    ),
  );
  const status = (await f.db.read("authority_operations")).filter(
    (row) => row.kind === "status",
  );
  assert.equal(status.length, 2);
  assert.ok(status.every((row) => !reserved.has(row.id)));
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("deleting an account no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  assert.equal(deletion.operation.kind, "delete");
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
});

test("two status changes of one account are both accepted although only the later one has a journal", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await performed(f.db, () => f.accounts.setStatus(did, "deactivated"));
  const later = await performed(f.db, () =>
    f.accounts.setStatus(did, "active"),
  );
  // The journal is one row per account and kind: the later operation took it over.
  const journals = (await f.db.list("operations")).filter(
    ({ key }) => key === `status:${did}`,
  );
  assert.deepEqual(
    journals.map(({ value }) => value.authorityOperationId),
    [later.operation.id],
  );
  await f.guard("three");
  await f.proof("three");
});

test("a completed operation that left no evidence does not block an unrelated host, whatever its kind", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  // Two kinds the product writes without a host call, and one it never writes.
  for (const kind of ["account-local", "email", "no-such-kind"])
    await t.test(kind, async () => {
      await f.accounts.ownership.accountStep(
        did,
        { kind, request: {} },
        async () => {},
      );
      await f.guard("three");
    });
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a status change refused before its journal, or a repeated deletion, leaves an operation that names no host", async (t) => {
  const f = await world(t);
  const { one, two } = f.signups;
  // Refused before the first journal write: an invalid status, and, after a
  // real deletion, the deleted account. A repeated deletion returns at once.
  const invalidStatus = await performed(f.db, () =>
    assert.rejects(f.accounts.setStatus(one.did, "deleted"), {
      status: 400,
      error: "InvalidStatus",
    }),
  );
  await performed(f.db, () => f.accounts.deleteAccount(two.did));
  const deletedAccount = await performed(f.db, () =>
    assert.rejects(f.accounts.setStatus(two.did, "active"), {
      status: 404,
      error: "AccountNotFound",
    }),
  );
  const repeatedDeletion = await performed(f.db, () =>
    f.accounts.deleteAccount(two.did),
  );
  const left = [invalidStatus, deletedAccount, repeatedDeletion];
  assert.deepEqual(
    left.map(({ operation }) => [
      operation.kind,
      operation.state,
      operation.pending,
    ]),
    [
      ["status", "complete", false],
      ["status", "complete", false],
      ["delete", "complete", false],
    ],
  );
  // Nothing beside the operation row: no attempt and no journal row.
  for (const { attempt, journal } of left) {
    assert.equal(attempt, undefined);
    assert.equal(journal, undefined);
  }
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a status change that ended before it called its host names no host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  // The writer journaled `pds-pending`, then refused before any attempt was
  // recorded, and ended the operation complete. Nothing was sent.
  const uncalled = await performed(f.db, () =>
    f.accounts.setStatus(did, "deactivated"),
  );
  await f.run(
    sql`DELETE FROM external_operation_attempts WHERE id = ${uncalled.attempt.id}`,
  );
  await uncalled.alter.journal({ phase: "pds-pending" });
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  // A later status change takes the journal over; the earlier one still passes.
  await performed(f.db, () => f.accounts.setStatus(did, "active"));
  await f.guard("three");
});

test("an uncalled status change is unmapped when it is pending", async (t) => {
  const f = await world(t);
  const { did } = f.signups.two;
  const uncalled = await performed(f.db, () =>
    f.accounts.setStatus(did, "deactivated"),
  );
  await f.run(
    sql`DELETE FROM external_operation_attempts WHERE id = ${uncalled.attempt.id}`,
  );
  await uncalled.alter.journal({ phase: "pds-pending" });
  await f.rolledBack(
    () => uncalled.alter.operation({ pending: true }),
    UNMAPPED,
  );
});

test("a deletion with no attempt and a pds-pending journal is unmapped", async (t) => {
  const f = await world(t);
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  await f.rolledBack(async () => {
    await f.run(
      sql`DELETE FROM external_operation_attempts WHERE id = ${deletion.attempt.id}`,
    );
    await deletion.alter.journal({ phase: "pds-pending" });
  }, UNMAPPED);
});

test("a status change with a deletion deadline is decoded", async (t) => {
  const f = await world(t);
  const deleteAfter = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated", { deleteAfter }),
  );
  // The writer keeps the deadline in the journal, beside the status.
  assert.equal(status.journal.value.deleteAfter, deleteAfter);
  assert.equal(status.journal.value.status, "deactivated");
  await f.guard("three");
});

test("a host that a status change called is refused as a reference although no account is placed on it", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { attempt } = await performed(db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  const called = (target) =>
    db.update(
      "external_operation_attempts",
      { target },
      sql`id = ${attempt.id}`,
    );
  // No account is placed on `three`: only the call's target names it. The host
  // is stored with one address for both, so it is given a distinct internal
  // one and each address is matched on its own.
  const storedApart = () =>
    db.update(
      "pds_host_revisions",
      { internal_url: "https://three-internal.example/" },
      sql`host_id = 'three'`,
    );
  await t.test("through its public address", () =>
    f.rolledBack(async () => {
      await storedApart();
      await called("https://three.example/");
    }, EXISTS),
  );
  await t.test("through its internal address", () =>
    f.rolledBack(async () => {
      await storedApart();
      await called("https://three-internal.example/");
    }, EXISTS),
  );
  // Nothing else names a candidate that is another host but shares only the
  // service identity, or only the address, of the host the call went to.
  for (const [name, [dids, endpoints]] of Object.entries({
    "sharing only its service identity": [["did:web:three.example"], []],
    "sharing only its address": [[], ["https://three.example/"]],
  }))
    await t.test(name, () =>
      refusedThen(
        f,
        () => f.proof("candidate", dids, endpoints),
        () => called("https://three.example/"),
        EXISTS,
      ),
    );
});

test("a status change or deletion altered in any piece is unmapped beside a valid signup", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  const deletion = await performed(f.db, () =>
    f.accounts.deleteAccount(f.signups.two.did),
  );
  // Unaltered, both are accepted beside the two signups.
  await f.guard("three");
  for (const [name, action] of [
    ["status", status],
    ["deletion", deletion],
  ])
    for (const [piece, change] of Object.entries(actionAlterations(f, action)))
      await t.test(`${name}: ${piece}`, () => f.rolledBack(change, UNMAPPED));
  for (const [piece, change] of Object.entries(
    unaccountedAlterations(f, deletion),
  ))
    await t.test(piece, () => f.rolledBack(change, UNMAPPED));
  await t.test("a pending deletion authorization", () =>
    f.rolledBack(
      () =>
        f.db.set("security:deletion-authorizations", f.signups.two.did, {
          operationId: deletion.operation.id,
        }),
      UNMAPPED,
    ),
  );
});

test("a host reference is still answered first when an altered account action would be unmapped", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  // The proof alone, since the accounts' own placement already refuses `one`.
  // `one` is named by its signup's reservation, which is compared before any
  // operation without a reservation is read.
  for (const [piece, change] of Object.entries(actionAlterations(f, status)))
    await t.test(piece, () => refusedThen(f, f.proof, change, EXISTS, "one"));
  // What no decoder reads is refused earlier, by the balance rule.
  for (const [piece, change] of Object.entries(
    unaccountedAlterations(f, status),
  ))
    await t.test(piece, () => refusedThen(f, f.proof, change, UNMAPPED, "one"));
});

test("a host that an account action called is still refused first when later evidence is unmapped", async (t) => {
  const f = await world(t);
  const status = await performed(f.db, () =>
    f.accounts.setStatus(f.signups.one.did, "deactivated"),
  );
  // `three` is named by the call's target only. The proof reads that before
  // admissions, unknown state and the action's own evidence.
  const later = {
    "an operation admission": () =>
      f.db.insert("operation_admissions", {
        resource: OTHER_ACCOUNT,
        operation_id: status.operation.id,
      }),
    "a row in an unknown state namespace": () =>
      f.db.set("unclassified-workflow", "entry", { opaque: true }),
    "the action's journal is not complete": () =>
      status.alter.journal({ phase: "pds-pending" }),
  };
  for (const [name, change] of Object.entries(later))
    await t.test(name, () =>
      refusedThen(
        f,
        f.proof,
        async () => {
          await status.alter.attempt({ target: "https://three.example/" });
          await change();
        },
        EXISTS,
        "three",
      ),
    );
});

/**
 * Ordinary state of a deployment that has served for a while, written through
 * the product code that owns it where the fixture can reach it. Every row
 * belongs to the account of host `one`; host `three` has nothing.
 */
async function ordinaryState({ db, accounts, signups }) {
  const { did } = signups.one;
  const written = new Set();
  const client = "https://client.example/metadata.json";
  const oauth = createOAuthStores(db, accounts);
  await oauth.createDevice("device-1", {
    sessionId: "session-1",
    ipAddress: "127.0.0.1",
    userAgent: "fixture",
    lastSeenAt: new Date(),
  });
  await oauth.upsertDeviceAccount("device-1", did);
  await oauth.setAuthorizedClient(did, client, {
    authorizedScopes: ["atproto"],
  });
  const request = async (id, extra) =>
    oauth.createRequest(id, {
      clientId: client,
      deviceId: "device-1",
      parameters: {
        scope: "atproto",
        redirect_uri: "https://client.example/cb",
      },
      expiresAt: new Date(Date.now() + 60_000),
      ...extra,
    });
  await oauth.runExchange(async () => {
    await request("request-used", {
      did,
      code: "code-1",
      approvalVersion: await approvalVersion(db, did, client),
    });
    await oauth.consumeRequestCode("code-1");
    await oauth.createToken(
      "token-1",
      {
        did,
        clientId: client,
        code: "code-1",
        scope: "atproto",
        deviceId: "device-1",
        createdAt: new Date(),
        updatedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      },
      "refresh-1",
    );
  });
  await request("request-open", {});
  for (const namespace of [
    "devices",
    "device-accounts",
    "grants",
    "requests",
    "tokens",
  ])
    written.add(`oauth:${namespace}`);

  // A legacy password session whose family names the account's own host.
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
  accounts.plcClient.getDocument = async () => ({});
  const legacy = await createLegacy({
    db,
    accounts,
    config: {
      jwtJwk: { ...privateKey.export({ format: "jwk" }), alg: "ES256K" },
      issuer: "https://entryway.example",
      serviceDid: "did:web:entryway.example",
    },
  });
  await legacy.setPassword(did, "a long enough password");
  await legacy.createAccountSession(did);
  const [family] = await db.list("legacy:sessions");
  assert.equal(family.value.pdsDid, "did:web:one.example");
  for (const namespace of ["passwords", "sessions", "refresh"])
    written.add(`legacy:${namespace}`);

  // A migration proof, already consumed, that names a destination host.
  await db.set("security:challenges", "challenge-1", {
    id: "challenge-1",
    purpose: "account-migrate",
    did,
    email: "one@example.test",
    hash: "00",
    expiresAt: Date.now() + 60_000,
    attempts: 1,
    version: 1,
    consumedAt: Date.now(),
    data: { pdsId: "three", operationId: "operation-1" },
  });
  await db.set("security:versions", did, 1);
  await db.set("security:limits", "request/one@example.test/1", 1);
  for (const namespace of ["challenges", "versions", "limits"])
    written.add(`security:${namespace}`);

  const invites = await createInvites({
    db,
    accounts,
    config: { inviteCodeRequired: true },
  });
  const { code } = await invites.createInviteCode({ useCount: 2 });
  await invites.reserveInvite(code, "invitee@example.test");
  written.add("entryway:invites").add("entryway:invite-reservations");

  const mail = createMailFeature({
    outbox: createMailOutbox(db),
    transport: { deliver: async () => assert.fail("nothing is delivered") },
  });
  await mail.queueProof({
    email: "one@example.test",
    token: "challenge-selector-0001.12345678",
    purpose: "account-migrate",
  });
  const [queued] = await db.read("mail_outbox");
  assert.notEqual(queued.purpose, "sign-in");
  return written;
}

test("ordinary sign-in, OAuth, session, security, invite and mail state does not block an unrelated host", async (t) => {
  const f = await world(t);
  const written = await ordinaryState(f);
  // The rows exist, so the test cannot pass by having written nothing.
  const present = new Set(
    (await f.db.read("key_value_state")).map(({ namespace }) => namespace),
  );
  for (const namespace of written) assert.ok(present.has(namespace), namespace);
  assert.equal((await f.db.read("mail_outbox")).length, 1);
  await f.guard("three");
  // The account's own host is still refused as referenced, not as unmapped.
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("every host-free namespace is skipped without being read", async (t) => {
  const { db, accepted, run } = await world(t);
  const names = [
    ...Object.keys(hostFreeState.exact),
    ...Object.keys(hostFreeState.prefixes).map((prefix) => `${prefix}sample`),
  ];
  for (const name of names) {
    await t.test(name, async () => {
      await accepted(async () => {
        await db.set(name, "arbitrary", {
          nested: [1, { pdsId: "three", url: "https://three.example" }],
          opaque: true,
        });
        // Not even JSON: a skipped row is never parsed.
        await run(
          sql`INSERT INTO key_value_state (namespace, key, value) VALUES (${name}, 'broken', '{')`,
        );
      });
    });
  }
});

test("state outside the host-free list stays unmapped", async (t) => {
  const { db, rolledBack, run } = await world(t);
  const verdict = (name, change) =>
    t.test(name, () => rolledBack(change, UNMAPPED));
  await verdict("a row in a namespace that is on no list", () =>
    db.set("unclassified-workflow", "entry", { opaque: true }),
  );
  // Near misses of the exact names and the two prefixes; `constructor` is an
  // inherited object property, not a listed name.
  for (const namespace of [
    "constructor",
    "oauth",
    "legacy",
    "oauthx:tokens",
    "legacy-x:sessions",
    "security:unknown-member",
    "browsers",
  ])
    await verdict(`the near miss ${namespace}`, () =>
      db.set(namespace, "entry", {}),
    );
  await verdict("a signup intent", () =>
    db.set("registration:intents", "someone@example.test", { pdsId: "one" }),
  );
  for (const namespace of [
    "migration:history",
    "migration:operations",
    "migration:snapshots",
  ])
    await verdict(`a row of ${namespace}`, () =>
      db.set(namespace, "entry", { phase: "complete" }),
    );
  await verdict("a pending deletion", () =>
    db.set(
      "security:deletion-authorizations",
      "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      {
        operationId: "operation-1",
      },
    ),
  );
  await verdict("a row of an undecoded product table", () =>
    db.insert("active_did_transfers", {
      did: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb",
      operation_id: "operation-1",
      transfer_kind: "arrival",
    }),
  );
  await verdict("an operation of an unknown kind", () =>
    run(sql`UPDATE authority_operations SET kind = 'no-such-kind'`),
  );
  for (const namespace of [
    "operations",
    "registration:host-references",
    "custody:refresh-pending",
  ])
    await verdict(`a ${namespace} row that names no operation`, () =>
      db.set(namespace, "entry", { id: "entry" }),
    );
});

test("a legacy session family that names the candidate's service DID is not a reference", async (t) => {
  const f = await world(t);
  await ordinaryState(f);
  const [family] = await f.db.list("legacy:sessions");
  // A copied value only: no account is placed on host `three`.
  await f.db.set("legacy:sessions", family.key, {
    ...family.value,
    pdsDid: "did:web:three.example",
  });
  await f.guard("three");
  // The same row says nothing about the host that really serves the account.
  await assert.rejects(f.guard("one"), EXISTS);
});

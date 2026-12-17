import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { canonicalJson } from "../../dist/src/plc/canonical.js";
import {
  EXISTS,
  OTHER_ACCOUNT,
  STATUS_CHANGE,
  UNMAPPED,
  historyEventOf,
  observationNamed,
  observationNaming,
  observedWithInventory,
  otherHost,
  publishedAlike,
  refusedThen,
  signedFor,
  world,
} from "../support/pds-reference-proof-fixture.mjs";

const ACCOUNT_DELETION = "com.atproto.admin.deleteAccount";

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
      kind: "unregistered-kind",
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

const UPDATE_ACCOUNT_HANDLE = "com.atproto.admin.updateAccountHandle";

/**
 * Run one account action that observes custody, through the product code. As
 * `performed`, and every custody row that names the operation, each with a way
 * to alter it. `observations` are in the order the writer made them, each as
 * its row and parsed value, `events` their observed events, `record` the
 * custody record the last observation ends with.
 */
async function observed(db, action) {
  const left = await performed(db, action);
  const { operation, alter } = left;
  const id = operation.id;
  const of = async (table, names) => (await db.read(table)).filter(names);
  const history = await of("custody_history", (row) => row.operation_id === id);
  const observations = (
    await of(
      "custody_observations",
      (row) => JSON.parse(row.value).operationId === id,
    )
  )
    .map((row) => ({ row, value: JSON.parse(row.value) }))
    // As the writer made them, whatever order the dialect returns rows in.
    .sort((a, b) =>
      a.value.at === b.value.at
        ? a.value.entries.length - b.value.entries.length
        : a.value.at.localeCompare(b.value.at),
    );
  const attempts = await of(
    "external_operation_attempts",
    (row) => row.operation_id === id,
  );
  const did = observations[0].row.did;
  const last = observations.at(-1).value;
  const [record] = await of(
    "custody_operations",
    (row) => row.did === did && row.cid === last.entries.at(-1).cid,
  );
  const changed = (text, change) => JSON.stringify(change(JSON.parse(text)));
  return {
    ...left,
    id,
    did,
    attempts,
    observations,
    record,
    signed: history.find((row) => row.kind === "signed"),
    events: history.filter((row) => row.kind === "observed"),
    publication: attempts.find((row) => row.step === "publish-handle"),
    call: attempts.find((row) => row.step === UPDATE_ACCOUNT_HANDLE),
    alter: {
      ...alter,
      attempt: (row, changes) =>
        db.update("external_operation_attempts", changes, sql`id = ${row.id}`),
      event: (event, changes) =>
        db.update("custody_history", changes, sql`id = ${event.id}`),
      removeEvent: (event) =>
        db.remove("custody_history", sql`id = ${event.id}`),
      observation: (row, change) =>
        db.update(
          "custody_observations",
          { value: changed(row.value, change) },
          sql`id = ${row.id}`,
        ),
      record: (change) =>
        db.update(
          "custody_operations",
          { operation: changed(record.operation, change) },
          sql`did = ${did} AND cid = ${record.cid}`,
        ),
      inventory: async (change) => {
        const [row] = await of(
          "migration_custody_inventory",
          (item) => item.did === did,
        );
        await db.update(
          "migration_custody_inventory",
          { value: changed(row.value, change) },
          sql`did = ${did}`,
        );
      },
      removeInventory: () =>
        db.remove("migration_custody_inventory", sql`did = ${did}`),
    },
  };
}

/**
 * Every way a completed handle change can differ from what its writer leaves.
 * Alone, each keeps the authority unmapped.
 */
function handleAlterations({ db, signups }, change) {
  const { id, did, alter, publication, call, signed, events } = change;
  const copy = (attempt, changes) =>
    db.insert("external_operation_attempts", {
      ...attempt,
      id: `extra-${attempt.id}`,
      ...changes,
    });
  const journalOf = (account) =>
    db.set("operations", `handle:${account}`, {
      ...change.journal.value,
      id: `handle:${account}`,
      did: account,
    });
  const alike = (changeOf) => publishedAlike(db, did, signed.cid, changeOf);
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "the publication went to a host's address": () =>
      alter.attempt(publication, { target: "https://three.example/" }),
    "the publication's target is not a URL": () =>
      alter.attempt(publication, { target: "plc.example" }),
    "the publication went to a host's hostname on another port": () =>
      alter.attempt(publication, { target: "http://one.example:2582" }),
    "the publication went to a host's hostname with a query": () =>
      alter.attempt(publication, { target: "https://one.example/?x=1" }),
    "the publication went to a host's hostname with credentials": () =>
      alter.attempt(publication, { target: "https://user@one.example" }),
    "the publication went to a host's hostname with a trailing dot": () =>
      alter.attempt(publication, { target: "https://one.example./" }),
    "the publication went to the hostname of a host's internal address":
      async () => {
        await db.update(
          "pds_host_revisions",
          { internal_url: "https://three-internal.example/" },
          sql`host_id = 'three'`,
        );
        await alter.attempt(publication, {
          target: "https://three-internal.example",
        });
      },
    "the publication is of another method": () =>
      alter.attempt(publication, { method: "plc.getDocument" }),
    "the publication is not acknowledged": () =>
      alter.attempt(publication, { state: "dispatched" }),
    "the administrator call is not acknowledged": () =>
      alter.attempt(call, { state: "dispatched" }),
    "the administrator call went to no host": () =>
      alter.attempt(call, { target: "https://nowhere.example/" }),
    "an attempt is of another step": () =>
      copy(call, {
        step: "create-account",
        method: "com.atproto.server.createAccount",
      }),
    "a second administrator call went to another host": () =>
      copy(call, { target: "https://two.example/" }),
    "the signed update was published by no attempt": () =>
      db.remove("external_operation_attempts", sql`id = ${publication.id}`),
    "a second signed event claims the operation": () =>
      db.insert("custody_history", { ...signed, id: "second-signed-event" }),
    "the signed event has other provenance": () =>
      alter.event(signed, { provenance: "synthetic-fixture" }),
    "the signed event names a supporting observation": async () =>
      alter.event(signed, {
        supporting_observation_id: (await db.read("custody_observations")).find(
          (row) =>
            JSON.parse(row.value).operationId === signups.one.operationId,
        ).id,
      }),
    "the signed event is about another account": () =>
      alter.event(signed, { did: OTHER_ACCOUNT }),
    "the signed event is removed": () => alter.removeEvent(signed),
    "the signed update names another host": () => alike(otherHost),
    "the signed update changes the rotation keys": () =>
      alike((facts) => ({
        ...facts,
        rotationKeys: facts.rotationKeys.slice(1),
      })),
    "the signed update changes a verification method": () =>
      alike((facts) => ({ ...facts, verificationMethods: {} })),
    "the signed update's prev names no custody record of the account": () =>
      alter.record((facts) => ({
        ...facts,
        prev: `bafyreienocustodyrecordoftheaccount${"q".repeat(25)}`,
      })),
    "the signed update's prev is null": () =>
      alter.record((facts) => ({ ...facts, prev: null })),
    "the signed update's prev is its own CID": () =>
      alike((facts) => ({ ...otherHost(facts), prev: signed.cid })),
    "an event is neither the signed update nor an observation's": () =>
      db.insert("custody_history", {
        ...events[0],
        id: "loose-event",
        kind: "nullified",
        provenance: "directory-asserted-nullification",
        supporting_observation_id: null,
      }),
    "the journal is not complete": () =>
      alter.journal({ phase: "pds-pending" }),
    "the journal has a field its writer does not set": () =>
      alter.journal({ status: "active" }),
    "the journal is of another kind": () => alter.journal({ kind: "status" }),
    "the journal is of another account": async () => {
      await db.delete("operations", change.journal.key);
      await journalOf(OTHER_ACCOUNT);
    },
    "a second journal row names the operation": () => journalOf(OTHER_ACCOUNT),
    "a pending-refresh row has another shape": () =>
      db.set("custody:refresh-pending", did, {
        error: "SomethingElse",
        operationId: id,
      }),
    "a pending-refresh row of another account names the operation": () =>
      db.set("custody:refresh-pending", OTHER_ACCOUNT, {
        error: "CustodyEvidenceUnavailable",
        operationId: id,
      }),
    "a host-reference row names the operation": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: id,
      }),
    "a consistent observation of another account names the operation": () =>
      observationNaming(db, signups.two.did, id),
  };
}

/**
 * Every way the custody evidence an operation holds can differ from what its
 * writer leaves. Alone, each keeps the authority unmapped. The last
 * observation of the operation is the one altered.
 */
function custodyAlterations({ db, signups }, change) {
  const { did, alter, observations, events } = change;
  const signup = signups.one.did === did ? signups.one : signups.two;
  const last = observations.at(-1).row;
  const own = events.filter(
    (event) => event.supporting_observation_id === last.id,
  );
  const value = (changeOf) => alter.observation(last, changeOf);
  const { entries } = observations.at(-1).value;
  return {
    "an entry of an observation has no custody record": () =>
      db.remove(
        "custody_operations",
        sql`did = ${did} AND cid = ${entries.at(-1).cid}`,
      ),
    "an entry of an observation names a CID that is no custody record":
      async () => {
        // The shape of a CID, so the observation stays valid evidence.
        const cid = `bafyreientrythatisnocustodyrecord${"a".repeat(26)}`;
        await alter.event(
          own.find((event) => event.cid === entries[0].cid),
          {
            cid,
          },
        );
        await value((held) => ({
          ...held,
          entries: held.entries.map((entry, index) =>
            index ? entry : { ...entry, cid },
          ),
          snapshot: {
            ...held.snapshot,
            chain: [cid, ...held.snapshot.chain.slice(1)],
          },
        }));
      },
    "an observed event names a CID that is no entry": () =>
      alter.event(
        own.find((event) => event.cid === entries.at(-1).cid),
        {
          cid: `bafyreieeventthatisnoentryoftheobservation${"a".repeat(17)}`,
        },
      ),
    "an entry's stored operation differs from the entry": () =>
      alter.record((facts) => ({
        ...facts,
        alsoKnownAs: ["at://elsewhere.example"],
      })),
    "an observation is missing an observed event": () =>
      alter.removeEvent(own[0]),
    "an observation has an extra observed event": () =>
      db.insert("custody_history", { ...own[0], id: "extra-observed-event" }),
    "an observed event has other provenance": () =>
      alter.event(own[0], {
        provenance: "directory-asserted-nullification",
      }),
    "an observed event is of another kind": () =>
      alter.event(own[0], { kind: "nullified" }),
    "an observed event is about another account": () =>
      alter.event(own[0], { did: OTHER_ACCOUNT }),
    "the events of an observation name another operation than its value":
      async () => {
        for (const event of own)
          await alter.event(event, { operation_id: signup.operationId });
      },
    "the value of an observation names another operation than its events": () =>
      value((held) => ({ ...held, operationId: signup.operationId })),
    "an entry of an observation is nullified": () =>
      value((held) => ({
        ...held,
        entries: held.entries.map((entry, index) =>
          index ? entry : { ...entry, nullified: true },
        ),
        snapshot: {
          ...held.snapshot,
          chain: held.snapshot.chain.slice(1),
          nullified: [held.entries[0].cid],
        },
      })),
    "an observation holds a tombstone": () =>
      value((held) => ({
        ...held,
        snapshot: { ...held.snapshot, tombstone: true },
      })),
    "an observation holds no entry": () =>
      value((held) => ({
        ...held,
        entries: [],
        snapshot: { ...held.snapshot, chain: [] },
      })),
    "the value of an observation names another id than its row": () =>
      value((held) => ({
        ...held,
        id: "another-observation",
        snapshot: { ...held.snapshot, eventId: "another-observation" },
      })),
    "the value of an observation names another account than its row": () =>
      value((held) => ({ ...held, did: OTHER_ACCOUNT })),
    "the value of an observation names another directory than its row": () =>
      value((held) => ({ ...held, directory: "https://elsewhere.example" })),
    "the account has an observation and no inventory row": () =>
      alter.removeInventory(),
    "an inventory's snapshot differs from the observation it names": () =>
      alter.inventory((held) => ({
        ...held,
        observation: { ...held.observation, at: "2020-01-01T00:00:00.000Z" },
      })),
    "the inventory names an observation with a shorter chain than the account's longest":
      async () => {
        const signupObservation = (await db.read("custody_observations")).find(
          (row) =>
            row.did === did &&
            JSON.parse(row.value).operationId === signup.operationId,
        );
        await alter.inventory((held) => ({
          ...held,
          observation: JSON.parse(signupObservation.value).snapshot,
        }));
      },
  };
}

/** Every way a completed custody refresh can differ from what its writer leaves. */
function refreshAlterations({ db, signups }, refresh) {
  const { id, did, alter, events, observations } = refresh;
  return {
    "the operation is not complete": () =>
      alter.operation({ state: "running" }),
    "the operation is pending": () => alter.operation({ pending: true }),
    "a custody refresh has an attempt": async () =>
      db.insert("external_operation_attempts", {
        ...(await db.read("external_operation_attempts"))[0],
        id: "refresh-attempt",
        operation_id: id,
      }),
    "a custody refresh has a signed custody event": async () =>
      db.insert("custody_history", {
        ...(await db.read("custody_history")).find(
          (row) => row.kind === "signed" && row.did === did,
        ),
        id: "refresh-signed-event",
        operation_id: id,
      }),
    "a custody refresh has an observed event of no observation": () =>
      db.insert("custody_history", {
        ...events[0],
        id: "loose-observed-event",
        supporting_observation_id: null,
      }),
    "a custody refresh has no observation": async () => {
      for (const event of events) await alter.removeEvent(event);
      await db.remove(
        "custody_observations",
        sql`id = ${observations[0].row.id}`,
      );
    },
    "a custody refresh has a journal row": async () => {
      const [journal] = (await db.list("operations")).filter(
        ({ key }) => key === `handle:${did}`,
      );
      await db.set("operations", journal.key, {
        ...journal.value,
        authorityOperationId: id,
      });
    },
    "a custody refresh has a host-reference row": async () =>
      db.set("registration:host-references", OTHER_ACCOUNT, {
        ...(await db.get("registration:host-references", did)),
        did: OTHER_ACCOUNT,
        operationId: id,
      }),
    "a pending-refresh row names the refresh": () =>
      db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId: id,
      }),
    "a consistent observation of another account names the operation": () =>
      observationNaming(db, signups.two.did, id),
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
 * Two worlds as the product leaves them, each with every alteration of one
 * operation: after a handle change of host `one`'s account, and after a custody
 * refresh of that account after the change.
 *
 * The change's own rows are altered in the first: the refresh observed the
 * signed update again and would refuse an altered one first. Its observations
 * are altered in the second: there the account's inventory names the later
 * observation, so an altered one is not refused by the inventory first.
 */
async function alterationWorlds(t) {
  const change = (f) =>
    observed(f.db, () =>
      f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
    );
  const changed = await world(t);
  const first = await change(changed);
  const refreshed = await world(t);
  const second = await change(refreshed);
  const refresh = await observed(refreshed.db, () =>
    refreshed.accounts.refreshCustodyObservation(refreshed.signups.one.did),
  );
  return [
    [
      changed,
      "handle change",
      Object.entries(handleAlterations(changed, first)),
    ],
    [
      refreshed,
      "handle change",
      Object.entries(custodyAlterations(refreshed, second)),
    ],
    [
      refreshed,
      "custody refresh",
      [
        ...Object.entries(refreshAlterations(refreshed, refresh)),
        ...Object.entries(custodyAlterations(refreshed, refresh)),
      ],
    ],
  ];
}

test("a handle change no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // Two acknowledged calls, to the directory and to the host, a signed update
  // and two observations; the second holds both entries of the directory's log.
  assert.equal(change.operation.kind, "handle");
  assert.deepEqual(
    new Map(change.attempts.map(({ step, target }) => [step, target])),
    new Map([
      ["publish-handle", "https://plc.example"],
      [UPDATE_ACCOUNT_HANDLE, "https://one.example/"],
    ]),
  );
  assert.deepEqual(
    change.observations.map(({ value }) => value.entries.length),
    [1, 2],
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("two handle changes of one account are both accepted although only the later one has a journal", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const first = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  await f.accounts.updateHandle(did, "renamed-again.example");
  // The journal is one row per account and kind: the later change took it over.
  const journals = (await f.db.list("operations")).filter(
    ({ key }) => key === `handle:${did}`,
  );
  assert.deepEqual(
    journals.map(({ value }) => [
      value.handle,
      value.authorityOperationId !== first.operation.id,
    ]),
    [["renamed-again.example", true]],
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("an operator's custody refresh no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const refresh = await observed(f.db, () =>
    f.accounts.refreshCustodyObservation(f.signups.two.did),
  );
  // One observation of the directory's log, and nothing beside the operation row.
  assert.equal(refresh.operation.kind, "custody-observe");
  assert.equal(refresh.observations.length, 1);
  assert.equal(refresh.attempts.length, 0);
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

/** A departure the account's holder asked Entryway to sign: every key is
 * replaced and the service leaves for a host Entryway does not manage. */
async function departureRequest(f, did) {
  const { rotationKeys } = await f.accounts.plcClient.getLastOp(did);
  const [rotation, repository] = await Promise.all(
    Array.from({ length: 2 }, () => Secp256k1Keypair.create()),
  );
  assert.ok(rotationKeys.every((key) => key !== rotation.did()));
  return {
    rotationKeys: [rotation.did()],
    verificationMethods: { atproto: repository.did() },
    services: {
      atproto_pds: {
        type: "AtprotoPersonalDataServer",
        endpoint: "https://outside.example",
      },
    },
  };
}

test("a signature for an account's holder no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const [one, two] = [f.signups.one.did, f.signups.two.did];
  const added = await Secp256k1Keypair.create();
  const { rotationKeys } = await f.accounts.plcClient.getLastOp(two);
  const departure = await signedFor(f, one, await departureRequest(f, one));
  // A recovery key added: the authority is kept and one key is appended.
  const addition = await signedFor(f, two, {
    rotationKeys: [...rotationKeys, added.did()],
  });
  for (const release of [departure, addition]) {
    // The custody observed before the signature, then one signed update.
    assert.equal(release.operation.kind, "plc-sign");
    assert.equal(release.operation.state, "complete");
    assert.equal(release.operation.pending, false);
    assert.equal(release.observations.length, 1);
    assert.equal(release.events.length, 1);
    assert.equal(release.signed.kind, "signed");
  }
  await f.guard("three");
  await f.proof("three");
  // The account is still placed on its host: a signature moved nothing.
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a signature refused after the custody was observed no longer blocks an unrelated host", async (t) => {
  const f = await world(t);
  const wrongToken = await signedFor(
    f,
    f.signups.two.did,
    await departureRequest(f, f.signups.two.did),
    { refused: "invalid-token" },
  );
  assert.equal(wrongToken.operation.kind, "plc-sign");
  assert.equal(wrongToken.operation.state, "complete");
  assert.equal(wrongToken.operation.pending, false);
  assert.equal(wrongToken.operation.phase, "admitted");
  assert.equal(wrongToken.observations.length, 1);
  assert.equal(wrongToken.signed, undefined);
  const invalidOp = await signedFor(
    f,
    f.signups.two.did,
    { rotationKeys: [] },
    { refused: "invalid-operation" },
  );
  assert.equal(invalidOp.operation.kind, "plc-sign");
  assert.equal(invalidOp.operation.state, "complete");
  assert.equal(invalidOp.operation.pending, false);
  assert.equal(invalidOp.operation.phase, "admitted");
  assert.equal(invalidOp.observations.length, 1);
  assert.equal(invalidOp.signed, undefined);
  // Also verify a refusal with a persisted `last_error_code` (e.g. a DomainError
  // thrown after `observeCustody`) is decoded cleanly at `phase: "admitted"`.
  await f.db.update(
    "authority_operations",
    { last_error_code: "InvalidToken" },
    sql`id = ${wrongToken.operation.id}`,
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
});

test("an unpublished signature followed by another signature, a handle change, or a managed move does not block an unrelated host", async (t) => {
  await t.test("followed by another unpublished signature", async (st) => {
    const f = await world(st);
    const { did } = f.signups.one;
    const added = await Secp256k1Keypair.create();
    const { rotationKeys } = await f.accounts.plcClient.getLastOp(did);
    await signedFor(f, did, await departureRequest(f, did));
    await signedFor(f, did, {
      rotationKeys: [...rotationKeys, added.did()],
    });
    await f.guard("three");
    await f.proof("three");
    await assert.rejects(f.guard("one"), EXISTS);
  });
  await t.test("followed by a handle change", async (st) => {
    const f = await world(st);
    const { did } = f.signups.one;
    await signedFor(f, did, await departureRequest(f, did));
    await f.accounts.updateHandle(did, "renamed-after-sign.example");
    await f.guard("three");
    await f.proof("three");
    await assert.rejects(f.guard("one"), EXISTS);
  });
  await t.test("followed by a managed move", async (st) => {
    const f = await world(st, { moves: {} });
    const { did } = f.signups.one;
    await signedFor(f, did, await departureRequest(f, did));
    await f.moveOwned("one", "two");
    await f.guard("three");
    await f.proof("three");
    await assert.rejects(f.guard("one"), EXISTS);
    await assert.rejects(f.guard("two"), EXISTS);
  });
});

test("a signature after a PLC recovery nullifies a longer branch is decoded and shortens the surviving chain cleanly", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const first = await observed(f.db, () =>
    f.accounts.updateHandle(did, "branch-one.example"),
  );
  const second = await observed(f.db, () =>
    f.accounts.updateHandle(did, "branch-two.example"),
  );
  const priorLog = await f.accounts.plcClient.getAuditableLog(did);
  assert.equal(priorLog.length, 3);
  const [genesisEntry, firstEntry, secondEntry] = priorLog;
  // Higher-priority offline recovery key nullifies the two handle updates and
  // publishes a single replacement on top of genesis (chain length 2 < 3).
  const recoveredOp = await plc.updateHandleOp(
    genesisEntry.operation,
    f.offline,
    "recovered-user.example",
  );
  const recoveredCid = String(await cidForCbor(recoveredOp));
  const recoveredLog = [
    genesisEntry,
    { ...firstEntry, nullified: true },
    { ...secondEntry, nullified: true },
    {
      did,
      operation: recoveredOp,
      cid: recoveredCid,
      nullified: false,
      createdAt: new Date().toISOString(),
    },
  ];
  const baseAuditLog = f.accounts.plcClient.getAuditableLog;
  f.accounts.plcClient.getAuditableLog = async (target) =>
    target === did ? recoveredLog : baseAuditLog(target);
  const baseLastOp = f.accounts.plcClient.getLastOp;
  f.accounts.plcClient.getLastOp = async (target) =>
    target === did ? recoveredOp : baseLastOp(target);
  const release = await signedFor(f, did, await departureRequest(f, did));
  assert.equal(release.observations.length, 1);
  const preSign = JSON.parse(release.observations[0].value);
  assert.equal(preSign.snapshot.chain.length, 2);
  assert.equal(preSign.snapshot.nullified.length, 2);
  assert.equal(release.nullifiedEvents.length, 2);
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  // Reverting the inventory to the superseded longer-chain observation fails closed.
  const staleSnapshot = second.observations.at(-1).value.snapshot;
  assert.equal(staleSnapshot.chain.length, 3);
  assert.ok(first.observations.length >= 1);
  await f.rolledBack(async () => {
    const [inv] = (await f.db.read("migration_custody_inventory")).filter(
      (row) => row.did === did,
    );
    await f.db.update(
      "migration_custody_inventory",
      {
        value: JSON.stringify({
          ...JSON.parse(inv.value),
          observation: staleSnapshot,
        }),
      },
      sql`did = ${did}`,
    );
  }, UNMAPPED);
});

test("a signature altered in any piece is unmapped beside a valid signup", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const release = await signedFor(f, did, await departureRequest(f, did));
  const { id } = release.operation;
  const { record, signed } = release;
  const [observation] = release.observations;
  const [event] = release.events;
  const [attempt] = await f.db.read("external_operation_attempts");
  const extraChange = await observed(f.db, () =>
    f.accounts.updateHandle(did, "later-handle.example"),
  );
  await t.test("unaltered", () => f.accepted(() => {}));
  for (const [piece, alter] of Object.entries({
    "the operation is not complete": () =>
      f.db.update(
        "authority_operations",
        { state: "running" },
        sql`id = ${id}`,
      ),
    "the operation is pending": () =>
      f.db.update("authority_operations", { pending: true }, sql`id = ${id}`),
    "the signed event is not Entryway's": () =>
      f.db.update(
        "custody_history",
        { provenance: "directory-observed-publication" },
        sql`id = ${signed.id}`,
      ),
    "the signed event names an observation": () =>
      f.db.update(
        "custody_history",
        { supporting_observation_id: observation.id },
        sql`id = ${signed.id}`,
      ),
    "the signed update has no stored record": () =>
      f.db.remove(
        "custody_operations",
        sql`did = ${did} AND cid = ${signed.cid}`,
      ),
    "the signed update is a tombstone": () =>
      f.db.update(
        "custody_operations",
        {
          operation: JSON.stringify({
            type: "plc_tombstone",
            prev: JSON.parse(record.operation).prev,
          }),
        },
        sql`did = ${did} AND cid = ${signed.cid}`,
      ),
    "the signed update is malformed": () =>
      f.db.update(
        "custody_operations",
        {
          operation: JSON.stringify({
            type: "plc_operation",
            prev: JSON.parse(record.operation).prev,
          }),
        },
        sql`did = ${did} AND cid = ${signed.cid}`,
      ),
    "the signed update follows a record the account never had": () =>
      f.db.update(
        "custody_operations",
        {
          operation: JSON.stringify({
            ...JSON.parse(record.operation),
            prev: OTHER_ACCOUNT,
          }),
        },
        sql`did = ${did} AND cid = ${signed.cid}`,
      ),
    "the signed update follows a record outside the pre-sign observation": () =>
      f.db.update(
        "custody_operations",
        {
          operation: JSON.stringify({
            ...JSON.parse(record.operation),
            prev: extraChange.signed.cid,
          }),
        },
        sql`did = ${did} AND cid = ${signed.cid}`,
      ),
    "a second observation belongs to the signature": async () => {
      const parsed = JSON.parse(observation.value);
      const secondId = randomUUID();
      await f.db.insert("custody_observations", {
        ...observation,
        id: secondId,
        value: canonicalJson({
          ...parsed,
          id: secondId,
          snapshot: { ...parsed.snapshot, eventId: secondId },
        }),
      });
      await f.db.insert("custody_history", {
        ...event,
        id: `${secondId}:${event.cid}`,
        supporting_observation_id: secondId,
      });
    },
    "a second update is signed": () =>
      f.db.insert("custody_history", { ...signed, id: "second-release" }),
    "the observed event of the custody is gone": () =>
      f.db.remove("custody_history", sql`id = ${event.id}`),
    "a call was made": () =>
      f.db.insert("external_operation_attempts", {
        ...attempt,
        id: "signature-call",
        operation_id: id,
        step: "plc.sendOperation",
        method: "plc.sendOperation",
        target: "https://plc.example",
      }),
    "a journal names it": () =>
      f.db.set("operations", `plc-sign:${did}`, {
        id: `plc-sign:${did}`,
        did,
        kind: "plc-sign",
        phase: "complete",
        at: new Date(),
        authorityOperationId: id,
      }),
    "a pending refresh names it": () =>
      f.db.set("custody:refresh-pending", did, {
        error: "CustodyEvidenceUnavailable",
        operationId: id,
      }),
  }))
    await t.test(piece, () => f.rolledBack(alter, UNMAPPED));
});

test("a handle change, a status change and a custody refresh of one account do not block an unrelated host", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  await f.accounts.updateHandle(did, "renamed-user.example");
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.refreshCustodyObservation(did);
  assert.deepEqual(
    new Set((await f.db.read("authority_operations")).map((row) => row.kind)),
    new Set(["create", "handle", "status", "custody-observe"]),
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
});

test("a host that a handle change called is refused as a reference although no account is placed on it", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // No account is placed on `three`: only the call's target names it.
  const called = () =>
    change.alter.attempt(change.call, { target: "https://three.example/" });
  await t.test("the candidate is refused", () => f.rolledBack(called, EXISTS));
  // The proof reads the call before later evidence of the change.
  await t.test("before its journal is read", () =>
    refusedThen(
      f,
      f.proof,
      async () => {
        await called();
        await change.alter.journal({ phase: "pds-pending" });
      },
      EXISTS,
    ),
  );
  await t.test("before an unknown state row is read", () =>
    refusedThen(
      f,
      f.proof,
      async () => {
        await called();
        await f.db.set("unclassified-workflow", "entry", { opaque: true });
      },
      EXISTS,
    ),
  );
  // Nothing else of the handle change names a host.
  await t.test("and not once the call is gone", () =>
    f.accepted(async () => {
      await called();
      await f.db.remove(
        "external_operation_attempts",
        sql`id = ${change.call.id}`,
      );
    }),
  );
});

test("a handle change or custody refresh altered in any piece is unmapped beside a valid signup", async (t) => {
  for (const [f, kind, pieces] of await alterationWorlds(t)) {
    // Unaltered, the operation is accepted beside the two signups.
    await f.guard("three");
    for (const [piece, alter] of pieces)
      await t.test(`${kind}: ${piece}`, () => f.rolledBack(alter, UNMAPPED));
  }
});

test("a host reference is still answered first when an altered handle change or custody refresh would be unmapped", async (t) => {
  for (const [f, , pieces] of await alterationWorlds(t))
    // The proof alone: `one` is named by its signup's reservation, which is
    // compared before any operation without a reservation is read.
    for (const [piece, alter] of pieces)
      await t.test(piece, () => refusedThen(f, f.proof, alter, EXISTS, "one"));
});

test("the signup decoder is as strict as before: a signup whose own observation holds two entries is unmapped", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did, operationId } = f.signups.one;
  const change = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const signup = (await db.read("custody_observations")).find(
    (row) => JSON.parse(row.value).operationId === operationId,
  );
  const { row: later, value: published } = change.observations.at(-1);
  const update = published.entries.at(-1);
  const observedUpdate = change.events.find(
    (event) =>
      event.supporting_observation_id === later.id && event.cid === update.cid,
  );
  // The signup's observation holds the update too, with its custody record
  // and one observed event: everything the shared check reads is in place.
  await f.rolledBack(async () => {
    const value = JSON.parse(signup.value);
    await db.update(
      "custody_observations",
      {
        value: JSON.stringify({
          ...value,
          entries: [...value.entries, update],
          snapshot: { ...published.snapshot, eventId: signup.id, at: value.at },
        }),
      },
      sql`id = ${signup.id}`,
    );
    await db.insert("custody_history", {
      ...observedUpdate,
      id: `${signup.id}:${update.cid}`,
      supporting_observation_id: signup.id,
      operation_id: operationId,
    });
  }, UNMAPPED);
  // The handle change beside it is read.
  await f.guard("three");
});

test("a handle change that did only part of the work is still read", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const { plcClient } = f.accounts;
  // The directory was observed, then its head could not be read to sign.
  const lastOp = plcClient.getLastOp;
  plcClient.getLastOp = async () => {
    throw new Error("directory unavailable");
  };
  await assert.rejects(
    f.accounts.updateHandle(did, "renamed-user.example"),
    /directory unavailable/,
  );
  plcClient.getLastOp = lastOp;
  assert.deepEqual(
    (await db.read("authority_operations"))
      .filter((row) => row.kind === "handle")
      .map((row) => [row.state, row.pending]),
    [["complete", false]],
  );
  await f.guard("three");
  // A complete change that has not told its host.
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  await f.accepted(() =>
    db.remove("external_operation_attempts", sql`id = ${change.call.id}`),
  );
  // One that only told its host, as a change resumed after an interruption does.
  const [operation] = await db.read("authority_operations");
  const resumed = (target) => async () => {
    await db.insert("authority_operations", {
      ...operation,
      id: "resumed-handle",
      kind: "handle",
    });
    await db.insert("external_operation_attempts", {
      ...(await db.read("external_operation_attempts"))[0],
      id: "resumed-call",
      operation_id: "resumed-handle",
      step: UPDATE_ACCOUNT_HANDLE,
      method: UPDATE_ACCOUNT_HANDLE,
      target,
    });
  };
  await f.accepted(resumed("https://one.example/"));
  await f.rolledBack(resumed("https://three.example/"), EXISTS);
});

test("a handle change whose second observation was unavailable is read with its pending refresh", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const { plcClient } = f.accounts;
  // The directory answered once, then was unavailable while the change went on.
  const auditLog = plcClient.getAuditableLog;
  let reads = 0;
  plcClient.getAuditableLog = async (id) => {
    if (++reads === 2) throw Object.assign(new Error("down"), { status: 503 });
    return auditLog(id);
  };
  const change = await performed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  plcClient.getAuditableLog = auditLog;
  assert.deepEqual(await db.get("custody:refresh-pending", did), {
    operationId: change.operation.id,
    error: "CustodyEvidenceUnavailable",
  });
  await f.guard("three");
  // The operator's refresh observes the account and clears the marker.
  await f.accounts.refreshCustodyObservation(did);
  assert.ok(!(await db.get("custody:refresh-pending", did)));
  await f.guard("three");
});

test("a handle change published to a directory that is no https origin is still read", async (t) => {
  const f = await world(t);
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(f.signups.one.did, "renamed-user.example"),
  );
  // The directory shares no hostname with a host, whatever its scheme, port,
  // path or query. The repository's own sandbox configures http://plc:2582.
  for (const target of ["http://plc:2582", "https://plc.example:8443/log?x=1"])
    await t.test(target, () =>
      f.accepted(() => change.alter.attempt(change.publication, { target })),
    );
});

test("a signed update must lead back to the genesis through its predecessor records", async (t) => {
  const f = await world(t);
  const { db } = f;
  const { did } = f.signups.one;
  const first = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const later = await observed(db, () =>
    f.accounts.updateHandle(did, "renamed-again.example"),
  );
  // Each update equals the other apart from prev and the handle, and both
  // name the candidate: only the records leading back to the genesis tell.
  await f.rolledBack(async () => {
    await publishedAlike(db, did, first.signed.cid, (facts) => ({
      ...otherHost(facts),
      prev: later.signed.cid,
    }));
    await publishedAlike(db, did, later.signed.cid, otherHost);
  }, UNMAPPED);
});

test("an inventory may name an older observation with an equally long chain", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const change = await observed(f.db, () =>
    f.accounts.updateHandle(did, "renamed-user.example"),
  );
  const refresh = await observed(f.db, () =>
    f.accounts.refreshCustodyObservation(did),
  );
  // A refresh that found nothing new observes the same chain again.
  const { snapshot } = change.observations.at(-1).value;
  assert.equal(
    refresh.observations[0].value.snapshot.chain.length,
    snapshot.chain.length,
  );
  // The inventory names the handle change's observation, not the refresh's.
  await f.accepted(() =>
    refresh.alter.inventory((held) => ({ ...held, observation: snapshot })),
  );
});

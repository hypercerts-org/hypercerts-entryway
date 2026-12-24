import assert from "node:assert/strict";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { fleetAdmin } from "../../dist/src/accounts/admin-audit.js";
import { assertNoPdsHostReferences } from "../../dist/src/database/drizzle/pds-registry-enrollment-guard.js";
import { signupDecoder } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import { assertOperationsDecoded } from "../../dist/src/database/drizzle/pds-reference-proof.js";
import {
  assertAccountPlaced,
  custodyOperationDecoders,
} from "../../dist/src/database/drizzle/pds-custody-proof.js";
import { departureHold } from "../support/departure-fixture-rows.mjs";
import { createAccountDepartureSettlement } from "../../dist/src/database/drizzle/account-departure.js";
import { snapshotPdsRegistryVerifier } from "../../dist/src/pds/registry-targets.mjs";
import { validateAuditObservation } from "../../dist/src/plc/observations.js";
import { createPdsRetention } from "../../dist/src/database/drizzle/pds-retention.js";
import {
  ELSEWHERE,
  EXISTS,
  NOBODY,
  OTHER_ACCOUNT,
  OTHER_KEY,
  STATUS_CHANGE,
  UNMAPPED,
  historyEventOf,
  hosts,
  moveDecoder,
  moved,
  movedFacts,
  observationNaming,
  observedWithInventory,
  otherHost,
  publishedAlike,
  refusedMove,
  refusedThen,
  resigned,
  signedFor,
  world,
} from "../support/pds-reference-proof-fixture.mjs";

/** The enrollment guard for `host`, counting only references of `kinds`, in a transaction. */
const transactNoReferences = (f, host, kinds) =>
  f.db.transact(() => assertNoPdsHostReferences(f.db, host, new Set(kinds)));

/**
 * With a historical receipt on the returned account, unrelated host `three`
 * passes, `one` is retention only and `two` refuses as placement.
 */
async function assertReceiptOutlivesReturn(f) {
  await f.guard("three");
  await f.proof("three");
  await transactNoReferences(f, "one", ["placement"]);
  await assert.rejects(
    transactNoReferences(f, "one", ["placement", "retention"]),
    EXISTS,
  );
  await assert.rejects(transactNoReferences(f, "two", ["placement"]), EXISTS);
}

/** An unrelated host `three` passes, while `one` and `two` are refused. */
async function assertOnlyThreeIsFree(f) {
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
}

// A move that ended without moving the account: refused at admission, or
// abandoned before it started.

/** The journal rows of an account's moves. */
const movesOf = async (db, did) =>
  (await db.list("migration:history")).filter(({ value }) => value.did === did);

/**
 * Stops a move the moment its destination answered its probe, as a failure
 * between that answer and the next step would. The move's call refuses, and
 * nothing but the probe ran.
 */
async function stoppedAfterProbe(f, move) {
  const client = f.accounts.plcClient;
  const getLastOp = client.getLastOp;
  client.getLastOp = async () => {
    throw new Error("failure after the probe");
  };
  try {
    await assert.rejects(move(), /failure after the probe/);
  } finally {
    client.getLastOp = getLastOp;
  }
}

/**
 * A world where the owner's move of the account of `from` to `to` was refused
 * at admission: the destination was draining.
 */
async function refusedWorld(t, from, to) {
  const f = await world(t, { moves: {} });
  await f.seeded.lifecycle.transition(to, "drain", 1, 1, `drain-${to}`);
  await assert.rejects(f.moveOwned(from, to), {
    error: "PdsLifecycleIneligible",
  });
  assert.equal((await movesOf(f.db, f.signups[from].did)).length, 1);
  return { ...f, ...(await movedFacts(f.db, f.signups[from].did)) };
}

/**
 * A world where the owner's move of the account of `from` to `to` stopped
 * after its acknowledged probe and was then abandoned. The custody observation
 * the move recorded before it would have reserved a key stays, and so does the
 * trace of its failure.
 */
async function abandonedWorld(t, from, to) {
  const f = await world(t, { moves: {} });
  const { did } = f.signups[from];
  await stoppedAfterProbe(f, () => f.moveOwned(from, to));
  const { history } = await movedFacts(f.db, did);
  assert.equal(await f.migration.abandonUnstarted(history.key), "abandoned");
  const facts = await movedFacts(f.db, did);
  assert.equal(facts.history.value.abandoned, true);
  assert.equal(typeof facts.history.value.lastErrorMessage, "string");
  const recorded = (await f.db.read("custody_observations")).filter(
    (row) =>
      row.did === did &&
      JSON.parse(row.value).operationId === facts.operationId,
  );
  assert.equal(recorded.length, 1);
  return { ...f, ...facts };
}

/**
 * The dead end: the owner's move of `one`'s account to `two` is refused after
 * its admission. The destination is drained the moment the move reserved it
 * (`reserve`) or the moment it answered the move's probe (`probe`). The move
 * is left unfinished, its reservation refused.
 */
async function deadEnd(t, when) {
  const f = await world(t, {
    moves: {
      afterProbe: async (id) => {
        if (when === "probe" && id === "two")
          await f.seeded.lifecycle.transition("two", "drain", 1, 1, "probe");
      },
    },
  });
  const placement = f.accounts.placement;
  const reserve = placement.reserve;
  placement.reserve = async (...args) => {
    const saved = await reserve(...args);
    if (when === "reserve")
      await f.seeded.lifecycle.transition("two", "drain", 1, 1, "reserve");
    return saved;
  };
  try {
    await assert.rejects(f.moveOwned("one", "two"), {
      error: "PdsLifecycleIneligible",
    });
  } finally {
    placement.reserve = reserve;
  }
  const facts = await movedFacts(f.db, f.signups.one.did);
  const reservation = (await f.db.read("pds_placement_reservations")).find(
    (row) => row.operation_id === facts.operationId,
  );
  assert.equal(reservation.state, "refused");
  assert.notEqual(facts.history.value.phase, "refused");
  return { ...f, ...facts };
}

/**
 * Every reference the real decoders name, by operation, as `kind host`. The
 * candidate is one that no host reference names.
 */
async function referencesOf(f) {
  const named = {};
  const through = (decoder, phase) => {
    const reading = { ...decoder };
    reading[phase] = (group, context) => {
      const references = decoder[phase](group, context);
      named[group.id] = references.map(
        ({ kind, hostId }) => `${kind} ${hostId}`,
      );
      return references;
    };
    return reading;
  };
  const registry = {
    byKind: new Map([
      ["create", through(signupDecoder, "placement")],
      ["managed-migration", through(moveDecoder, "placement")],
    ]),
    unreservedByKind: new Map([
      ["managed-migration", through(refusedMove, "references")],
    ]),
    undecoded: signupDecoder,
  };
  await f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
  return named;
}

/**
 * The journal rows of a move that is still its account's latest: its row in
 * `migration:history` and the account's row in `migration:operations`. A
 * change is made to both, so that they still agree.
 */
function latestJournal(db, { did, history }) {
  const write = (edit) => async () => {
    for (const [namespace, key] of [
      ["migration:history", history.key],
      ["migration:operations", `migrate:${did}`],
    ])
      await db.set(namespace, key, edit(await db.get(namespace, key)));
  };
  return {
    set: (field, value) => write((row) => ({ ...row, [field]: value })),
    without: (field) =>
      write((row) =>
        Object.fromEntries(
          Object.entries(row).filter(([key]) => key !== field),
        ),
      ),
  };
}

/** A custody event of the other account's signup, copied under a move. */
async function copiedEvent(f, operationId, kind, changes) {
  await f.db.insert("custody_history", {
    ...(await historyEventOf(f.db, f.signups.two.operationId, kind)),
    operation_id: operationId,
    ...changes,
  });
}

/**
 * The alterations of the journal of a move that ended without moving the
 * account, both shapes alike: which account and operation it is about, the
 * source and the destination it names, and the account's row that repeats it.
 * `other` is a third host.
 */
function endedJournalAlterations(f, facts, other) {
  const { db, signups } = f;
  const { did, history, operationId } = facts;
  const { set, without } = latestJournal(db, facts);
  const { value } = history;
  const alterations = {
    "the history row is missing": () =>
      db.delete("migration:history", history.key),
    "a second history row names the operation": () =>
      db.set("migration:history", "second-move", {
        ...value,
        id: "second-move",
      }),
    "the journal names another operation": set(
      "authorityOperationId",
      "another-operation",
    ),
    "the journal's id is not its row's key": set("id", "another-id"),
    "the journal names an account that does not exist": set(
      "did",
      OTHER_ACCOUNT,
    ),
    "the journal names another account": set("did", signups.two.did),
    "the journal names another source host": set("sourcePdsId", other),
    "the journal names another source revision": set("sourcePdsRevision", 2),
    "the journal's source URL is not the revision's": set(
      "sourcePdsUrl",
      ELSEWHERE,
    ),
    "the journal's source service DID is not the revision's": set(
      "sourcePdsDid",
      "did:web:elsewhere.example",
    ),
    "the journal's endpoint names another host": set(
      "targetPlcEndpoint",
      `https://${other}.example`,
    ),
    "the journal holds a key nobody names": set("unknownField", 1),
    "the journal's handle is not a string": set("handle", 1),
    "the journal's original status is not a string": set("originalStatus", 1),
    "the authorization day is no date": set("authorizedAt", "yesterday"),
    "the authorization names no drain": set("authorization", {
      kind: "host-drain",
    }),
    "the authorization's drain is not a string": set("authorization", {
      kind: "host-drain",
      drainId: 1,
    }),
    "the authorization is of another kind": set("authorization", {
      kind: "owner",
      drainId: "drain",
    }),
    "the authorization holds another key": set("authorization", {
      kind: "host-drain",
      drainId: "drain",
      scope: "all",
    }),
    "the authorization is no record": set("authorization", "host-drain"),
    "the operations row differs from the history row": () =>
      db.set("migration:operations", `migrate:${did}`, {
        ...value,
        handle: "another-handle.example",
      }),
    "the operations row is of another key": async () => {
      await db.delete("migration:operations", `migrate:${did}`);
      await db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value);
    },
    "a second operations row names the operation": () =>
      db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value),
    "a host-reference row names the operation": () =>
      db.set("registration:host-references", OTHER_ACCOUNT, { operationId }),
    "an operation journal names the operation": () =>
      db.set("operations", `status:${OTHER_ACCOUNT}`, {
        authorityOperationId: operationId,
      }),
  };
  for (const field of [
    "id",
    "did",
    "handle",
    "sourcePdsId",
    "sourcePdsUrl",
    "sourcePdsDid",
    "sourcePdsRevision",
    "targetPlcEndpoint",
    "targetPdsId",
    "authorizedAt",
    "originalStatus",
    "authorityOperationId",
    "phase",
  ])
    alterations[`the journal has no ${field}`] = without(field);
  return alterations;
}

/** The alterations of a move refused at admission, beyond those of its journal. */
function refusedAlterations(f, facts) {
  const { db, signups } = f;
  const { operationId } = facts;
  const { set, without } = latestJournal(db, facts);
  const operation = (changes) => () =>
    db.update("authority_operations", changes, sql`id = ${operationId}`);
  return {
    ...endedJournalAlterations(f, facts, "three"),
    "the operation is pending": operation({ pending: true }),
    "the operation is not complete": operation({ state: "running" }),
    "the move's phase is not refused": set("phase", "complete"),
    "the journal has no placementRefused": without("placementRefused"),
    "placementRefused is not exactly true": set("placementRefused", "yes"),
    "the journal holds an update": set("plcOp", { type: "plc_operation" }),
    "the journal says the move was abandoned": set("abandoned", true),
    "the journal names a destination that is not a registered host": set(
      "targetPdsId",
      "elsewhere",
    ),
    "the journal names another registered host as its destination": set(
      "targetPdsId",
      "three",
    ),
    "an attempt names the move": async () => {
      const [attempt] = await db.read("external_operation_attempts");
      await db.insert("external_operation_attempts", {
        ...attempt,
        id: "extra-attempt",
        operation_id: operationId,
      });
    },
    "a custody event names the move": () =>
      copiedEvent(f, operationId, "observed", { id: "extra-event" }),
    "a signed event and its custody record name the move": () =>
      copiedEvent(f, operationId, "signed", { id: "extra-signed" }),
    "an observation names the move": () =>
      observationNaming(db, signups.two.did, operationId),
    "an observation and its inventory name the move": () =>
      observedWithInventory(
        db,
        signups.two.did,
        "altered-observation",
        operationId,
      ),
    "a pending refresh names the operation": () =>
      db.set("custody:refresh-pending", OTHER_ACCOUNT, {
        error: "CustodyEvidenceUnavailable",
        operationId,
      }),
  };
}

/**
 * The alterations of a move abandoned before it started, beyond those of its
 * journal, and the changes it is read with.
 */
function abandonedAlterations(f, facts) {
  const { db, signups } = f;
  const { did, operationId } = facts;
  const { set, without } = latestJournal(db, facts);
  const ofMove = sql`operation_id = ${operationId}`;
  const update = (table, changes, where) => () =>
    db.update(table, changes, where);
  const reservation = (changes) =>
    update("pds_placement_reservations", changes, ofMove);
  const operation = (changes) =>
    update("authority_operations", changes, sql`id = ${operationId}`);
  const attempt = (changes) =>
    update(
      "external_operation_attempts",
      changes,
      sql`operation_id = ${operationId} AND step = 'probe-target'`,
    );
  // A second attempt: a copy of the probe, with `changes`.
  const again = async (changes) => {
    const [probe] = (await db.read("external_operation_attempts")).filter(
      (row) => row.operation_id === operationId,
    );
    await db.insert("external_operation_attempts", {
      ...probe,
      id: `again-${probe.id}`,
      ...changes,
    });
  };
  const observation = async (changes) => {
    const row = (await db.read("custody_observations")).find(
      (item) =>
        item.did === did && JSON.parse(item.value).operationId === operationId,
    );
    await db.update(
      "custody_observations",
      await changes(row),
      sql`id = ${row.id}`,
    );
  };
  return {
    alterations: {
      ...endedJournalAlterations(f, facts, "three"),
      "the reservation is not for a move": reservation({
        purpose: "registration",
      }),
      "the reservation is still reserved": reservation({ state: "reserved" }),
      "the reservation is refused": reservation({ state: "refused" }),
      "the reservation is on a revision that was never stored": reservation({
        revision: 2,
      }),
      "the reservation is on a staged revision": update(
        "pds_host_revisions",
        { staged_incoming_migration: true },
        sql`host_id = ${facts.history.value.targetPdsId}`,
      ),
      "the journal names another destination": set("targetPdsId", "three"),
      "the operation is pending": operation({ pending: true }),
      "the operation is not complete": operation({ state: "running" }),
      "the reservation's steps are another list": reservation({
        target_steps: JSON.stringify(["managed-migration:v2"]),
      }),
      "the move's phase is not refused": set("phase", "complete"),
      "the journal has no abandoned": without("abandoned"),
      "abandoned is not exactly true": set("abandoned", "yes"),
      "the journal holds an update": set("plcOp", { type: "plc_operation" }),
      "a key reservation was attempted": () =>
        again({
          step: "reserve-target-key:key",
          method: "com.atproto.server.reserveSigningKey",
        }),
      "the probe is still dispatched": attempt({ state: "dispatched" }),
      "the probe has another method": attempt({ method: STATUS_CHANGE }),
      "the probe went to a third URL": attempt({ target: ELSEWHERE }),
      "the probe went to the source": attempt({
        target: "https://one.example/",
      }),
      "the probe's step carries a key": attempt({ step: "probe-target:key" }),
      "an attempt is of an unknown step": attempt({ step: "unknown-step" }),
      "a signed event and its custody record name the move": () =>
        copiedEvent(f, operationId, "signed", { id: "extra-signed" }),
      "an event names the move without an observation": async () =>
        db.insert("custody_history", {
          ...(await historyEventOf(db, operationId, "observed")),
          id: "extra-observed",
          supporting_observation_id: null,
        }),
      "an observation of another account names the move": () =>
        observationNaming(db, signups.two.did, operationId),
      "the move's observation names another operation": () =>
        observation(async (row) => ({
          value: JSON.stringify({
            ...JSON.parse(row.value),
            operationId: "another-operation",
          }),
        })),
      "an observation's directory is not its row's": () =>
        observation(() => ({
          directory: "https://another-directory.example",
        })),
      "the move's observed event is missing": () =>
        db.remove(
          "custody_history",
          sql`operation_id = ${operationId} AND kind = 'observed'`,
        ),
      "a pending refresh of another shape names the move": () =>
        db.set("custody:refresh-pending", did, {
          error: "Other",
          operationId,
        }),
      "a pending refresh of another account names the move": () =>
        db.set("custody:refresh-pending", OTHER_ACCOUNT, {
          error: "CustodyEvidenceUnavailable",
          operationId,
        }),
    },
    // What the move may still hold, and is read with.
    read: {
      "no day of its last update": without("updatedAt"),
      "a probe the destination turned down": attempt({ state: "rejected" }),
      "a second settled probe": () => again({}),
      "a drain's authorization": set("authorization", {
        kind: "host-drain",
        drainId: "drain",
      }),
      "the trace of a destination refusal and of a retained copy": async () => {
        await set("placementRefused", true)();
        await set("returnIntent", { signingKey: OTHER_KEY })();
      },
      "a pending refresh of the account": () =>
        db.set("custody:refresh-pending", did, {
          error: "CustodyEvidenceUnavailable",
          operationId,
        }),
    },
  };
}

test("after a move refused at admission an unrelated host passes, and the source and the destination are refused as history", async (t) => {
  await t.test("the destination holds an account", async (sub) => {
    const f = await refusedWorld(sub, "one", "two");
    assert.equal(f.history.value.placementRefused, true);
    await assertOnlyThreeIsFree(f);
    assert.deepEqual(await referencesOf(f), {
      [f.signups.one.operationId]: ["placement one"],
      [f.signups.two.operationId]: ["placement two"],
      [f.operationId]: ["history two", "history one"],
    });
  });
  await t.test(
    "the destination holds no account and is refused by the history reference alone",
    async (sub) => {
      const f = await world(sub, { moves: {} });
      await f.proof("three");
      await f.seeded.lifecycle.transition(
        "three",
        "drain",
        1,
        1,
        "drain-three",
      );
      await assert.rejects(f.moveOwned("one", "three"), {
        error: "PdsLifecycleIneligible",
      });
      await assert.rejects(f.proof("three"), EXISTS);
    },
  );
  await t.test("a drain's move, with its authorization", async (sub) => {
    // A drain run starts only in the serving phase.
    const f = await world(sub, { moves: {}, activate: true });
    const { run, input } = await f.drain("one", "two");
    await f.seeded.lifecycle.transition("two", "drain", 1, 1, "drain-two");
    await assert.rejects(f.migration.moveForDrain(input), {
      error: "PdsLifecycleIneligible",
    });
    assert.equal(
      (await movesOf(f.db, f.signups.one.did))[0].value.authorization.drainId,
      run.id,
    );
    await f.guard("three");
    await f.proof("three");
  });
});

test("after a drain's move was abandoned following a cancel, with its custody observation, an unrelated host passes", async (t) => {
  // A drain run starts only in the serving phase.
  const f = await world(t, { moves: {}, activate: true });
  const { did, run, input } = await f.drain("one", "two");
  await stoppedAfterProbe(f, () => f.migration.moveForDrain(input));
  const { history } = await movedFacts(f.db, did);
  assert.equal(
    (await f.drains.cancel("one", run.id, run.version)).finishing,
    1,
  );
  // The worker's pass over the cancelled run gives the move up.
  await f.workerPass("one");
  assert.equal(
    (await f.db.get("migration:history", history.key)).abandoned,
    true,
  );
  assert.equal(
    (await f.db.read("pds_host_drain_items")).find((row) => row.did === did)
      .state,
    "abandoned",
  );
  await assertOnlyThreeIsFree(f);
});

/** An administrator's move of the account of `one` to `two`, through the real
 * check for a departure, which leaves an operation of its own. */
const moveByAdministrator = (f, { actorDid = null, authorize } = {}) =>
  f.migration.moveForAdmin({
    did: f.signups.one.did,
    targetPdsId: "two",
    transferId: "transfer-admin",
    actor: fleetAdmin(actorDid),
    authorize,
  });

/** The three ends of an administrator's move, each in its own world. */
const administratorMoveEnds = {
  completed: async (t) => {
    const f = await world(t, { moves: {} });
    await moveByAdministrator(f, { actorDid: OTHER_ACCOUNT });
    return f;
  },
  "refused at admission": async (t) => {
    const f = await world(t, { moves: {} });
    await assert.rejects(
      moveByAdministrator(f, {
        authorize: () =>
          f.seeded.lifecycle.transition("two", "drain", 1, 1, "drain-two"),
      }),
      { error: "PdsLifecycleIneligible" },
    );
    return f;
  },
  abandoned: async (t) => {
    const f = await world(t, { moves: {} });
    const client = f.accounts.plcClient;
    const { getLastOp } = client;
    await assert.rejects(
      moveByAdministrator(f, {
        authorize: async () => {
          client.getLastOp = async () => {
            throw new Error("failure after the probe");
          };
        },
      }),
      { error: "OperationPending" },
    );
    client.getLastOp = getLastOp;
    assert.equal(
      await f.migration.cancelForAdmin({
        did: f.signups.one.did,
        transferId: "transfer-admin",
        actor: fleetAdmin(null),
      }),
      "abandoned",
    );
    return f;
  },
};
const administratorMoveReferences = {
  completed: ["placement two", "retention one"],
  "refused at admission": ["history two", "history one"],
  abandoned: ["history two", "history one"],
};

for (const [end, build] of Object.entries(administratorMoveEnds))
  test(`an administrator's move that was ${end} is read for both of its hosts, and with any other authorization it is unmapped`, async (t) => {
    const f = await build(t);
    const facts = await movedFacts(f.db, f.signups.one.did);
    const { authorization } = facts.history.value;
    assert.deepEqual(authorization, {
      kind: "admin",
      actorDid: end === "completed" ? OTHER_ACCOUNT : null,
      actorRole: "fleet-admin",
    });
    await assertOnlyThreeIsFree(f);
    assert.deepEqual(
      (await referencesOf(f))[facts.operationId],
      administratorMoveReferences[end],
    );

    const { set } = latestJournal(f.db, facts);
    // An undefined value is stored as no key at all.
    const others = {
      "an unknown kind": { ...authorization, kind: "operator" },
      "no kind": { ...authorization, kind: undefined },
      "another key": { ...authorization, scope: "all" },
      "the key of a drain": { ...authorization, drainId: "drain" },
      "no actor": { ...authorization, actorDid: undefined },
      "an actor that is no DID string": { ...authorization, actorDid: 1 },
      "a role that is no string": { ...authorization, actorRole: null },
      "a drain with the keys of an administrator": {
        ...authorization,
        kind: "host-drain",
      },
      "a list": [authorization],
      null: null,
    };
    for (const [name, value] of Object.entries(others))
      await t.test(name, () =>
        refusedThen(f, f.proof, set("authorization", value), UNMAPPED),
      );
  });

test("after the dead end was abandoned an unrelated host passes", async (t) => {
  for (const when of ["reserve", "probe"])
    await t.test(
      `the destination refused the move after its admission, ${when === "reserve" ? "before" : "after"} its probe`,
      async (sub) => {
        const f = await deadEnd(sub, when);
        await f.seeded.lifecycle.transition("two", "enable", 1, 2, "again");
        assert.equal(
          await f.migration.abandonUnstarted(f.history.key),
          "abandoned",
        );
        await f.guard("three");
        await f.proof("three");
      },
    );
});

test("after a refused move, an abandoned move and then a completed move of one account, an unrelated host passes and the account is placed where the completed move ended", async (t) => {
  const f = await world(t, { moves: {} });
  const { did } = f.signups.one;
  await f.seeded.lifecycle.transition("two", "drain", 1, 1, "drain-two");
  await assert.rejects(f.moveOwned("one", "two"), {
    error: "PdsLifecycleIneligible",
  });
  await f.seeded.lifecycle.transition("two", "enable", 1, 2, "again");
  await stoppedAfterProbe(f, () => f.moveOwned("one", "two"));
  const stopped = (await movesOf(f.db, did)).find(
    ({ value }) => value.phase !== "refused",
  );
  assert.equal(await f.migration.abandonUnstarted(stopped.key), "abandoned");
  await f.moveOwned("one", "two");
  const moves = await movesOf(f.db, did);
  assert.equal(moves.length, 3);
  const endedWith = (ended) =>
    moves.find(({ value }) => ended(value)).value.authorityOperationId;
  const refused = endedWith(
    (value) => value.placementRefused === true && value.abandoned === undefined,
  );
  const abandoned = endedWith((value) => value.abandoned === true);
  const completed = endedWith((value) => value.phase === "complete");
  await f.guard("three");
  await f.proof("three");
  // The two moves that moved nothing are history on both hosts; the completed
  // one places the account on its destination, and the signup's host, also the
  // abandoned move's source, keeps the inactive copy.
  assert.deepEqual(await referencesOf(f), {
    [f.signups.one.operationId]: ["retention one"],
    [f.signups.two.operationId]: ["placement two"],
    [refused]: ["history two", "history one"],
    [abandoned]: ["history two", "history one"],
    [completed]: ["placement two", "retention one"],
  });
  await assert.rejects(f.proof("one"), EXISTS);
  await assert.rejects(f.proof("two"), EXISTS);
});

test("a host that a refused or an abandoned move names is answered as a reference before its journal is read", async (t) => {
  await t.test("a refused move", async (sub) => {
    const f = await refusedWorld(sub, "one", "three");
    await assert.rejects(f.proof("three"), EXISTS);
    const { without } = latestJournal(f.db, f);
    // The operation row is read before the reference, the journal after it.
    await sub.test("the operation is pending", () =>
      refusedThen(
        f,
        f.proof,
        () =>
          f.db.update(
            "authority_operations",
            { pending: true },
            sql`id = ${f.operationId}`,
          ),
        UNMAPPED,
        "three",
      ),
    );
    await sub.test("the journal has no placementRefused", () =>
      refusedThen(f, f.proof, without("placementRefused"), EXISTS, "three"),
    );
  });
  await t.test("an abandoned move", async (sub) => {
    const f = await abandonedWorld(sub, "one", "three");
    await assert.rejects(f.proof("three"), EXISTS);
    const { without } = latestJournal(f.db, f);
    // The reservation is read in its own turn, before the reference.
    await sub.test("the reservation is still reserved", () =>
      refusedThen(
        f,
        f.proof,
        () =>
          f.db.update(
            "pds_placement_reservations",
            { state: "reserved" },
            sql`operation_id = ${f.operationId}`,
          ),
        UNMAPPED,
        "three",
      ),
    );
    // The attempt and the journal are read after the reference.
    await sub.test("the probe is still dispatched", () =>
      refusedThen(
        f,
        f.proof,
        () =>
          f.db.update(
            "external_operation_attempts",
            { state: "dispatched" },
            sql`operation_id = ${f.operationId}`,
          ),
        EXISTS,
        "three",
      ),
    );
    await sub.test("the journal has no abandoned", () =>
      refusedThen(f, f.proof, without("abandoned"), EXISTS, "three"),
    );
  });
});

test("a move refused at admission, altered in any piece, is unmapped beside a valid signup", async (t) => {
  const f = await refusedWorld(t, "one", "two");
  await f.proof("three");
  for (const [name, change] of Object.entries(refusedAlterations(f, f)))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("an abandoned move, altered in any piece, is unmapped beside a valid signup", async (t) => {
  const f = await abandonedWorld(t, "one", "two");
  await f.proof("three");
  const { alterations } = abandonedAlterations(f, f);
  for (const [name, change] of Object.entries(alterations))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("a move that ended without moving the account is read with what it may still hold", async (t) => {
  const f = await abandonedWorld(t, "one", "two");
  for (const [name, change] of Object.entries(abandonedAlterations(f, f).read))
    await t.test(name, () => f.accepted(change));
  const refused = await refusedWorld(t, "one", "two");
  await t.test(
    "a refused move with a drain authorization, and with no day of its last update",
    async () => {
      const { set, without } = latestJournal(refused.db, refused);
      await set("authorization", { kind: "host-drain", drainId: "drain" })();
      await without("updatedAt")();
      await refused.guard("three");
    },
  );
});

test("the dead end before it is abandoned, and a move stopped after its probe, are still unmapped", async (t) => {
  for (const when of ["reserve", "probe"])
    await t.test(
      `the destination refused the move after its admission, ${when === "reserve" ? "before" : "after"} its probe`,
      async (sub) => {
        const f = await deadEnd(sub, when);
        await assert.rejects(f.guard("three"), UNMAPPED);
      },
    );
  await t.test(
    "a move stopped after its probe, before it is abandoned",
    async (sub) => {
      const f = await world(sub, { moves: {} });
      await stoppedAfterProbe(f, () => f.moveOwned("one", "two"));
      await assert.rejects(f.guard("three"), UNMAPPED);
    },
  );
});

test("a move's signed update leads back to the genesis through the move decoder's own walk", async (t) => {
  const f = await world(t, { moves: {} });
  const { did } = f.signups.one;
  // A handle change before the move: the line is the genesis, its update, the move's.
  await f.accounts.updateHandle(did, "renamed-user.example");
  await f.moveOwned("one", "two");
  // Only the move's reading of the line is wanted: the signup's and the handle
  // change's refuse a broken line by their own walks.
  const registry = {
    byKind: new Map([
      ["create", { ...signupDecoder, evidence: async () => {} }],
      ["managed-migration", moveDecoder],
    ]),
    unreservedByKind: new Map(
      [...custodyOperationDecoders].map(([kind, decoder]) => [
        kind,
        { ...decoder, evidence: async () => {} },
      ]),
    ),
    undecoded: signupDecoder,
  };
  const check = () =>
    f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
  await check();
  const [genesis] = (await f.db.read("custody_operations")).filter(
    (row) => row.did === did && JSON.parse(row.operation).prev === null,
  );
  const { plcOp } = (await movesOf(f.db, did))[0].value;
  // The genesis names the handle update as its predecessor, as the update names
  // the genesis, in the record and in every entry observed of it: a cycle under
  // the move's record, which is the line's one head.
  await refusedThen(
    f,
    check,
    () =>
      publishedAlike(f.db, did, genesis.cid, (facts) => ({
        ...facts,
        prev: plcOp.prev,
      })),
    UNMAPPED,
  );
});

test("the record a move's update was signed over was served from the source host the journal names", async (t) => {
  const f = await moved(t, "one", "two");
  // The signup would refuse an altered genesis first; only the move's reading is wanted.
  const registry = {
    byKind: new Map([
      ["create", { ...signupDecoder, evidence: async () => {} }],
      ["managed-migration", moveDecoder],
    ]),
    unreservedByKind: new Map(),
    undecoded: signupDecoder,
  };
  const check = () =>
    f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
  await check();
  // The genesis and every observed entry of it now name a third host.
  await refusedThen(
    f,
    check,
    () => publishedAlike(f.db, f.did, f.history.value.plcOp.prev, otherHost),
    UNMAPPED,
  );
});

test(
  "two custody records that name each other as prev, under a move, end the walk to the account's placing reservation",
  { timeout: 120_000 },
  async (t) => {
    const f = await moved(t, "one", "two");
    const claimant = "no-reservation";
    const stub = {
      references: () => [],
      evidence: async () => {},
    };
    // In the evidence phase nothing is read but where the moved account is placed.
    const registry = {
      byKind: new Map(
        [
          ["create", signupDecoder],
          ["managed-migration", moveDecoder],
        ].map(([kind, decoder]) => [
          kind,
          {
            ...decoder,
            operation: () => {},
            evidence: async (_group, context) =>
              assertAccountPlaced(context, f.did),
          },
        ]),
      ),
      unreservedByKind: new Map([["claimant", stub]]),
      undecoded: signupDecoder,
    };
    const check = () =>
      f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
    await check();
    const [genesis] = (await f.db.read("custody_operations")).filter(
      (row) => row.did === f.did && JSON.parse(row.operation).prev === null,
    );
    const signed = (await f.db.read("custody_history")).find(
      (row) => row.did === f.did && row.cid === genesis.cid,
    );
    const [operation] = (await f.db.read("authority_operations")).filter(
      (row) => row.id === f.operationId,
    );
    // Every record stays claimed, by an operation that has no reservation and
    // a registered kind: the claimant itself is read without a refusal, and
    // the walk from the line's head finds no reservation to end at. Without
    // its `seen` guard the walk would never end in the cycle below.
    const claimed = async () => {
      await f.db.insert("authority_operations", {
        ...operation,
        id: claimant,
        kind: "claimant",
      });
      await f.db.update(
        "custody_history",
        { operation_id: claimant },
        sql`did = ${f.did} AND kind = 'signed'`,
      );
    };
    await refusedThen(
      f,
      check,
      async () => {
        await claimed();
        // The genesis and a twin name each other; the move's record above them
        // is the line's one head.
        const facts = JSON.parse(genesis.operation);
        await f.db.insert("custody_operations", {
          did: f.did,
          cid: "twin",
          operation: JSON.stringify({ ...facts, prev: genesis.cid }),
        });
        await f.db.insert("custody_history", {
          ...signed,
          id: "twin-event",
          cid: "twin",
          operation_id: claimant,
        });
        await f.db.update(
          "custody_operations",
          { operation: JSON.stringify({ ...facts, prev: "twin" }) },
          sql`did = ${f.did} AND cid = ${genesis.cid}`,
        );
      },
      UNMAPPED,
    );
  },
);

// The irregular completed moves: a return to a former host, and a repaired
// destination creation.

/** The history row of the account's move from `from` to `to`. */
async function moveOf(db, did, from, to) {
  const { key } = (await movesOf(db, did)).find(
    ({ value }) => value.sourcePdsId === from && value.targetPdsId === to,
  );
  return key;
}

/**
 * A world where the owner moved the account of `from` along `route`, one
 * completed move each. A host the account left and moved back to makes that
 * move a return.
 */
async function returnedWorld(t, route, moves = {}) {
  const f = await world(t, { moves });
  const did = f.signups[route[0]].did;
  for (const to of route.slice(1)) {
    await f.migration.importAccount(f.owner(did), {
      did,
      pdsId: to,
      token: "migration-proof",
    });
  }
  return { ...f, did, moves: await movesOf(f.db, did) };
}

/**
 * A return's signed update replaced as `resigned` replaces it, in every row
 * that holds it, with its publication renamed to match. `move` is the
 * account's latest move, a history row.
 */
async function resignedReturn(f, move, edit) {
  const { key, value } = move;
  const operationId = value.authorityOperationId;
  await resigned(f, { did: f.did, history: move, operationId }, edit);
  const { plcOpCid: next } = await f.db.get("migration:history", key);
  await currentJournal(f.db, { did: f.did, key }).set(
    "retainedPublicationCid",
    next,
  )();
  await f.db.update(
    "external_operation_attempts",
    { step: `publish-retained-return:${next}` },
    sql`operation_id = ${operationId} AND step = ${`publish-retained-return:${value.plcOpCid}`}`,
  );
}

/** The operator's recovery authorization of an account's pending destination request. */
async function authorizeRetry(f, did) {
  const lost = await f.accounts.ownership.pendingExternal(did);
  await f.accounts.ownership.approveRecovery({
    ...(lost.recovery
      ? {
          previousAuthorization: {
            id: lost.recovery.id,
            version: lost.recovery.version,
          },
        }
      : {}),
    operationId: lost.operationId,
    externalAttemptId: lost.id,
    executionAttemptId: lost.executionAttemptId,
    target: lost.target,
    action: "retry-if-safe",
    dispatcherIsolationReference: "fixture:completed-callback",
    upstreamDrainReference: "fixture:no-outstanding-transport",
  });
}

/**
 * A world where the owner's move of the account of `from` to `to` had its
 * destination creation repaired: the destination published the move and
 * failed before it wrote the account; after the operator's recovery the
 * owner's retry reserved a second key and created the account with it.
 */
async function repairedWorld(t, from = "one", to = "two") {
  const afterDirectory = new Set();
  const f = await world(t, { moves: { afterDirectory } });
  const { did } = f.signups[from];
  afterDirectory.add(`${to}/com.atproto.server.createAccount`);
  await assert.rejects(f.moveOwned(from, to), /Simulated destination failure/);
  await authorizeRetry(f, did);
  await f.migration.importAccount(f.owner(did), { did, pdsId: to });
  const key = await moveOf(f.db, did, from, to);
  return {
    ...f,
    did,
    key,
    history: { key, value: await f.db.get("migration:history", key) },
    operationId: (await f.db.get("migration:history", key))
      .authorityOperationId,
  };
}

/**
 * The rows of a move that is still its account's latest, to be altered so
 * that they still agree: its history row and the account's operations row.
 */
function currentJournal(db, { did, key }) {
  const rows = [
    ["migration:history", key],
    ["migration:operations", `migrate:${did}`],
  ];
  const write = (edit) => async () => {
    for (const [namespace, at] of rows)
      await db.set(namespace, at, edit(await db.get(namespace, at)));
  };
  return {
    set: (field, value) => write((row) => ({ ...row, [field]: value })),
    intent: (changes) =>
      write((row) => ({
        ...row,
        returnIntent: { ...row.returnIntent, ...changes },
      })),
  };
}

/** A copy of the move's `base` attempt, under another id, with `changes`. */
function attemptAgain(f, base, changes) {
  return async () => {
    const [row] = (await f.db.read("external_operation_attempts")).filter(
      (item) => item.operation_id === f.operationId && item.step === base,
    );
    await f.db.insert("external_operation_attempts", {
      ...row,
      id: `again-${changes.step}`,
      ...changes,
    });
  };
}

const attemptOf = (f, step, changes) => () =>
  f.db.update(
    "external_operation_attempts",
    changes,
    sql`operation_id = ${f.operationId} AND step LIKE ${`${step}%`}`,
  );

test("after a return A→B→A an unrelated host passes; A is the placement and B keeps the inactive copy", async (t) => {
  const f = await returnedWorld(t, ["one", "two", "one"]);
  const first = f.moves.find(({ value }) => value.returnIntent === undefined);
  const back = f.moves.find(({ value }) => value.returnIntent !== undefined);
  assert.equal(back.value.returnIntent.targetPdsId, "one");
  assert.equal(back.value.retainedPublicationCid, back.value.plcOpCid);
  // The move before the return lost the account's operations row to it.
  assert.equal((await f.db.list("migration:operations")).length, 1);
  await assertOnlyThreeIsFree(f);
  assert.deepEqual(await referencesOf(f), {
    [f.signups.one.operationId]: ["placement one"],
    [f.signups.two.operationId]: ["placement two"],
    [first.value.authorityOperationId]: ["retention two", "placement one"],
    [back.value.authorityOperationId]: ["placement one", "retention two"],
  });
});

test("after a return to a former host that is not the signup's an unrelated host passes", async (t) => {
  // Host one holds a KEM key: the first move gives the account one, the return
  // to its signup host drops it, and the return to one names it again.
  const f = await returnedWorld(t, ["two", "one", "two", "one"], {
    kem: { one: true },
  });
  const again = f.moves.find(
    ({ value }) => value.sourcePdsId === "two" && value.returnIntent,
  );
  const back = f.moves.find(
    ({ value }) => value.sourcePdsId === "one" && value.returnIntent,
  );
  assert.equal(f.moves.length, 3);
  // No move reserved a key that its journal does not name: neither return
  // reserved any, and the first move uses its own.
  const { unusedMoveKeys } =
    await import("../../dist/src/database/drizzle/pds-unused-move-keys.js");
  for (const host of hosts)
    assert.deepEqual(await unusedMoveKeys(f.db, host), []);
  assert.equal(back.value.returnIntent.targetPdsId, "two");
  assert.equal(back.value.kemKey, undefined);
  assert.equal(typeof again.value.returnIntent.kemKey, "string");
  assert.equal(again.value.returnIntent.priorOperationId, back.key);
  await assertOnlyThreeIsFree(f);
});

test("after a repaired destination creation A→B an unrelated host passes; B is the placement and A keeps the inactive copy", async (t) => {
  const f = await repairedWorld(t, "one", "two");
  const { value } = f.history;
  assert.equal(value.previousPlcOps.length, 1);
  // The key of the superseded record is the one allocation no record of the
  // move's journal names: an obligation of the destination, of no other host.
  const { unusedMoveKeys } =
    await import("../../dist/src/database/drizzle/pds-unused-move-keys.js");
  const unused = (await f.db.read("external_operation_attempts")).find(
    (row) =>
      row.operation_id === f.operationId &&
      row.step.startsWith("reserve-target-key:") &&
      JSON.parse(row.result).signingKey !== value.signingKey,
  );
  assert.deepEqual(await unusedMoveKeys(f.db, "two"), [unused.id]);
  assert.deepEqual(await unusedMoveKeys(f.db, "one"), []);
  assert.deepEqual(await unusedMoveKeys(f.db, "three"), []);
  assert.equal(
    value.plcOp.prev,
    String(await cidForCbor(value.previousPlcOps[0])),
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
  await assert.rejects(f.guard("one"), EXISTS);
  assert.deepEqual(await referencesOf(f), {
    [f.signups.one.operationId]: ["retention one"],
    [f.signups.two.operationId]: ["placement two"],
    [f.operationId]: ["placement two", "retention one"],
  });
});

test("a return, altered in any piece, is unmapped beside a valid signup", async (t) => {
  await t.test("the world of one → two → one", async (sub) => {
    const f = await returnedWorld(sub, ["one", "two", "one"]);
    const back = f.moves.find(({ value }) => value.returnIntent);
    const journal = currentJournal(f.db, { did: f.did, key: back.key });
    const facts = {
      ...f,
      ...back,
      operationId: back.value.authorityOperationId,
    };
    const alterations = {
      "a key was reserved": attemptAgain(facts, "probe-target", {
        step: `reserve-target-key:${back.value.plcOp.prev}`,
        method: "com.atproto.server.reserveSigningKey",
        result: JSON.stringify({ signingKey: OTHER_KEY }),
      }),
      "an account was created": attemptAgain(facts, "probe-target", {
        step: `create-target:${back.value.plcOpCid}`,
        method: "com.atproto.server.createAccount",
        result: JSON.stringify("created"),
      }),
      "the destination was frozen": attemptOf(facts, "source-freeze", {
        step: "target-freeze",
        target: "https://one.example/",
      }),
      "the publication went to a host's address": attemptOf(
        facts,
        "publish-retained-return:",
        { target: "https://three.example/" },
      ),
      "the publication has another method": attemptOf(
        facts,
        "publish-retained-return:",
        { method: "com.atproto.repo.uploadBlob" },
      ),
      "the publication names another record": attemptOf(
        facts,
        "publish-retained-return:",
        { step: `publish-retained-return:${back.value.plcOp.prev}` },
      ),
      "there is no publication": () =>
        f.db.remove(
          "external_operation_attempts",
          sql`operation_id = ${facts.operationId} AND step LIKE 'publish-retained-return:%'`,
        ),
      "the intent names no history row": journal.intent({
        priorOperationId: "no-such-move",
      }),
      "the intent names the destination by another id": journal.intent({
        targetPdsId: "three",
      }),
      "the intent names the destination by another revision": journal.intent({
        targetPdsRevision: 2,
      }),
      "the intent names the destination by another URL": journal.intent({
        targetPdsUrl: ELSEWHERE,
      }),
      "the intent names the destination by another service DID": journal.intent(
        {
          targetPdsDid: "did:web:elsewhere.example",
        },
      ),
      "the intent's key is not the journal's": journal.intent({
        signingKey: OTHER_KEY,
      }),
      "the intent's repository commit is not the earlier move's":
        journal.intent({
          repoCommit: "bafyanothercommit",
        }),
      "the intent holds a key nobody names": journal.intent({ scope: "all" }),
      "the journal's publication CID is another record's": journal.set(
        "retainedPublicationCid",
        back.value.plcOp.prev,
      ),
      "the journal has no publication CID": () =>
        journal.set("retainedPublicationCid", undefined)(),
      "the journal has no intent": () =>
        journal.set("returnIntent", undefined)(),
      "the intent is no record": journal.set("returnIntent", "one"),
      "the journal holds superseded operations": journal.set(
        "previousPlcOps",
        [],
      ),
      "the signed update names another host": () =>
        resignedReturn(f, back, otherHost),
      "the signed update names a KEM key that the journal does not": () =>
        resignedReturn(f, back, (facts) => ({
          ...facts,
          verificationMethods: {
            ...facts.verificationMethods,
            atproto_kem: OTHER_KEY,
          },
        })),
    };
    for (const [name, change] of Object.entries(alterations))
      await sub.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
    await f.proof("three");
  });
  await t.test("the intent names a move of another account", async (sub) => {
    const f = await returnedWorld(sub, ["one", "two", "one"]);
    await f.moveOwned("two", "one");
    const back = f.moves.find(({ value }) => value.returnIntent);
    const other = await moveOf(f.db, f.signups.two.did, "two", "one");
    const journal = currentJournal(f.db, { did: f.did, key: back.key });
    await f.proof("three");
    await refusedThen(
      f,
      f.proof,
      journal.intent({ priorOperationId: other }),
      UNMAPPED,
    );
  });
  await t.test(
    "the intent names a move whose source is not the destination",
    async (sub) => {
      // The third move returns to two; the first also ended there, but left one.
      const f = await returnedWorld(sub, ["one", "two", "one", "two"]);
      const last = f.moves.find(
        ({ value }) => value.sourcePdsId === "one" && value.returnIntent,
      );
      const departed = f.moves.find(({ value }) => value.sourcePdsId === "two");
      assert.equal(last.value.returnIntent.priorOperationId, departed.key);
      const journal = currentJournal(f.db, { did: f.did, key: last.key });
      await f.proof("three");
      // The first move also ended on two, but it left one, not two.
      const first = f.moves.find(
        ({ value }) =>
          value.sourcePdsId === "one" && value.returnIntent === undefined,
      );
      await refusedThen(
        f,
        f.proof,
        journal.intent({ priorOperationId: first.key }),
        UNMAPPED,
      );
    },
  );
  await t.test("the intent's KEM key is not the journal's", async (sub) => {
    const f = await returnedWorld(sub, ["two", "one", "two", "one"], {
      kem: { one: true },
    });
    const journal = currentJournal(f.db, {
      did: f.did,
      key: f.moves.at(-1).key,
    });
    await f.proof("three");
    await refusedThen(
      f,
      f.proof,
      journal.intent({ kemKey: OTHER_KEY }),
      UNMAPPED,
    );
  });
});

test("a repaired destination creation, altered in any piece, is unmapped beside a valid signup", async (t) => {
  const f = await repairedWorld(t);
  const { value } = f.history;
  const journal = currentJournal(f.db, f);
  const superseded = String(await cidForCbor(value.previousPlcOps[0]));
  const [firstKey, lastKey] = (
    await f.db.read("external_operation_attempts")
  ).filter(
    (row) =>
      row.operation_id === f.operationId &&
      row.step.startsWith("reserve-target-key:"),
  );
  const firstCreation = (await f.db.read("external_operation_attempts")).find(
    (row) => row.step === `create-target:${superseded}`,
  );
  await f.proof("three");
  const alterations = {
    "a key reservation is missing": () =>
      f.db.remove("external_operation_attempts", sql`id = ${lastKey.id}`),
    "a creation is missing": () =>
      f.db.remove(
        "external_operation_attempts",
        sql`operation_id = ${f.operationId} AND step = ${`create-target:${superseded}`}`,
      ),
    "the first creation made the account": () =>
      f.db.update(
        "external_operation_attempts",
        { result: JSON.stringify("created") },
        sql`id = ${firstCreation.id}`,
      ),
    "the last creation was published without an account": () =>
      f.db.update(
        "external_operation_attempts",
        { result: JSON.stringify("plc-published-actor-absent") },
        sql`operation_id = ${f.operationId} AND step = ${`create-target:${value.plcOpCid}`}`,
      ),
    "the reservations' keys are swapped": async () => {
      for (const [row, other] of [
        [firstKey, lastKey],
        [lastKey, firstKey],
      ])
        await f.db.update(
          "external_operation_attempts",
          { result: other.result },
          sql`id = ${row.id}`,
        );
    },
    "the KEM reservation names another record": attemptOf(
      f,
      "reserve-target-kem-key:",
      { step: `reserve-target-kem-key:${value.plcOpCid}` },
    ),
    "the journal's superseded operations are none": journal.set(
      "previousPlcOps",
      [],
    ),
    "the journal's superseded operations are no list": journal.set(
      "previousPlcOps",
      value.previousPlcOps[0],
    ),
    "a superseded operation's record is missing": () =>
      f.db.remove(
        "custody_operations",
        sql`did = ${f.did} AND cid = ${superseded}`,
      ),
    "a superseded operation's signed event is missing": () =>
      f.db.remove(
        "custody_history",
        sql`operation_id = ${f.operationId} AND kind = 'signed' AND cid = ${superseded}`,
      ),
    "a superseded operation's signed event is not Entryway's": () =>
      f.db.update(
        "custody_history",
        { provenance: "directory-observed-publication" },
        sql`operation_id = ${f.operationId} AND cid = ${superseded}`,
      ),
    // The second record is replaced in every row that holds it, so that only
    // its comparison with the first record can refuse it.
    "the second record names another host": () => resigned(f, f, otherHost),
    "the second record names another KEM key": () =>
      resigned(f, f, (facts) => ({
        ...facts,
        verificationMethods: {
          ...facts.verificationMethods,
          atproto_kem: OTHER_KEY,
        },
      })),
    "the journal's key is the superseded record's": journal.set(
      "signingKey",
      value.previousPlcOps[0].verificationMethods.atproto,
    ),
    "the journal's source key is not the record the first update names":
      journal.set("sourceSigningKey", OTHER_KEY),
    "the journal's update is the superseded one": journal.set(
      "plcOpCid",
      superseded,
    ),
    "the journal holds a return intent": journal.set("returnIntent", {}),
  };
  for (const [name, change] of Object.entries(alterations))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("a chain A→B→C where only B holds a KEM key is read to its references, with C the placement and B and A retained", async (t) => {
  const f = await returnedWorld(t, ["one", "two", "three"], {
    kem: { two: true },
  });
  const [into] = f.moves.filter(({ value }) => value.targetPdsId === "two");
  const [out] = f.moves.filter(({ value }) => value.targetPdsId === "three");
  assert.equal(typeof into.value.kemKey, "string");
  assert.equal(out.value.kemKey, undefined);
  assert.deepEqual(await referencesOf(f), {
    [f.signups.one.operationId]: ["retention one"],
    [f.signups.two.operationId]: ["placement two"],
    [into.value.authorityOperationId]: ["retention two", "retention one"],
    [out.value.authorityOperationId]: ["placement three", "retention two"],
  });
});

test("a move from a host that holds a KEM key to one that holds none drops the record's KEM key and is accepted", async (t) => {
  // The account of one is given a KEM key on two, then moves on to three,
  // which holds none.
  const f = await returnedWorld(t, ["one", "two", "three"], {
    kem: { two: true },
  });
  const [out] = f.moves.filter(
    ({ value }) => value.sourcePdsId === "two" && value.targetPdsId === "three",
  );
  assert.equal(out.value.kemKey, undefined);
  assert.equal("returnIntent" in out.value, false);
  const methodsOf = async (cid) =>
    JSON.parse(
      (await f.db.read("custody_operations")).find(
        (row) => row.did === f.did && row.cid === cid,
      ).operation,
    ).verificationMethods;
  const [into] = f.moves.filter(({ value }) => value.targetPdsId === "two");
  const predecessorKem = (await methodsOf(into.value.plcOpCid)).atproto_kem;
  assert.equal(typeof predecessorKem, "string");
  assert.equal("atproto_kem" in (await methodsOf(out.value.plcOpCid)), false);
  // Every host holds or kept the account, so no candidate is left for the
  // guard: the decoders alone are run, for a candidate no reference names.
  const check = () =>
    f.db.transact(() =>
      assertOperationsDecoded(f.db, NOBODY, {
        byKind: new Map([
          ["create", signupDecoder],
          ["managed-migration", moveDecoder],
        ]),
        unreservedByKind: new Map(),
        undecoded: signupDecoder,
      }),
    );
  await check();
  // The previous host's KEM key is never carried: a record that keeps it
  // beside a journal without one is unmapped.
  // The record is replaced in every row that holds it, so that only its KEM
  // key can refuse it.
  await refusedThen(
    f,
    check,
    () =>
      resigned(
        f,
        {
          did: f.did,
          history: out,
          operationId: out.value.authorityOperationId,
        },
        (facts) => ({
          ...facts,
          verificationMethods: {
            ...facts.verificationMethods,
            atproto_kem: predecessorKem,
          },
        }),
      ),
    UNMAPPED,
    "one",
  );
});

async function assertDeletedAccountRetires(f, hostId, releaseKey) {
  const retention = createPdsRetention(f.db);
  await f.lifecycle.transition(hostId, "drain", 1, 1, `drain-${hostId}`);

  // Both the deleted account row and its placing reservation classify as retention.
  await assert.rejects(
    transactNoReferences(f, hostId, ["placement", "retention"]),
    EXISTS,
  );
  await transactNoReferences(f, hostId, ["placement"]);

  const before = await retention.status(hostId);
  assert.equal(before.references, "blocked");
  assert.equal(before.report.deletedAccounts, 1);
  assert.deepEqual(before.report.placements, {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    other: 0,
  });
  await assert.rejects(
    f.lifecycle.transition(hostId, "retire", 1, 2, "retire-before"),
    /PdsRetirementBlocked/,
  );

  await retention.release(hostId, {
    expectedLifecycleVersion: 2,
    expectedObligations: {
      retainedSources: 0,
      reservedKeys: 0,
      deletedAccounts: 1,
    },
    commandKey: releaseKey,
  });

  const after = await retention.status(hostId);
  assert.equal(after.references, "mapped");
  assert.equal(after.report.retention.released?.current, true);
  assert.equal(
    (await f.lifecycle.transition(hostId, "retire", 1, 2, "retire-after"))
      .lifecycle,
    "retired",
  );
  // Full association check still refuses reusing the retired host's identity/address.
  await assert.rejects(f.guard(hostId), EXISTS);
}

test("a host whose registered account was deleted classifies that signup as retention and retires after release", async (t) => {
  const f = await world(t, { activate: true });
  await f.accounts.deleteAccount(f.signups.one.did);
  await assertDeletedAccountRetires(f, "one", "release-deleted-signup");
});

test("a host whose moved-in account was deleted classifies that move destination as retention and retires after release", async (t) => {
  const f = await world(t, { moves: {}, activate: true });
  await f.moveOwned("one", "three");
  await f.accounts.deleteAccount(f.signups.one.did);
  await assertDeletedAccountRetires(f, "three", "release-deleted-moved");
});

test("persisted departure holds emit a placement reference, refuse moveForDrain, and fail closed when tampered or orphaned", async (t) => {
  const f = await world(t, { moves: {} });
  const { did } = f.signups.one;
  const now = await f.db.databaseTime();
  const hold = await departureHold(f.db, {
    did,
    source: "one",
    now,
    observedHeadCid: "bafyreiheldheadcid",
    idPrefix: "proof-hold",
  });
  await f.db.insert("account_departure_holds", hold);

  // Unrelated host passes; source host is refused even when only `placement` refuses.
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(transactNoReferences(f, "one", ["placement"]), EXISTS);

  // moveForDrain refuses a held account with DrainAccountIneligible and writes no journal row.
  const transferId = "drain-held-move";
  await assert.rejects(
    f.migration.moveForDrain({
      did,
      sourcePdsId: "one",
      targetPdsId: "two",
      transferId,
      drainId: "drain-run-held",
    }),
    (err) => err.error === "DrainAccountIneligible" && err.status === 409,
  );
  assert.equal(await f.db.get("migration:history", transferId), null);

  // Tampering or orphaning any piece of a departure hold fails closed as unmapped.
  const alterations = {
    "operation kind is not account-departure": () =>
      f.run(
        sql`UPDATE authority_operations SET kind = 'status' WHERE id = ${hold.operation_id}`,
      ),
    "operation is still pending": () =>
      f.run(
        sql`UPDATE authority_operations SET pending = true, state = 'in-progress' WHERE id = ${hold.operation_id}`,
      ),
    "hold hosting_generation disagrees with account": () =>
      f.run(
        sql`UPDATE account_departure_holds SET hosting_generation = 2 WHERE did = ${did}`,
      ),
    "hold source_host_id disagrees with account": () =>
      f.run(
        sql`UPDATE account_departure_holds SET source_host_id = 'two' WHERE did = ${did}`,
      ),
    "hold reason is blank": () =>
      f.run(
        sql`UPDATE account_departure_holds SET reason = '   ' WHERE did = ${did}`,
      ),
    "account is departed while hold exists": () =>
      f.run(sql`UPDATE accounts SET status = 'departed' WHERE did = ${did}`),
  };
  for (const [name, change] of Object.entries(alterations))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("historical account_departures receipts decode on returned accounts while missing current-gen or future-gen receipts fail closed", async (t) => {
  const f = await world(t, { moves: {} });
  const { did } = f.signups.one;
  const [initialBinding] = await f.db.read("account_bindings", {
    where: sql`did = ${did}`,
    limit: 1,
  });
  const [externalRotation, externalRepo] = await Promise.all([
    Secp256k1Keypair.create(),
    Secp256k1Keypair.create(),
  ]);
  const release = await signedFor(f, did, {
    rotationKeys: [externalRotation.did()],
    verificationMethods: { atproto: externalRepo.did() },
    services: {
      atproto_pds: {
        type: "AtprotoPersonalDataServer",
        endpoint: "https://outside.example",
      },
    },
  });
  const moveOp = release.signedOperation;
  const moveCid = String(await cidForCbor(moveOp));
  const log = await f.accounts.plcClient.getAuditableLog(did);
  await f.accounts.plcClient.sendOperation(did, moveOp);
  const departedLog = await f.accounts.plcClient.getAuditableLog(did);
  const [regRef] = await f.db.read("key_value_state", {
    where: sql`namespace = 'registration:host-references' AND key = ${did}`,
    limit: 1,
  });
  const regOpId = JSON.parse(regRef.value).operationId;
  const [hostRev] = await f.db.read("pds_host_revisions", {
    where: sql`host_id = 'one' AND revision = 1`,
    limit: 1,
  });
  const settlement = createAccountDepartureSettlement(
    {
      db: f.db,
      ownership: f.accounts.ownership,
      directoryUrl: f.accounts.plcClient.url,
      placement: f.accounts.placement,
      registryVerifier: snapshotPdsRegistryVerifier(f.seeded.verifier),
    },
    async (expected, admit) => {
      const now = await f.db.databaseTime();
      const observation = await validateAuditObservation(
        did,
        departedLog,
        expected.claim.operationId,
        f.accounts.plcClient.url,
      );
      await admit({
        did,
        hostingGeneration: expected.hostingGeneration,
        custody: {
          kind: "cooperative-plc-sign",
          registrationOperationId: regOpId,
          placementAnchorCid: log[0].cid,
          signingEventId: release.signed.id,
          signingOperationId: release.operation.id,
          preSignObservationId: release.observations[0].id,
          predecessorCid: log.at(-1).cid,
          moveCid,
          observation,
        },
        inactive: {
          method: "com.atproto.admin.getAccountInfo",
          did,
          hostId: "one",
          effectiveRevision: 1,
          serviceDid: hostRev.service_did,
          requestOrigin: new URL(hostRev.internal_url).origin,
          verifierPolicyGeneration: expected.source.verifierPolicyGeneration,
          verifierPolicyFingerprint: expected.source.verifierPolicyFingerprint,
          deactivatedAt: new Date(now).toISOString(),
        },
        bracket: {
          headBefore: observation.snapshot.headCid,
          headAfter: observation.snapshot.headCid,
          beforeReadAtMs: now,
          inactiveReadAtMs: now,
          afterReadAtMs: now,
        },
      });
    },
  );
  const settled = await settlement.observeAndSettle(did);
  assert.equal(settled.kind, "applied");

  // Simulate same-host public return to `one` at hosting_generation 2, with a
  // real PLC return operation restoring Entryway's custody on `one`.
  const { sig: _anchorSig, ...anchorUnsigned } = log[0].operation;
  const returnOp = await plc.signOperation(
    { ...anchorUnsigned, prev: moveCid },
    externalRotation,
  );
  await f.accounts.plcClient.sendOperation(did, returnOp);

  const [departedRow] = await f.db.read("accounts", {
    where: sql`did = ${did}`,
    limit: 1,
  });
  // Historical gen-1 receipt decodes cleanly on different-host public return
  // (`one` -> departed gen 1 -> returned to `two` at gen 2): unrelated host
  // `three` passes, `one` is retention only, and `two` refuses as placement.
  const diffHostData = {
    ...JSON.parse(departedRow.data),
    pdsId: "two",
    pdsUrl: "https://two.example/",
    pdsRevision: 1,
    status: "active",
  };
  await f.db.update(
    "accounts",
    {
      pds_id: "two",
      status: "active",
      hosting_generation: 2,
      data: JSON.stringify(diffHostData),
    },
    sql`did = ${did}`,
  );
  await assertReceiptOutlivesReturn(f);
  // Tampering host revision or URL on a different-host return still fails closed.
  await refusedThen(
    f,
    f.proof,
    () =>
      f.db.update(
        "accounts",
        {
          data: JSON.stringify({
            ...diffHostData,
            pdsUrl: "https://wrong.example/",
          }),
        },
        sql`did = ${did}`,
      ),
    UNMAPPED,
  );

  // Restore same-host public return on `one` at hosting_generation 2.
  const returnedData = {
    ...JSON.parse(departedRow.data),
    status: "active",
  };
  await f.db.update(
    "accounts",
    {
      pds_id: "one",
      status: "active",
      hosting_generation: 2,
      data: JSON.stringify(returnedData),
    },
    sql`did = ${did}`,
  );
  if (initialBinding)
    await f.db.insert("account_bindings", {
      did,
      user_id: initialBinding.user_id,
    });
  // Historical gen-1 receipt decodes cleanly on same-host return: unrelated host `three`
  // passes, and `one` refuses as `placement` (not separate retention).
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(transactNoReferences(f, "one", ["placement"]), EXISTS);

  // Move the returned account from `one` to `two` via a real managed move (gen 3),
  // exercising a historical gen-1 receipt whose source_host_id (`one`) differs from
  // the account's current host (`two`).
  await f.migration.importAccount(f.owner(did), { did, pdsId: "two" });
  const [movedRow] = await f.db.read("accounts", {
    where: sql`did = ${did}`,
    limit: 1,
  });
  assert.equal(movedRow.pds_id, "two");
  assert.equal(movedRow.hosting_generation, 3);
  const movedData = JSON.parse(movedRow.data);
  await assertReceiptOutlivesReturn(f);

  // Tampering cases fail closed as UNMAPPED.
  const alterations = {
    "active account at same hosting_generation as receipt": () =>
      f.run(sql`UPDATE accounts SET hosting_generation = 1 WHERE did = ${did}`),
    "departed account missing current-generation receipt": () =>
      f.run(
        sql`UPDATE accounts SET status = 'departed', data = ${JSON.stringify({ ...movedData, status: "departed" })} WHERE did = ${did}`,
      ),
    "receipt has future hosting_generation": () =>
      f.run(
        sql`UPDATE account_departures SET hosting_generation = 4 WHERE did = ${did}`,
      ),
    "account data status disagrees with column on returned account": () =>
      f.run(
        sql`UPDATE accounts SET data = ${JSON.stringify({ ...movedData, status: "deactivated" })} WHERE did = ${did}`,
      ),
  };
  for (const [name, change] of Object.entries(alterations))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("deleted and superseded held accounts decode cleanly for unrelated hosts while preserving the source-host placement reference", async (t) => {
  for (const [label, worldOptions, mutateAccount] of [
    [
      "deleted held account",
      { moves: {} },
      async (db, did) => {
        const [row] = await db.read("accounts", {
          where: eq(db.tables.accounts.did, did),
        });
        const data = { ...JSON.parse(row.data), status: "deleted" };
        await db.update(
          "accounts",
          { status: "deleted", data: JSON.stringify(data) },
          eq(db.tables.accounts.did, did),
        );
      },
    ],
    [
      "owner-migrated held account on newer hosting generation",
      { moves: { one: "two" } },
      async () => {},
    ],
  ]) {
    await t.test(label, async (sub) => {
      const f = await world(sub, worldOptions);
      const { did } = f.signups.one;
      const now = await f.db.databaseTime();
      await f.db.insert(
        "account_departure_holds",
        await departureHold(f.db, {
          did,
          source: "one",
          now,
          observedHeadCid: "bafyreisupersededholdcid",
          idPrefix: "hold-lifecycle",
        }),
      );
      await mutateAccount(f.db, did);

      await f.guard("three");
      await f.proof("three");
      await assert.rejects(
        transactNoReferences(f, "one", ["placement"]),
        EXISTS,
      );
    });
  }
});

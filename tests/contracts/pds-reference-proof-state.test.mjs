import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { sql } from "drizzle-orm";
import { signupDecoder } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import {
  assertOperationsDecoded,
  hostFreeState,
} from "../../dist/src/database/drizzle/pds-reference-proof.js";
import { assertAccountPlaced } from "../../dist/src/database/drizzle/pds-custody-proof.js";
import { approvalVersion } from "../../dist/src/database/oauth-approval.mjs";
import { createOAuthStores } from "../../dist/src/database/drizzle/oauth-stores.mjs";
import { createLegacy } from "../../dist/src/oauth/legacy-credentials.mjs";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createMailFeature } from "../../dist/src/mail/create-mail.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import {
  ELSEWHERE,
  EXISTS,
  NOBODY,
  OTHER_ACCOUNT,
  OTHER_KEY,
  UNMAPPED,
  historyEventOf,
  hosts,
  moveDecoder,
  moved,
  movedFacts,
  observationNaming,
  refusedThen,
  resigned,
  world,
} from "../support/pds-reference-proof-fixture.mjs";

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
  await invites.createInviteCodes({
    useCount: 1,
    hostId: "three",
    actor: { did: null, role: "fleet-admin" },
  });
  await invites.setAccountInvitesDisabled({
    did,
    disabled: true,
    note: "a note",
    actor: { did: null, role: "fleet-admin" },
  });
  for (const namespace of [
    "invites",
    "invite-reservations",
    "invites-disabled",
  ])
    written.add(`entryway:${namespace}`);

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
  for (const namespace of ["migration:history", "migration:operations"])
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

/** How many times each name occurs. */
const counted = (names) => {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};

test("a stored copy of a managed move no longer blocks an unrelated host", async (t) => {
  const { db, guard } = await world(t);
  // The rows a managed move leaves: the repository it copied and one blob.
  const move = "0199a1c0-6f3e-7c2a-9d4e-1f2b5a6c7d8e";
  await db.set("migration:snapshots", `${move}/repo`, {
    base64: "cmVwb3NpdG9yeQ==",
    size: 10,
  });
  await db.set(
    "migration:snapshots",
    `${move}/blob/bafkreigh2akiscaildcqabsygxw2cxtjt6apqzeekgsvpfscrsdfbgchd`,
    { base64: "YmxvYg==", size: 4, type: "image/png" },
  );
  assert.equal((await db.list("migration:snapshots")).length, 2);
  await guard("three");
  // The signups are read as before: their own hosts are still referenced.
  await assert.rejects(guard("one"), EXISTS);
  await assert.rejects(guard("two"), EXISTS);
});

test("the proof reads no row of a host-free namespace", async (t) => {
  const { db, guard } = await world(t);
  const hostFree = new Set([
    ...Object.keys(hostFreeState.exact),
    ...Object.keys(hostFreeState.prefixes).map((prefix) => `${prefix}sample`),
  ]);
  // A row in each, as a deployment that served and moved accounts has them.
  // The copy a managed move keeps of a repository is the large one.
  for (const namespace of hostFree)
    await db.set(namespace, "arbitrary", { opaque: true });
  await db.set("migration:snapshots", "move/repo", {
    base64: "AAAA".repeat(2 * 1024 * 1024),
    size: 6 * 1024 * 1024,
  });
  const read = db.read.bind(db);
  const namespaces = [];
  t.mock.method(db, "read", async (table, options) => {
    const rows = await read(table, options);
    if (table === "key_value_state")
      namespaces.push(...rows.map(({ namespace }) => namespace));
    return rows;
  });
  await guard("three");
  // No returned row is of a host-free namespace.
  assert.deepEqual(
    namespaces.filter((namespace) => hostFree.has(namespace)),
    [],
  );
  // And nothing else was left out: every other stored row was read.
  const stored = (await read("key_value_state"))
    .map(({ namespace }) => namespace)
    .filter((namespace) => !hostFree.has(namespace));
  assert.ok(stored.length > 0);
  assert.deepEqual(counted(namespaces), counted(stored));
});

const refusedSignup = {
  email: "refused@example.test",
  handle: "refused-user.example",
  pdsId: "three",
  pdsSelection: "explicit",
};

/** The real placement, draining host `three` once a reservation on it is
 * made and before the first dispatch. */
const drainedAfterReservation = (real, seeded) => ({
  ...real,
  async reserve(...args) {
    const reservation = await real.reserve(...args);
    if (args[4] === "three")
      await seeded.lifecycle.transition("three", "drain", 1, 1, "drain-three");
    return reservation;
  },
});

test("after a signup refused at reservation time an unrelated host passes and the refusing host holds no reference", async (t) => {
  const f = await world(t);
  await f.lifecycle.transition("three", "drain", 1, 1, "drain-three");
  await assert.rejects(f.accounts.create(refusedSignup), {
    error: "PdsLifecycleIneligible",
  });
  assert.equal(await f.accounts.pendingRegistration(refusedSignup.email), null);
  assert.equal((await f.db.read("pds_placement_reservations")).length, 2);
  // Nothing names `three`: it is the unrelated host, and no reference to it.
  await f.guard("three");
  await f.proof("three");
});

test("after a signup refused at first dispatch an unrelated host passes and the refusing host is history", async (t) => {
  const f = await world(t, {
    empty: true,
    wrapPlacement: drainedAfterReservation,
  });
  await assert.rejects(f.accounts.create(refusedSignup), {
    error: "PdsLifecycleIneligible",
  });
  await f.guard("four");
  await assert.rejects(f.guard("three"), EXISTS);
});

test("a released registration reservation is read only as a settled refusal", async (t) => {
  const f = await world(t, {
    empty: true,
    wrapPlacement: drainedAfterReservation,
  });
  const { db, guard, rolledBack } = f;
  await assert.rejects(f.accounts.create(refusedSignup), {
    error: "PdsLifecycleIneligible",
  });
  const [refused] = (await db.read("pds_placement_reservations")).filter(
    (row) => row.host_id === "three",
  );
  assert.equal(refused.state, "released");
  await guard("four");
  const verdict = (name, change) =>
    t.test(name, () => rolledBack(change, UNMAPPED, "four"));
  await verdict("the reservation is refused", () =>
    db.update(
      "pds_placement_reservations",
      { state: "refused" },
      sql`id = ${refused.id}`,
    ),
  );
  await verdict("the operation is still pending", () =>
    db.update(
      "authority_operations",
      { pending: true },
      sql`id = ${refused.operation_id}`,
    ),
  );
  await verdict("the operation holds an attempt", async () => {
    const [attempt] = await db.read("external_operation_attempts");
    await db.insert("external_operation_attempts", {
      ...attempt,
      id: "refused-attempt",
      operation_id: refused.operation_id,
    });
  });
});

test("the sandbox client's state is host-free", async (t) => {
  const { db, accepted, rolledBack } = await world(t);
  await accepted(() =>
    db.set("client:keys", "arbitrary", { pdsId: "three", opaque: true }),
  );
  await rolledBack(() => db.set("clientx:keys", "arbitrary", {}), UNMAPPED);
});

test("a namespace near a host-free one, in letter case or in a prefix's length, is unmapped", async (t) => {
  const { db, rolledBack } = await world(t);
  const verdict = (name, namespace) =>
    t.test(`${namespace}, ${name}`, () =>
      rolledBack(() => db.set(namespace, "entry", {}), UNMAPPED),
    );
  for (const namespace of [
    "Browser",
    "SECURITY:versions",
    "Migration:snapshots",
  ])
    await verdict("an exact name in another letter case", namespace);
  for (const namespace of ["Oauth:tokens", "LEGACY:sessions"])
    await verdict("a prefix in another letter case", namespace);
  for (const namespace of ["oaut:tokens", "legac:sessions", "oa:requests"])
    await verdict("only the first letters of a prefix", namespace);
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

/**
 * Alterations of a completed move of `one` to `to`, each made alone. The
 * placement ones are read before a host reference is answered, the others
 * only after it.
 */
function moveAlterations(f, { did, history, operationId }, to) {
  const { db, signups } = f;
  const { value } = history;
  const other = hosts.find((id) => id !== "one" && id !== to);
  const current = `migrate:${did}`;
  const rows = [
    ["migration:history", history.key],
    ["migration:operations", current],
  ];
  const rewrite =
    (change, which = rows) =>
    async () => {
      for (const [namespace, key] of which)
        await db.set(namespace, key, change(await db.get(namespace, key)));
    };
  const patch = (changes) => rewrite((row) => ({ ...row, ...changes }));
  const without = (field) =>
    rewrite((row) =>
      Object.fromEntries(Object.entries(row).filter(([key]) => key !== field)),
    );
  const attempt = (step, changes) => () =>
    db.update(
      "external_operation_attempts",
      changes,
      sql`operation_id = ${operationId} AND step LIKE ${`${step}%`}`,
    );
  const repeated = (step, changes) => async () => {
    const [row] = (await db.read("external_operation_attempts")).filter(
      (item) => item.operation_id === operationId && item.step.startsWith(step),
    );
    await db.insert("external_operation_attempts", {
      ...row,
      id: `second-${step}`,
      ...changes,
    });
  };
  const reservation = (changes) => () =>
    db.update(
      "pds_placement_reservations",
      changes,
      sql`operation_id = ${operationId}`,
    );
  const operation = (changes) => () =>
    db.update("authority_operations", changes, sql`id = ${operationId}`);
  const account = (changes) => async () => {
    const [row] = (await db.read("accounts")).filter(
      (item) => item.did === did,
    );
    await db.update(
      "accounts",
      { data: JSON.stringify({ ...JSON.parse(row.data), ...changes }) },
      sql`did = ${did}`,
    );
  };
  const signed = () =>
    historyEventOf(db, operationId, "signed").then((event) => ({
      ...event,
      id: "second-signed-event",
    }));
  const moveObservation = async () =>
    (await db.read("custody_observations")).find(
      (row) => JSON.parse(row.value).operationId === operationId,
    );
  const update = (edit) => () =>
    resigned(f, { did, history, operationId }, edit);
  const plcOp = (changes) =>
    rewrite((row) => ({ ...row, plcOp: { ...row.plcOp, ...changes } }));
  const methods = (changes) => (facts) => ({
    ...facts,
    verificationMethods: { ...facts.verificationMethods, ...changes },
  });
  const service = (changes) => (facts) => ({
    ...facts,
    services: { ...facts.services, ...changes },
  });
  const placement = {
    "the history row is missing": () =>
      db.delete("migration:history", history.key),
    "a second history row names the operation": () =>
      db.set("migration:history", "second-move", {
        ...value,
        id: "second-move",
      }),
    "the move's phase is not complete": patch({ phase: "target-created" }),
    "the journal names another destination": patch({ targetPdsId: other }),
    "the journal names another source host": patch({ sourcePdsId: other }),
    "the journal names another source revision": patch({
      sourcePdsRevision: 2,
    }),
    "the journal's source URL is not the revision's": patch({
      sourcePdsUrl: ELSEWHERE,
    }),
    "the journal's source service DID is not the revision's": patch({
      sourcePdsDid: "did:web:elsewhere.example",
    }),
    "the journal names another operation": patch({
      authorityOperationId: "another-operation",
    }),
    "the reservation is not dispatched": reservation({ state: "reserved" }),
    "the reservation is on a revision that was never stored": reservation({
      revision: 2,
    }),
    "the reservation is on a staged revision": () =>
      db.update(
        "pds_host_revisions",
        { staged_incoming_migration: true },
        sql`host_id = ${to}`,
      ),
    "the reservation is not for a move": reservation({
      purpose: "registration",
    }),
  };
  const operationAndAttempts = {
    "the operation is pending": operation({ pending: true }),
    "the operation is not complete": operation({ state: "running" }),
    "the reservation's steps are another list": reservation({
      target_steps: JSON.stringify(["managed-migration:v2"]),
    }),
    "the reservation's steps are more": reservation({
      target_steps: JSON.stringify(["managed-migration:v1", "create-account"]),
    }),
    "an attempt is of an unknown step": attempt("probe-target", {
      step: "unknown-step",
    }),
    "an attempt's method is another step's": attempt("import-repository", {
      method: "com.atproto.repo.uploadBlob",
    }),
    "a destination attempt went to a third URL": attempt("import-repository", {
      target: ELSEWHERE,
    }),
    "a destination attempt went to the source": attempt("import-repository", {
      target: "https://one.example/",
    }),
    "a source attempt went to a third URL": attempt("source-freeze", {
      target: ELSEWHERE,
    }),
    "a source attempt went to the destination": attempt("source-freeze", {
      target: `https://${to}.example/`,
    }),
    "a destination step is left dispatched": attempt("import-repository", {
      state: "dispatched",
    }),
    "a source step is rejected": attempt("source-freeze", {
      state: "rejected",
    }),
    "a keyed step has no key": attempt("import-blob:", { step: "import-blob" }),
    "a keyed step has two keys": attempt("import-blob:", {
      step: "import-blob:one:two",
    }),
    "an exact step has a key": attempt("import-repository", {
      step: "import-repository:key",
    }),
    "the key reservation names another record": attempt("reserve-target-key:", {
      step: `reserve-target-key:${value.plcOpCid}`,
    }),
    "the key reservation's result names another key": attempt(
      "reserve-target-key:",
      { result: JSON.stringify({ signingKey: OTHER_KEY }) },
    ),
    "the KEM reservation names another record": attempt(
      "reserve-target-kem-key:",
      { step: `reserve-target-kem-key:${value.plcOpCid}` },
    ),
    "the KEM reservation's result names another key": attempt(
      "reserve-target-kem-key:",
      { result: JSON.stringify({ kemKey: OTHER_KEY }) },
    ),
    "the creation names another record": attempt("create-target:", {
      step: `create-target:${value.plcOp.prev}`,
    }),
    "a second key reservation": repeated("reserve-target-key:", {
      step: `reserve-target-key:${value.plcOpCid}`,
    }),
    "a second KEM reservation": repeated("reserve-target-kem-key:", {}),
    "a second creation": repeated("create-target:", {
      step: `create-target:${value.plcOp.prev}`,
    }),
  };
  const journal = {
    "the journal holds a key nobody names": patch({ unknownField: 1 }),
    "the journal's id is not its row's key": patch({ id: "another-id" }),
    "the journal names an account that does not exist": patch({
      did: OTHER_ACCOUNT,
    }),
    "the journal names another account": patch({ did: signups.two.did }),
    "the journal's update CID is another record's": patch({
      plcOpCid: value.plcOp.prev,
    }),
    "the journal's update is not the record's": plcOp({ alsoKnownAs: [] }),
    "the journal's endpoint names another host": patch({
      targetPlcEndpoint: `https://${other}.example`,
    }),
    "the journal's repository key is not the record's": patch({
      signingKey: OTHER_KEY,
    }),
    "the journal's source key is not the previous record's": patch({
      sourceSigningKey: OTHER_KEY,
    }),
    "the journal's KEM key is not the record's": patch({ kemKey: OTHER_KEY }),
    "the journal's KEM key is not a string": patch({ kemKey: 1 }),
    "the journal's requested update is not its update": patch({
      requestedPlcOp: { type: "plc_operation" },
    }),
    "the move has a return intent": patch({ returnIntent: {} }),
    "the move was refused": patch({ placementRefused: true }),
    "the move was abandoned": patch({ abandoned: true }),
    "the authorization names no drain": patch({
      authorization: { kind: "host-drain" },
    }),
    "the authorization's drain is not a string": patch({
      authorization: { kind: "host-drain", drainId: 1 },
    }),
    "the authorization is of another kind": patch({
      authorization: { kind: "owner", drainId: "drain" },
    }),
    "the authorization holds another key": patch({
      authorization: { kind: "host-drain", drainId: "drain", scope: "all" },
    }),
    "the authorization is no record": patch({ authorization: "host-drain" }),
    "the authorization day is no date": patch({ authorizedAt: "yesterday" }),
    "the operations row differs from the history row": rewrite(
      (row) => ({ ...row, handle: "another-handle.example" }),
      [["migration:operations", current]],
    ),
    "a second operations row names the operation": () =>
      db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value),
    "the operations row is of another key": async () => {
      await db.delete("migration:operations", current);
      await db.set("migration:operations", `migrate:${OTHER_ACCOUNT}`, value);
    },
    "the journal's handle is not a string": patch({ handle: 1 }),
    "the journal's original status is not a string": patch({
      originalStatus: 1,
    }),
    "the journal's completion day is no date": patch({
      completedAt: "yesterday",
    }),
    "the journal's update carries another signature": plcOp({ sig: "another" }),
  };
  for (const field of [
    "phase",
    "targetPdsId",
    "sourcePdsId",
    "sourcePdsRevision",
    "sourcePdsUrl",
    "sourcePdsDid",
  ])
    placement[`the journal has no ${field}`] = without(field);
  for (const field of [
    "id",
    "did",
    "handle",
    "originalStatus",
    "authorizedAt",
    "completedAt",
    "targetPlcEndpoint",
    "signingKey",
    "sourceSigningKey",
    "plcOp",
    "plcOpCid",
  ])
    journal[`the journal has no ${field}`] = without(field);
  if (value.kemKey !== undefined)
    journal["the journal lacks the KEM key the record holds"] =
      without("kemKey");
  const custody = {
    "the signed update names another host": update(
      service({
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: `https://${other}.example`,
        },
      }),
    ),
    "the signed update names a repository key that is not the journal's":
      update(methods({ atproto: OTHER_KEY })),
    "the signed update names a KEM key that is not the journal's": update(
      methods({ atproto_kem: OTHER_KEY }),
    ),
    "the signed update names another verification method": update(
      methods({ atproto_labeler: OTHER_KEY }),
    ),
    "the signed update names another service": update(
      service({ other: { type: "Other", endpoint: ELSEWHERE } }),
    ),
    "the signed update changed the rotation keys": update((facts) => ({
      ...facts,
      rotationKeys: [OTHER_KEY],
    })),
    "the signed update changed the handle": update((facts) => ({
      ...facts,
      alsoKnownAs: ["at://another-handle.example"],
    })),
    "there is no signed event": () =>
      db.remove(
        "custody_history",
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "there are two signed events": async () =>
      db.insert("custody_history", await signed()),
    "a host-reference row names the operation": () =>
      db.set("registration:host-references", OTHER_ACCOUNT, { operationId }),
    "an operation journal names the operation": () =>
      db.set("operations", `status:${OTHER_ACCOUNT}`, {
        authorityOperationId: operationId,
      }),
    "a pending refresh of another shape names the operation": () =>
      db.set("custody:refresh-pending", did, { error: "Other", operationId }),
    "the signed event is not Entryway's": () =>
      db.update(
        "custody_history",
        { provenance: "directory-observed-publication" },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "the signed event cites an observation": async () =>
      db.update(
        "custody_history",
        { supporting_observation_id: (await moveObservation()).id },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "the signed event is of another account": () =>
      db.update(
        "custody_history",
        { did: signups.two.did },
        sql`operation_id = ${operationId} AND kind = 'signed'`,
      ),
    "an event of the account names the move without an observation": async () =>
      db.insert("custody_history", {
        ...(await historyEventOf(db, operationId, "observed")),
        id: "extra-observed-event",
        supporting_observation_id: null,
      }),
    "an observation of another account names the move": () =>
      observationNaming(db, signups.two.did, operationId),
    "an observation's directory is not its row's": async () =>
      db.update(
        "custody_observations",
        { directory: "https://another-directory.example" },
        sql`id = ${(await moveObservation()).id}`,
      ),
  };
  const placed = {
    "the account row is on the source": () =>
      db.update("accounts", { pds_id: "one" }, sql`did = ${did}`),
    "the account's data names the source": account({ pdsId: "one" }),
    "the account's data names another revision": account({ pdsRevision: 2 }),
    "the account's data names another URL": account({ pdsUrl: ELSEWHERE }),
  };
  return {
    placement,
    later: {
      ...operationAndAttempts,
      ...journal,
      ...custody,
      ...placed,
    },
  };
}

test("after an owner-authorized move an unrelated host passes and the destination and the source are refused", async (t) => {
  const f = await moved(t, "one", "two");
  assert.equal((await f.db.list("migration:history")).length, 1);
  assert.equal((await f.db.list("migration:operations")).length, 1);
  assert.equal(f.history.value.authorization, undefined);
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
  // No account is placed on the source any more; it keeps the inactive copy.
  await assert.rejects(f.guard("one"), EXISTS);
});

test("after a drain-authorized move an unrelated host passes and the destination and the source are refused", async (t) => {
  // The drain runs only in the serving phase; the destination holds a KEM key.
  const f = await world(t, { moves: { kem: { one: true } }, activate: true });
  await f.moveDrained("two", "one");
  const { history } = await movedFacts(f.db, f.signups.two.did);
  assert.equal(history.value.authorization.kind, "host-drain");
  assert.equal(typeof history.value.authorization.drainId, "string");
  assert.equal(typeof history.value.kemKey, "string");
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a move's destination is a placement, its source keeps the inactive copy and the signup's host is the source", async (t) => {
  const f = await moved(t, "one", "two");
  const named = new Map();
  const reading = (decoder) => ({
    ...decoder,
    placement: (group, context) => {
      const references = decoder.placement(group, context);
      named.set(
        group.id,
        references.map(({ kind, hostId }) => [kind, hostId]),
      );
      return references;
    },
  });
  const registry = {
    byKind: new Map([
      ["create", reading(signupDecoder)],
      ["managed-migration", reading(moveDecoder)],
    ]),
    unreservedByKind: new Map(),
    undecoded: signupDecoder,
  };
  await f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, registry));
  assert.deepEqual(Object.fromEntries(named), {
    [f.signups.one.operationId]: [["retention", "one"]],
    [f.signups.two.operationId]: [["placement", "two"]],
    [f.operationId]: [
      ["placement", "two"],
      ["retention", "one"],
    ],
  });
});

test("a move to an empty host is the only reference to it", async (t) => {
  const f = await moved(t, "one", "three");
  // The proof alone: the guard would also refuse the account placed on it.
  await assert.rejects(f.proof("three"), EXISTS);
  await assert.rejects(f.proof("one"), EXISTS);
  await assert.rejects(f.proof("two"), EXISTS);
});

test("a handle change, a status change and a custody refresh after a move do not block an unrelated host", async (t) => {
  const f = await moved(t, "one", "two");
  const { did } = f.signups.one;
  await f.accounts.updateHandle(did, "renamed-user.example");
  await f.accounts.setStatus(did, "deactivated");
  await f.accounts.refreshCustodyObservation(did);
  assert.deepEqual(
    new Set((await f.db.read("authority_operations")).map((row) => row.kind)),
    new Set([
      "create",
      "managed-migration",
      "handle",
      "status",
      "custody-observe",
    ]),
  );
  await f.guard("three");
  await f.proof("three");
  await assert.rejects(f.guard("two"), EXISTS);
  await assert.rejects(f.guard("one"), EXISTS);
});

test("one account moved and one not: an unrelated host passes and both hosts are refused", async (t) => {
  const f = await moved(t, "two", "one");
  const unmoved = (await f.db.read("accounts")).find(
    (row) => row.did === f.signups.one.did,
  );
  assert.equal(unmoved.pds_id, "one");
  await f.guard("three");
  await assert.rejects(f.guard("one"), EXISTS);
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a move that failed once and was resumed is accepted with the trace of its failure", async (t) => {
  const failures = new Set();
  const f = await world(t, { moves: { failures } });
  const { did } = f.signups.one;
  // Lost after the signups, which also create accounts on `two`.
  failures.add("two/com.atproto.server.createAccount");
  await assert.rejects(f.moveOwned("one", "two"));
  // The operator authorizes the retry; the owner's retry completes the move.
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
  await f.migration.importAccount(f.owner(did), { did, pdsId: "two" });
  const { history } = await movedFacts(f.db, did);
  assert.equal(history.value.phase, "complete");
  assert.equal(typeof history.value.lastErrorMessage, "string");
  await f.guard("three");
  await assert.rejects(f.guard("two"), EXISTS);
});

test("a completed move altered in any piece is unmapped beside a valid signup", async (t) => {
  const f = await moved(t, "one", "two", { kem: { two: true } });
  assert.equal(typeof f.history.value.kemKey, "string");
  await f.guard("three");
  const { placement, later } = moveAlterations(f, f, "two");
  for (const [name, change] of Object.entries({ ...placement, ...later }))
    await t.test(name, () => refusedThen(f, f.proof, change, UNMAPPED));
});

test("a move without a KEM key is altered in the pieces that a KEM key would have set", async (t) => {
  const f = await moved(t, "one", "two");
  assert.equal(f.history.value.kemKey, undefined);
  const { later } = moveAlterations(f, f, "two");
  for (const name of [
    "the journal's KEM key is not the record's",
    "the signed update names a KEM key that is not the journal's",
    "the KEM reservation's result names another key",
    "a second KEM reservation",
  ])
    await t.test(name, () => refusedThen(f, f.proof, later[name], UNMAPPED));
});

test("a move's own fields that no row reads are accepted, and so are a rejected probe, a recovery and the operation's phase", async (t) => {
  const f = await moved(t, "one", "two");
  const bookkeeping = async () => {
    for (const [namespace, key] of [
      ["migration:history", f.history.key],
      ["migration:operations", `migrate:${f.did}`],
    ])
      await f.db.set(namespace, key, {
        ...(await f.db.get(namespace, key)),
        lastError: "Error",
        lastErrorMessage: "a reply was lost",
        requestedPlcOp: f.history.value.plcOp,
      });
  };
  await t.test("bookkeeping and the requested update", () =>
    f.accepted(bookkeeping),
  );
  await t.test("a probe the destination turned down", () =>
    f.accepted(() =>
      f.db.update(
        "external_operation_attempts",
        { state: "rejected" },
        sql`operation_id = ${f.operationId} AND step = 'probe-target'`,
      ),
    ),
  );
  await t.test("an attempt that holds an operator's recovery", () =>
    f.accepted(() =>
      f.db.update(
        "external_operation_attempts",
        { recovery: JSON.stringify({ action: "retry-if-safe" }) },
        sql`operation_id = ${f.operationId} AND step LIKE 'create-target:%'`,
      ),
    ),
  );
  await t.test("an operation row in another phase", () =>
    f.accepted(() =>
      f.db.update(
        "authority_operations",
        { phase: "migration-complete" },
        sql`id = ${f.operationId}`,
      ),
    ),
  );
});

test("a move altered after its destination was read still answers a host reference first", async (t) => {
  const f = await moved(t, "one", "three", { kem: { three: true } });
  // The proof alone: the guard would first refuse the account placed on `three`.
  await assert.rejects(f.proof("three"), EXISTS);
  const { placement, later } = moveAlterations(f, f, "three");
  for (const [name, change] of Object.entries(placement))
    await t.test(`${name} is unmapped`, () =>
      refusedThen(f, f.proof, change, UNMAPPED),
    );
  for (const [name, change] of Object.entries(later))
    await t.test(`${name} is read after the reference`, () =>
      refusedThen(f, f.proof, change, EXISTS),
    );
});

test("the signup decoder is as strict as before for an account that has not moved", async (t) => {
  const f = await world(t);
  const { did } = f.signups.one;
  const row = async (changes) => {
    const [account] = (await f.db.read("accounts")).filter(
      (item) => item.did === did,
    );
    return { ...JSON.parse(account.data), ...changes };
  };
  await t.test("its row is placed on another host with no move", () =>
    refusedThen(
      f,
      f.proof,
      () => f.db.update("accounts", { pds_id: "two" }, sql`did = ${did}`),
      UNMAPPED,
    ),
  );
  for (const changes of [
    { pdsId: "two" },
    { pdsRevision: 2 },
    { pdsUrl: "https://two.example/" },
  ])
    await t.test(`its data holds ${JSON.stringify(changes)}`, () =>
      refusedThen(
        f,
        f.proof,
        async () =>
          f.db.update(
            "accounts",
            { data: JSON.stringify(await row(changes)) },
            sql`did = ${did}`,
          ),
        UNMAPPED,
      ),
    );
});

test("a move that is unfinished is still unmapped", async (t) => {
  await t.test("the destination's reply to the import is lost", async (sub) => {
    const failures = new Set(["two/com.atproto.repo.importRepo"]);
    const f = await world(sub, { moves: { failures } });
    await assert.rejects(f.moveOwned("one", "two"));
    const [history] = await f.db.list("migration:history");
    assert.notEqual(history.value.phase, "complete");
    await assert.rejects(f.guard("three"), UNMAPPED);
  });
});

test("a row of a move journal that names an operation that is no move is unmapped", async (t) => {
  const f = await world(t);
  const { operationId } = f.signups.one;
  for (const namespace of ["migration:history", "migration:operations"])
    await t.test(`a row of ${namespace} names a signup`, () =>
      f.rolledBack(
        () =>
          f.db.set(namespace, "entry", { authorityOperationId: operationId }),
        UNMAPPED,
      ),
    );
});

test("where an account is placed is read from its custody records and compared with its row", async (t) => {
  const f = await moved(t, "one", "two");
  // The signup decoder with nothing left of its evidence phase but that
  // comparison, and a move that is only placed: the shared function alone.
  const placedOnly = (did) => ({
    byKind: new Map([
      [
        "create",
        {
          ...signupDecoder,
          evidence: async (group, context) => {
            if (group.journals[0].value.did === did)
              assertAccountPlaced(context, did);
          },
        },
      ],
      [
        "managed-migration",
        { ...moveDecoder, operation: () => {}, evidence: async () => {} },
      ],
    ]),
    unreservedByKind: new Map(),
    undecoded: signupDecoder,
  });
  const check = (did) => () =>
    f.db.transact(() => assertOperationsDecoded(f.db, NOBODY, placedOnly(did)));
  const { did } = f.signups.one;
  // Moved to `two`, placed by the move; the other account by its signup.
  await check(did)();
  await check(f.signups.two.did)();
  const [genesis] = (await f.db.read("custody_operations")).filter(
    (row) => row.did === did && JSON.parse(row.operation).prev === null,
  );
  const update = (await f.db.read("custody_operations")).find(
    (row) => row.did === did && row.cid === f.history.value.plcOpCid,
  );
  const refuses = (name, changed, change) =>
    t.test(name, () => refusedThen(f, check(changed), change, UNMAPPED));
  await refuses("its row is on the host it left", did, () =>
    f.db.update("accounts", { pds_id: "one" }, sql`did = ${did}`),
  );
  await refuses("its row names a host that was never its", did, () =>
    f.db.update("accounts", { pds_id: "three" }, sql`did = ${did}`),
  );
  for (const changes of [
    { pdsId: "one" },
    { pdsRevision: 2 },
    { pdsUrl: ELSEWHERE },
    { did: OTHER_ACCOUNT },
  ])
    await refuses(
      `its data holds ${JSON.stringify(changes)}`,
      did,
      async () => {
        const [account] = (await f.db.read("accounts")).filter(
          (row) => row.did === did,
        );
        await f.db.update(
          "accounts",
          { data: JSON.stringify({ ...JSON.parse(account.data), ...changes }) },
          sql`did = ${did}`,
        );
      },
    );
  await refuses(
    "its row is on another host with no move",
    f.signups.two.did,
    () =>
      f.db.update(
        "accounts",
        { pds_id: "one" },
        sql`did = ${f.signups.two.did}`,
      ),
  );
  await refuses("its records have two heads", did, async () => {
    await f.db.insert("custody_operations", { ...update, cid: "another-head" });
    await f.db.insert("custody_history", {
      ...(await historyEventOf(f.db, f.operationId, "signed")),
      id: "another-head-event",
      cid: "another-head",
    });
  });
  await refuses("its records have no head", did, () =>
    f.db.update(
      "custody_operations",
      { operation: JSON.stringify({ prev: update.cid }) },
      sql`did = ${did} AND cid = ${genesis.cid}`,
    ),
  );
});

test("signup reference proof enforces 3-step KEM consistency and accepts legacy 2-step", async (t) => {
  const f = await world(t);
  const opId = f.signups.one.operationId;
  const twoSteps = JSON.stringify(["reserve-signing-key", "create-account"]);
  const delKem = () =>
    f.run(
      sql`DELETE FROM external_operation_attempts WHERE operation_id = ${opId} AND step = 'reserve-kem-key'`,
    );
  const setKem = (result) =>
    f.db.update(
      "external_operation_attempts",
      { result },
      sql`operation_id = ${opId} AND step = 'reserve-kem-key'`,
    );
  const setTwoSteps = () =>
    f.db.update(
      "pds_placement_reservations",
      { target_steps: twoSteps },
      sql`operation_id = ${opId}`,
    );
  await f.rolledBack(delKem, UNMAPPED);
  await f.rolledBack(() => setKem(JSON.stringify({ kemKey: null })), UNMAPPED);
  await f.rolledBack(() => setKem("{bad-json"), UNMAPPED);
  await f.rolledBack(setTwoSteps, UNMAPPED);
  await f.accepted(async () => {
    await setTwoSteps();
    await delKem();
  });
});

test("signup reference proof allows retired replay-safe reserve-kem-key attempts", async (t) => {
  const f = await world(t);
  const [kem] = (await f.db.read("external_operation_attempts")).filter(
    (r) =>
      r.operation_id === f.signups.one.operationId &&
      r.step === "reserve-kem-key",
  );
  const add = (id, delta, result) => () =>
    f.db.insert("external_operation_attempts", {
      ...kem,
      id,
      created_at: kem.created_at + delta,
      result: JSON.stringify(result),
    });
  const retired = { recovery: "replay-safe" };
  await f.accepted(add("prior-ok", -1, retired));
  for (const bad of [{ recovery: "unapplied" }, { ...retired, extra: true }])
    await f.rolledBack(add("prior-bad", -1, bad), UNMAPPED);
  await f.rolledBack(add("trailing-retired", 1, retired), UNMAPPED);
});

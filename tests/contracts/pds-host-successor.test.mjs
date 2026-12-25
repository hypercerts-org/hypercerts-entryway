import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { createPdsOutboundCheckStore } from "../../dist/src/database/drizzle/pds-registry-checks.js";
import {
  createPdsEnrollment,
  hasPdsPolicyEvidence,
} from "../../dist/src/database/drizzle/pds-registry-enrollment.js";
import { createPdsHealthStore } from "../../dist/src/database/drizzle/pds-health.js";
import { createPdsHealthIncidents } from "../../dist/src/database/drizzle/pds-health-incidents.js";
import { createPdsHealthSweep } from "../../dist/src/database/drizzle/pds-health-sweep.js";
import { createMailOutbox } from "../../dist/src/database/drizzle/mail-outbox.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import {
  authorizeRegistryAttempt,
  authorizeRegistryTarget,
} from "../../dist/src/pds/registry-policy.mjs";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  passingRegistryObservation,
  seedRegistry,
} from "../support/registry-fixture.mjs";
import { assertCompletedSignupReferences } from "../../dist/src/database/drizzle/pds-signup-reference-proof.js";
import {
  assertNoPdsHostReferences,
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

/** `stagedHost` seeds "host" already associated under a staged contract, so
 * the mode changes tested from it run staged to stock. */
async function modeFixture(t, options, stagedHost = false) {
  const directory = mkdtempSync(join(tmpdir(), "entryway-successor-"));
  const configuration = await testDatabaseConfiguration(
    join(directory, "authority.sqlite"),
  );
  const db = await openDatabase(configuration),
    peer = db.backend === "postgresql" ? await openDatabase(configuration) : db;
  t.after(async () => {
    if (peer !== db) await peer.close();
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(
    db,
    stagedHost
      ? hosts.map((host) =>
          host.id === "host"
            ? { ...host, stagedIncomingMigration: true }
            : host,
        )
      : hosts,
    options,
  );
  const now = await db.databaseTime();
  let serial = 0;
  const next = (prefix) => `${prefix}-${++serial}`;
  return {
    db,
    peer,
    configuration,
    seeded,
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
      return operationId;
    },
    /** Finish a reservation's operation so it no longer counts as work. */
    finishOperation(operationId) {
      return db.update(
        "authority_operations",
        { state: "complete", pending: false },
        eq(db.tables.authority_operations.id, operationId),
      );
    },
  };
}

test("an unfinished claimed arrival blocks a mode change", async (t) => {
  const fixture = await modeFixture(t);
  await fixture.claimedArrival();
  assert.deepEqual(await unfinishedModeWork(fixture.db, "host"), {
    claimedArrivals: 1,
    reservations: none,
    import: "none",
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
          import: "none",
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
    import: "none",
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
    import: "none",
  });
});

const token = () => randomBytes(32).toString("base64url");
const identity = (host) => ({
  hostId: host.id,
  serviceDid: host.did,
  publicUrl: host.url,
  internalUrl: host.internalUrl,
  order: hosts.indexOf(host),
});
/** Stage a successor of an associated seeded host; secrets default to none. */
function stage(registry, overrides, credentials, expected = 1, key = "stage") {
  return registry.stageHostWithCredentials(
    { host: { ...identity(hosts[0]), ...overrides }, credentials },
    expected,
    key,
  );
}
const rows = async (db, table, hostColumn) =>
  (await db.read(table)).filter((row) => row[hostColumn] === "host");

test("staging a successor leaves the serving revision, lifecycle, policy and health untouched", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const before = {
    host: await seeded.registry.readHost("host"),
    policy: await rows(db, "pds_host_verifier_policies", "host_id"),
    health: await rows(db, "pds_host_health", "host_id"),
  };
  const staged = await stage(seeded.registry, {}, { inboundToken: token() });
  assert.equal(staged.revision, 2);
  const host = await seeded.registry.readHost("host");
  assert.deepEqual(host, {
    ...before.host,
    revision: 2,
    stagedRevision: 2,
  });
  assert.equal(host.activeRevision, 1);
  assert.deepEqual(
    await rows(db, "pds_host_verifier_policies", "host_id"),
    before.policy,
  );
  assert.deepEqual(await rows(db, "pds_host_health", "host_id"), before.health);
  const placement = seeded.placement();
  assert.deepEqual(
    (await seeded.lifecycle.candidates()).map((candidate) => candidate.hostId),
    ["host", "other"],
  );
  assert.ok(await placement.select());
});

for (const [name, change] of [
  ["service DID", { serviceDid: "did:web:changed.example" }],
  ["public URL", { publicUrl: "https://changed.example" }],
  ["internal URL", { internalUrl: "https://internal.changed.example" }],
  ["order", { order: 7 }],
])
  test(`a successor cannot change the host's ${name}`, async (t) => {
    const { seeded } = await modeFixture(t);
    await assert.rejects(
      stage(seeded.registry, change, { inboundToken: token() }),
      /PdsSuccessorIdentityChanged/,
    );
    assert.equal((await seeded.registry.readHost("host")).revision, 1);
  });

test("a successor that changes nothing is refused", async (t) => {
  const { seeded } = await modeFixture(t);
  await assert.rejects(
    stage(seeded.registry, {}, {}),
    /PdsHostRevisionUnchanged/,
  );
  await assert.rejects(
    stage(
      seeded.registry,
      {},
      {
        outboundPassword: seeded.credentials.host.adminPassword,
        inboundToken: seeded.credentials.host.inboundToken,
      },
    ),
    /PdsHostRevisionUnchanged/,
  );
  assert.equal((await seeded.registry.readHost("host")).revision, 1);
});

test("a retired host accepts no successor", async (t) => {
  const { db, seeded } = await modeFixture(t);
  await db.update(
    "pds_hosts",
    { lifecycle: "retired" },
    eq(db.tables.pds_hosts.id, "host"),
  );
  await assert.rejects(
    stage(seeded.registry, {}, { inboundToken: token() }),
    /PdsLifecycleConflict/,
  );
});

test("a stale expected revision is a conflict", async (t) => {
  const { seeded } = await modeFixture(t);
  await assert.rejects(
    stage(seeded.registry, {}, { inboundToken: token() }, 0),
    /PdsHostRevisionConflict/,
  );
  await assert.rejects(
    stage(seeded.registry, {}, { inboundToken: token() }, 2),
    /PdsHostRevisionConflict/,
  );
});

test("omitted secrets carry the active revision's forward", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, credentials } = seeded;
  const inbound = token();
  await stage(registry, {}, { inboundToken: inbound });
  assert.equal(
    await registry.readOutbound("host", 2),
    credentials.host.adminPassword,
  );
  assert.equal(await registry.verifyInbound("host", 2, inbound), true);
  assert.equal(
    await registry.verifyInbound("host", 2, credentials.host.inboundToken),
    false,
  );
  // Superseding the candidate: outbound rotates, inbound stays the active one.
  const outbound = randomBytes(24).toString("base64url");
  await stage(registry, {}, { outboundPassword: outbound }, 2, "second");
  assert.equal(await registry.readOutbound("host", 3), outbound);
  assert.equal(
    await registry.verifyInbound("host", 3, credentials.host.inboundToken),
    true,
  );
  assert.equal(
    await registry.readOutbound("host", 1),
    credentials.host.adminPassword,
  );
  assert.equal((await registry.readHost("host")).activeRevision, 1);
  // A revoked inbound token is carried forward as revoked.
  await registry.revokeInbound("host", 1);
  await stage(registry, {}, { outboundPassword: token() }, 3, "third");
  assert.equal(
    await registry.verifyInbound("host", 4, credentials.host.inboundToken),
    false,
  );
  const carried = (await db.read("pds_host_credentials")).find(
    (row) => row.host_id === "host" && row.revision === 4,
  );
  assert.notEqual(carried.inbound_revoked_at, null);
});

test("a revoked inbound token cannot be supplied again", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, credentials } = seeded;
  const revoked = credentials.host.inboundToken;
  await registry.revokeInbound("host", 1);
  const before = {
    host: await registry.readHost("host"),
    credentials: await db.read("pds_host_credentials"),
    revisions: await db.read("pds_host_revisions"),
  };
  await assert.rejects(
    stage(registry, {}, { inboundToken: revoked, outboundPassword: token() }),
    /PdsInboundCredentialConflict/,
  );
  assert.deepEqual(await registry.readHost("host"), before.host);
  assert.deepEqual(await db.read("pds_host_credentials"), before.credentials);
  assert.deepEqual(await db.read("pds_host_revisions"), before.revisions);
  // Omitting the token still carries the revocation forward.
  await stage(registry, {}, { outboundPassword: token() }, 1, "carry");
  assert.equal(await registry.verifyInbound("host", 2, revoked), false);
});

test("a token revoked on an older, no longer active revision stays revoked", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, credentials, enrollment } = seeded;
  const revoked = credentials.host.inboundToken;
  await registry.revokeInbound("host", 1);
  const receiptId = await checkedCandidate(seeded);
  await enrollment.promote("host", promotion(receiptId));
  assert.equal((await registry.readHost("host")).activeRevision, 2);
  await assert.rejects(
    stage(
      registry,
      {},
      { inboundToken: revoked, outboundPassword: token() },
      2,
      "revive",
    ),
    /PdsInboundCredentialConflict/,
  );
  assert.equal((await registry.readHost("host")).revision, 2);
  assert.equal(await registry.verifyInbound("host", 2, revoked), false);
});

test("revoking a superseded revision revokes its token on the active successor", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, credentials, enrollment } = seeded;
  const shared = credentials.host.inboundToken;
  // The successor keeps the same inbound token and rotates only the password.
  const receiptId = await checkedCandidate(
    seeded,
    {},
    {
      outboundPassword: token(),
    },
  );
  await enrollment.promote("host", promotion(receiptId));
  assert.equal((await registry.readHost("host")).activeRevision, 2);
  assert.equal(await registry.verifyInbound("host", 2, shared), true);
  assert.deepEqual(await registry.revokeInbound("host", 1), { revoked: true });
  assert.equal(await registry.verifyInbound("host", 1, shared), false);
  assert.equal(await registry.verifyInbound("host", 2, shared), false);
  // Repeating the revocation, from any revision, remains a success.
  assert.deepEqual(await registry.revokeInbound("host", 2), { revoked: true });
  // Another host's identical token text is a different digest and unaffected.
  const rows = await db.read("pds_host_credentials");
  assert.equal(
    rows
      .filter((row) => row.host_id === "host")
      .every((row) => row.inbound_revoked_at !== null),
    true,
  );
  assert.equal(
    rows
      .filter((row) => row.host_id === "other")
      .every((row) => row.inbound_revoked_at === null),
    true,
  );
});

test("revoking the active revision revokes its token on the superseded one", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, credentials, enrollment } = seeded;
  const shared = credentials.host.inboundToken;
  const receiptId = await checkedCandidate(
    seeded,
    {},
    {
      outboundPassword: token(),
    },
  );
  await enrollment.promote("host", promotion(receiptId));
  await registry.revokeInbound("host", 2);
  assert.equal(await registry.verifyInbound("host", 1, shared), false);
  assert.equal(await registry.verifyInbound("host", 2, shared), false);
});

test("revoking again finishes a partially revoked host", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, credentials, enrollment } = seeded;
  const shared = credentials.host.inboundToken;
  const receiptId = await checkedCandidate(
    seeded,
    {},
    {
      outboundPassword: token(),
    },
  );
  await enrollment.promote("host", promotion(receiptId));
  await registry.revokeInbound("host", 2);
  // Simulate data revoked only on the older revision before this sweep existed.
  await db.update(
    "pds_host_credentials",
    { inbound_revoked_at: null },
    and(
      eq(db.tables.pds_host_credentials.host_id, "host"),
      eq(db.tables.pds_host_credentials.revision, 2),
    ),
  );
  assert.equal(await registry.verifyInbound("host", 2, shared), true);
  // Re-revoking the already revoked revision still revokes every same-digest row.
  assert.deepEqual(await registry.revokeInbound("host", 1), { revoked: true });
  assert.equal(await registry.verifyInbound("host", 2, shared), false);
  const stored = await db.read("pds_host_credentials");
  assert.equal(
    stored
      .filter((row) => row.host_id === "host")
      .every((row) => row.inbound_revoked_at !== null),
    true,
  );
  assert.equal(
    await registry.verifyInbound("other", 1, credentials.other.inboundToken),
    true,
  );
});

test("revoking a token leaves a different token on another revision valid", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, credentials, enrollment } = seeded;
  const rotated = token();
  const receiptId = await checkedCandidate(
    seeded,
    {},
    {
      inboundToken: rotated,
    },
  );
  await enrollment.promote("host", promotion(receiptId));
  await registry.revokeInbound("host", 1);
  assert.equal(
    await registry.verifyInbound("host", 1, credentials.host.inboundToken),
    false,
  );
  assert.equal(await registry.verifyInbound("host", 2, rotated), true);
});

test("an exact replay returns the staged successor and a changed secret conflicts", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry } = seeded;
  const inbound = token();
  const staged = await stage(
    registry,
    {},
    { inboundToken: inbound },
    1,
    "replay",
  );
  assert.deepEqual(
    await stage(registry, {}, { inboundToken: inbound }, 1, "replay"),
    staged,
  );
  assert.equal((await registry.readHost("host")).revision, 2);
  await assert.rejects(
    stage(registry, {}, { inboundToken: token() }, 1, "replay"),
    /PdsHostIdempotencyConflict/,
  );
  await assert.rejects(
    stage(
      registry,
      {},
      { inboundToken: inbound, outboundPassword: token() },
      1,
      "replay",
    ),
    /PdsHostIdempotencyConflict/,
  );
});

test("supplied secrets may not collide with another host's credentials", async (t) => {
  const { seeded } = await modeFixture(t);
  await assert.rejects(
    stage(
      seeded.registry,
      {},
      { inboundToken: seeded.credentials.other.inboundToken },
    ),
    /PdsInboundCredentialConflict/,
  );
  await assert.rejects(
    stage(
      seeded.registry,
      {},
      { outboundPassword: seeded.credentials.other.inboundToken },
    ),
    /PdsInboundCredentialConflict/,
  );
  assert.equal((await seeded.registry.readHost("host")).revision, 1);
});

test("the alias guard accepts a host's own earlier revisions and still refuses another host's identity", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry } = seeded;
  await stage(registry, {}, { inboundToken: token() }, 1, "first");
  await stage(registry, {}, { inboundToken: token() }, 2, "second");
  assert.equal((await registry.readHost("host")).revision, 3);
  const fresh = (overrides) =>
    registry.stageHostWithCredentials(
      {
        host: {
          hostId: "fresh",
          serviceDid: "did:web:fresh.example",
          publicUrl: "https://fresh.example",
          internalUrl: "https://internal.fresh.example",
          order: 5,
          ...overrides,
        },
        credentials: { outboundPassword: token(), inboundToken: token() },
      },
      0,
      `fresh-${Object.keys(overrides).join("-") || "ok"}`,
    );
  for (const overrides of [
    { serviceDid: hosts[0].did },
    { publicUrl: hosts[0].url },
    { internalUrl: hosts[0].internalUrl },
  ])
    await assert.rejects(fresh(overrides), /PdsEnrollmentAliasConflict/);
  assert.equal((await fresh({})).revision, 1);
});

test("an unassociated host still needs both secrets", async (t) => {
  const { seeded } = await modeFixture(t);
  for (const credentials of [
    {},
    { inboundToken: token() },
    { outboundPassword: token() },
  ])
    await assert.rejects(
      seeded.registry.stageHostWithCredentials(
        {
          host: {
            hostId: "fresh",
            serviceDid: "did:web:fresh.example",
            publicUrl: "https://fresh.example",
            internalUrl: "https://internal.fresh.example",
            order: 5,
          },
          credentials,
        },
        0,
        "fresh",
      ),
      /InvalidPdsRegistryCredential/,
    );
});

test("a mode change is refused while blocking work exists and allowed without", async (t) => {
  const fixture = await modeFixture(t);
  const { seeded } = fixture;
  await fixture.claimedArrival();
  await assert.rejects(
    stage(seeded.registry, { stagedIncomingMigration: true }, {}),
    /PdsModeChangeBlocked/,
  );
  assert.equal((await seeded.registry.readHost("host")).revision, 1);
  // A credential-only successor is not a mode change.
  await stage(seeded.registry, {}, { inboundToken: token() }, 1, "credential");
  await fixture.db.update(
    "arrivals",
    {
      active: 0,
      did_root: null,
      deactivated_at: 1,
      bound_at: 2,
      activation_method: "fixture",
      completed_at: 3,
    },
    eq(fixture.db.tables.arrivals.pds_id, "host"),
  );
  const staged = await stage(
    seeded.registry,
    { stagedIncomingMigration: true },
    {},
    2,
    "mode",
  );
  assert.equal(staged.stagedIncomingMigration, true);
  assert.equal(
    (await seeded.registry.readHostRevision("host", 1)).stagedIncomingMigration,
    false,
  );
});

test("a candidate is checked under the active policy and its receipt is readable", async (t) => {
  const { seeded } = await modeFixture(t);
  const { checks, registry } = seeded;
  await stage(registry, {}, { inboundToken: token() });
  const { attemptId } = await checks.begin("host", 2);
  const receipt = await checks.complete(
    "host",
    2,
    attemptId,
    passingRegistryObservation,
  );
  assert.equal(receipt.reason, "ok");
  const status = await checks.status("host");
  assert.equal(status.last.receiptId, attemptId);
  assert.equal(status.last.revision, 2);
  // The serving revision is no longer the checked one.
  await assert.rejects(checks.begin("host", 1), /PdsHostRevisionConflict/);
});

test("a restaged unassociated host whose policy is on the old revision cannot begin a check", async (t) => {
  const origin = "https://fresh.example";
  const internal = "https://internal.fresh.example";
  const verifier = {
    targets: new Map(
      [
        ...hosts.flatMap((host) => [host.url, host.internalUrl]),
        origin,
        internal,
      ].map((value) => [new URL(value).origin, ["127.0.0.1"]]),
    ),
    ca: Buffer.from("fixture"),
  };
  const { seeded } = await modeFixture(t, { verifier });
  const stageFresh = (expected, key) =>
    seeded.registry.stageHostWithCredentials(
      {
        host: {
          hostId: "fresh",
          serviceDid: "did:web:fresh.example",
          publicUrl: origin,
          internalUrl: internal,
          order: 5,
        },
        credentials: { outboundPassword: token(), inboundToken: token() },
      },
      expected,
      key,
    );
  await stageFresh(0, "fresh-1");
  await seeded.checks.begin("fresh", 1);
  await stageFresh(1, "fresh-2");
  await assert.rejects(
    seeded.checks.begin("fresh", 2),
    /PdsVerifierPolicyConflict/,
  );
});

test("policy transitions and reauthorization are refused while a candidate is pending", async (t) => {
  const { seeded } = await modeFixture(t);
  await stage(seeded.registry, {}, { inboundToken: token() });
  for (const version of [1, 2])
    await assert.rejects(
      seeded.checks.transitionPolicy("host", version, 1, "replacement"),
      /PdsHostRevisionConflict/,
    );
  for (const revision of [1, 2])
    await assert.rejects(
      seeded.enrollment.reauthorize("host", {
        revision,
        policyGeneration: 1,
        receiptId: "00000000-0000-4000-8000-000000000000",
        idempotencyKey: `reauthorize-${revision}`,
      }),
      /PdsEnrollmentConflict/,
    );
});

test("concurrent stages from one revision admit exactly one", async (t) => {
  const { peer, seeded } = await modeFixture(t);
  const other = createPdsRegistry(peer, seeded.keyring, () => seeded.trust);
  const results = await Promise.allSettled([
    stage(seeded.registry, {}, { inboundToken: token() }, 1, "left"),
    stage(other, {}, { inboundToken: token() }, 1, "right"),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.match(
    results.find((result) => result.status === "rejected").reason.message,
    /PdsHostRevisionConflict/,
  );
  assert.equal((await seeded.registry.readHost("host")).revision, 2);
});

const withdrawal = (revision, commandKey) => ({ revision, commandKey });

test("withdrawing a candidate restores the active revision as the staged one and is idempotent", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, enrollment, checks } = seeded;
  await stage(registry, {}, { inboundToken: token() });
  const { attemptId } = await checks.begin("host", 2);
  await checks.complete("host", 2, attemptId, passingRegistryObservation);
  assert.equal((await checks.status("host")).last.receiptId, attemptId);
  const before = await registry.readHost("host");
  const result = await enrollment.withdraw("host", withdrawal(2, "withdraw"));
  assert.deepEqual(result, { ...before, stagedRevision: 1 });
  assert.equal(result.revision, 2);
  assert.deepEqual(
    await enrollment.withdraw("host", withdrawal(2, "withdraw")),
    result,
  );
  assert.deepEqual(await registry.readHost("host"), result);
  assert.equal((await checks.status("host")).last, null);
  assert.equal(
    (await db.read("pds_host_lifecycle_events")).filter(
      (row) => row.command_key === "withdraw",
    ).length,
    1,
  );
  // The command key is bound to its request.
  await assert.rejects(
    enrollment.withdraw("host", withdrawal(3, "withdraw")),
    /PdsLifecycleConflict/,
  );
  await assert.rejects(
    seeded.lifecycle.transition(
      "host",
      "drain",
      1,
      result.lifecycleVersion,
      "withdraw",
    ),
    /PdsLifecycleConflict/,
  );
});

test("a withdrawal needs a pending candidate of the named revision", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, enrollment } = seeded;
  await assert.rejects(
    enrollment.withdraw("host", withdrawal(2, "nothing-pending")),
    /PdsEnrollmentConflict/,
  );
  await stage(registry, {}, { inboundToken: token() });
  await assert.rejects(
    enrollment.withdraw("host", withdrawal(3, "wrong-revision")),
    /PdsEnrollmentConflict/,
  );
  await assert.rejects(
    enrollment.withdraw("missing", withdrawal(2, "unknown-host")),
    /PdsEnrollmentConflict/,
  );
  await assert.rejects(
    enrollment.withdraw("host", withdrawal(1, "active-revision")),
    /InvalidPdsEnrollmentRequest/,
  );
  assert.equal((await registry.readHost("host")).stagedRevision, 2);
  await enrollment.withdraw("host", withdrawal(2, "withdraw"));
  await assert.rejects(
    enrollment.withdraw("host", withdrawal(2, "again")),
    /PdsEnrollmentConflict/,
  );
});

test("a withdrawn candidate can be neither checked nor enrolled", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, enrollment, checks } = seeded;
  await stage(registry, {}, { inboundToken: token() });
  await enrollment.withdraw("host", withdrawal(2, "withdraw"));
  await assert.rejects(checks.begin("host", 2), /PdsHostRevisionConflict/);
  await assert.rejects(
    enrollment.attest("host", {
      revision: 2,
      receiptId: "00000000-0000-4000-8000-000000000000",
      idempotencyKey: "attest-withdrawn",
      emptyStock: true,
      manifestApplied: true,
      callbackCredentialApplied: true,
      restartedBeforeCheck: true,
    }),
    /PdsEnrollmentConflict/,
  );
  // Staging again supersedes it with the next revision number.
  assert.equal(
    (await stage(registry, {}, { inboundToken: token() }, 2, "again")).revision,
    3,
  );
});

test("after a withdrawal the active revision is checked, reauthorized and managed again", async (t) => {
  let fingerprint = "policy-1";
  const { seeded } = await modeFixture(t, {
    policy: (revision) =>
      revision.hostId === "host" ? fingerprint : "policy-other",
  });
  const { registry, enrollment, checks, lifecycle } = seeded;
  await stage(registry, {}, { inboundToken: token() });
  await enrollment.withdraw("host", withdrawal(2, "withdraw"));
  // revision 2 > staged 1 = active 1.
  fingerprint = "policy-2";
  const policy = await checks.transitionPolicy("host", 1, 1, fingerprint);
  assert.deepEqual(policy, { revision: 1, generation: 2, fingerprint });
  assert.deepEqual(
    (await lifecycle.candidates()).map((candidate) => candidate.hostId),
    ["other"],
  );
  const { attemptId } = await checks.begin("host", 1);
  await checks.complete("host", 1, attemptId, passingRegistryObservation);
  const status = await checks.status("host");
  assert.equal(status.last.receiptId, attemptId);
  await enrollment.reauthorize("host", {
    revision: 1,
    policyGeneration: 2,
    receiptId: attemptId,
    idempotencyKey: "reauthorize-after-withdraw",
  });
  // Health samples are bound to the policy generation: sample again.
  const revision = await registry.readHostRevision("host", 1);
  for (let pass = 0; pass < 2; pass++)
    await seeded.health.complete(
      await seeded.health.claim(
        "host",
        1,
        30_000,
        0,
        seeded.policyFor(revision),
      ),
      { publicOk: true, internalOk: true },
    );
  assert.deepEqual(
    (await lifecycle.candidates()).map((candidate) => candidate.hostId),
    ["host", "other"],
  );
  let current = await registry.readHost("host");
  const drained = await lifecycle.transition(
    "host",
    "drain",
    1,
    current.lifecycleVersion,
    "drain",
  );
  assert.equal(drained.lifecycle, "draining");
  const enabled = await lifecycle.transition(
    "host",
    "enable",
    1,
    drained.lifecycleVersion,
    "enable",
  );
  assert.equal(enabled.lifecycle, "enabled");
  current = await registry.readHost("host");
  assert.equal(current.revision, 2);
  assert.equal(current.stagedRevision, 1);
});

const unusedReceipt = "00000000-0000-4000-8000-000000000000";
const promotion = (receiptId, overrides = {}) => ({
  revision: 2,
  receiptId,
  idempotencyKey: "promote",
  configurationApplied: true,
  restartedBeforeCheck: true,
  ...overrides,
});
/** Stage a successor, run its outbound check and return the receipt id. */
async function checkedCandidate(
  seeded,
  overrides = {},
  credentials = { inboundToken: token() },
  expected = 1,
  key = "stage",
) {
  const candidate = await stage(
    seeded.registry,
    overrides,
    credentials,
    expected,
    key,
  );
  const { attemptId } = await seeded.checks.begin("host", candidate.revision);
  await seeded.checks.complete(
    "host",
    candidate.revision,
    attemptId,
    passingRegistryObservation,
  );
  return attemptId;
}
const sampleUnder = async (seeded, version, passes = 1) => {
  const revision = await seeded.registry.readHostRevision("host", version);
  for (let pass = 0; pass < passes; pass++)
    await seeded.health.complete(
      await seeded.health.claim(
        "host",
        version,
        30_000,
        0,
        seeded.policyFor(revision),
      ),
      { publicOk: true, internalOk: true },
    );
};
const candidateIds = async (seeded) =>
  (await seeded.lifecycle.candidates()).map((candidate) => candidate.hostId);

test("promotion serves the candidate without touching lifecycle and waits for health under it", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, enrollment } = seeded;
  const receiptId = await checkedCandidate(seeded);
  const before = await registry.readHost("host");
  const [policyBefore] = await rows(
    db,
    "pds_host_verifier_policies",
    "host_id",
  );
  const result = await enrollment.promote("host", promotion(receiptId));
  assert.deepEqual(result, {
    hostId: "host",
    revision: 2,
    previousRevision: 1,
    changes: ["inbound"],
    lifecycle: "enabled",
  });
  assert.deepEqual(await registry.readHost("host"), {
    ...before,
    activeRevision: 2,
  });
  const [policy] = await rows(db, "pds_host_verifier_policies", "host_id");
  assert.deepEqual(policy, { ...policyBefore, revision: 2 });
  const events = (await db.read("pds_host_enrollment_events")).filter(
    (event) => event.host_id === "host" && event.revision === 2,
  );
  assert.deepEqual(
    events.map((event) => event.kind),
    ["promote"],
  );
  assert.equal(
    await db.transact(async () =>
      hasPdsPolicyEvidence(
        db,
        "host",
        2,
        (await registry.readManifest("host", 2)).fingerprint,
        policy,
      ),
    ),
    true,
  );
  assert.equal((await db.read("pds_host_lifecycle_events")).length, 2);
  // Placement waits for two passing samples under the promoted revision.
  assert.deepEqual(await candidateIds(seeded), ["other"]);
  await sampleUnder(seeded, 2);
  assert.deepEqual(await candidateIds(seeded), ["other"]);
  await sampleUnder(seeded, 2);
  assert.deepEqual(await candidateIds(seeded), ["host", "other"]);
  assert.equal(
    (await registry.readHost("host")).lifecycleVersion,
    before.lifecycleVersion,
  );
});

test("a promotion replays by key and a different request under that key conflicts", async (t) => {
  const { seeded } = await modeFixture(t);
  const { enrollment } = seeded;
  const receiptId = await checkedCandidate(seeded);
  const first = await enrollment.promote("host", promotion(receiptId));
  assert.deepEqual(
    await enrollment.promote("host", promotion(receiptId)),
    first,
  );
  await assert.rejects(
    enrollment.promote("host", promotion(unusedReceipt)),
    /PdsEnrollmentConflict/,
  );
  // A new key finds nothing left to promote.
  await assert.rejects(
    enrollment.promote(
      "host",
      promotion(receiptId, { idempotencyKey: "again" }),
    ),
    /PdsEnrollmentConflict/,
  );
});

test("a promotion needs this revision's fresh, passing, current receipt", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { enrollment, checks } = seeded;
  const receiptId = await checkedCandidate(seeded);
  const refused = (input) =>
    assert.rejects(enrollment.promote("host", input), /PdsEnrollmentConflict/);
  await refused(promotion(unusedReceipt, { idempotencyKey: "wrong-id" }));
  await refused(promotion(receiptId, { revision: 3, idempotencyKey: "other" }));
  await refused(
    promotion(receiptId, { configurationApplied: false, idempotencyKey: "a" }),
  );
  await refused(
    promotion(receiptId, { restartedBeforeCheck: false, idempotencyKey: "b" }),
  );
  await refused(
    promotion(receiptId, { modeDeclared: false, idempotencyKey: "c" }),
  );
  const checksTable = db.tables.pds_host_checks;
  // Expired.
  await db.update(
    "pds_host_checks",
    { receipt_expires_at: (await db.databaseTime()) - 1 },
    eq(checksTable.host_id, "host"),
  );
  await refused(promotion(receiptId, { idempotencyKey: "expired" }));
  // Superseded by a later check.
  const { attemptId } = await checks.begin("host", 2);
  await refused(promotion(receiptId, { idempotencyKey: "superseded" }));
  // A failing observation.
  await checks.complete("host", 2, attemptId, {
    ...passingRegistryObservation,
    adminOk: false,
    reason: "admin-rejected",
  });
  await refused(promotion(attemptId, { idempotencyKey: "failed" }));
  assert.equal((await seeded.registry.readHost("host")).activeRevision, 1);
  // A passing receipt is enough once it is current.
  const retry = await checks.begin("host", 2);
  await checks.complete("host", 2, retry.attemptId, passingRegistryObservation);
  const result = await enrollment.promote(
    "host",
    promotion(retry.attemptId, { idempotencyKey: "retry" }),
  );
  assert.equal(result.revision, 2);
});

test("a receipt for another revision cannot promote", async (t) => {
  const { seeded } = await modeFixture(t);
  const { enrollment, registry, checks } = seeded;
  await checkedCandidate(seeded);
  // The serving revision's receipt belongs to revision 1.
  await stage(registry, {}, { inboundToken: token() }, 2, "second");
  const { attemptId } = await checks.begin("host", 3);
  await checks.complete("host", 3, attemptId, passingRegistryObservation);
  await assert.rejects(
    enrollment.promote("host", promotion(attemptId)),
    /PdsEnrollmentConflict/,
  );
  assert.equal(
    (await enrollment.promote("host", promotion(attemptId, { revision: 3 })))
      .revision,
    3,
  );
});

test("concurrent promotions admit one result and the other replays or conflicts", async (t) => {
  const { peer, seeded } = await modeFixture(t);
  const receiptId = await checkedCandidate(seeded);
  const otherRegistry = createPdsRegistry(
    peer,
    seeded.keyring,
    () => seeded.trust,
  );
  const other = createPdsEnrollment(
    peer,
    otherRegistry,
    createPdsOutboundCheckStore(peer, () => seeded.trust, seeded.policyFor),
  );
  const same = await Promise.all([
    seeded.enrollment.promote("host", promotion(receiptId)),
    other.promote("host", promotion(receiptId)),
  ]);
  assert.deepEqual(same[0], same[1]);
  assert.equal((await seeded.registry.readHost("host")).activeRevision, 2);
  const again = await modeFixture(t);
  const second = await checkedCandidate(again.seeded);
  const peerEnrollment = createPdsEnrollment(
    again.peer,
    createPdsRegistry(
      again.peer,
      again.seeded.keyring,
      () => again.seeded.trust,
    ),
    createPdsOutboundCheckStore(
      again.peer,
      () => again.seeded.trust,
      again.seeded.policyFor,
    ),
  );
  const results = await Promise.allSettled([
    again.seeded.enrollment.promote(
      "host",
      promotion(second, { idempotencyKey: "left" }),
    ),
    peerEnrollment.promote(
      "host",
      promotion(second, { idempotencyKey: "right" }),
    ),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.match(
    results.find((result) => result.status === "rejected").reason.message,
    /PdsEnrollmentConflict/,
  );
});

test("the mode declaration is present exactly when the mode changes", async (t) => {
  const { seeded } = await modeFixture(t);
  const { enrollment } = seeded;
  const credentialOnly = await checkedCandidate(seeded);
  await assert.rejects(
    enrollment.promote(
      "host",
      promotion(credentialOnly, { modeDeclared: true }),
    ),
    /PdsModeDeclarationMismatch/,
  );
  await enrollment.promote("host", promotion(credentialOnly));
  const modeChange = await checkedCandidate(
    seeded,
    { stagedIncomingMigration: true },
    {},
    2,
    "mode",
  );
  const request = { revision: 3, idempotencyKey: "mode" };
  await assert.rejects(
    enrollment.promote("host", promotion(modeChange, request)),
    /PdsModeDeclarationMismatch/,
  );
  const result = await enrollment.promote(
    "host",
    promotion(modeChange, { ...request, modeDeclared: true }),
  );
  assert.deepEqual(result.changes, ["mode"]);
  assert.equal(
    (await seeded.registry.readHostRevision("host", 3)).stagedIncomingMigration,
    true,
  );
  assert.equal(
    (await seeded.registry.readHostRevision("host", 2)).stagedIncomingMigration,
    false,
  );
});

test("a mode change that gained blocking work after staging is refused at promotion", async (t) => {
  const fixture = await modeFixture(t);
  const { seeded } = fixture;
  const receiptId = await checkedCandidate(
    seeded,
    { stagedIncomingMigration: true },
    {},
  );
  await fixture.claimedArrival();
  await assert.rejects(
    seeded.enrollment.promote(
      "host",
      promotion(receiptId, { modeDeclared: true }),
    ),
    /PdsModeChangeBlocked/,
  );
  const host = await seeded.registry.readHost("host");
  assert.equal(host.activeRevision, 1);
  assert.equal((await seeded.checks.status("host")).last.receiptId, receiptId);
  // Credential-only promotions are not refused for unfinished work.
  const credential = await checkedCandidate(
    seeded,
    {},
    { inboundToken: token() },
    2,
    "credential",
  );
  assert.equal(
    (
      await seeded.enrollment.promote(
        "host",
        promotion(credential, { revision: 3, idempotencyKey: "credential" }),
      )
    ).revision,
    3,
  );
});

const finishedArrival = {
  active: 0,
  did_root: null,
  deactivated_at: 1,
  bound_at: 2,
  activation_method: "fixture",
  completed_at: 3,
};
const directions = [
  { name: "stock to staged", staged: false },
  { name: "staged to stock", staged: true },
];

for (const { name, staged } of directions)
  test(`the mode declaration is required and forbidden accordingly, ${name}`, async (t) => {
    const { seeded } = await modeFixture(t, undefined, staged);
    const { enrollment } = seeded;
    // A credential-only successor keeps the saved mode explicit.
    const credentialOnly = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: staged },
      { inboundToken: token() },
    );
    await assert.rejects(
      enrollment.promote(
        "host",
        promotion(credentialOnly, { modeDeclared: true }),
      ),
      /PdsModeDeclarationMismatch/,
    );
    await enrollment.promote("host", promotion(credentialOnly));
    const modeChange = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: !staged },
      {},
      2,
      "mode",
    );
    const request = { revision: 3, idempotencyKey: "mode" };
    await assert.rejects(
      enrollment.promote("host", promotion(modeChange, request)),
      /PdsModeDeclarationMismatch/,
    );
    assert.equal((await seeded.registry.readHost("host")).activeRevision, 2);
    const result = await enrollment.promote(
      "host",
      promotion(modeChange, { ...request, modeDeclared: true }),
    );
    assert.deepEqual(result.changes, ["mode"]);
    const served = await seeded.registry.readHostRevision("host", 3);
    assert.equal(served.stagedIncomingMigration, !staged);
  });

const blockers = [
  {
    name: "a claimed arrival",
    add: (fixture) => fixture.claimedArrival(),
    finish: (fixture) =>
      fixture.db.update(
        "arrivals",
        finishedArrival,
        eq(fixture.db.tables.arrivals.pds_id, "host"),
      ),
  },
  ...purposes.flatMap((purpose) =>
    ["reserved", "dispatched"].map((state) => ({
      name: `a ${state} ${purpose} reservation`,
      add: async (fixture) => {
        fixture.operationId = await fixture.reservation(
          purpose,
          state,
          "pending",
        );
      },
      finish: (fixture) => fixture.finishOperation(fixture.operationId),
    })),
  ),
];

for (const { name, staged } of directions)
  for (const blocker of blockers)
    test(`${name}: ${blocker.name} refuses the mode change at promotion until it finishes`, async (t) => {
      const fixture = await modeFixture(t, undefined, staged);
      const { seeded } = fixture;
      const receiptId = await checkedCandidate(
        seeded,
        { stagedIncomingMigration: !staged },
        {},
      );
      await blocker.add(fixture);
      const promote = () =>
        seeded.enrollment.promote(
          "host",
          promotion(receiptId, { modeDeclared: true }),
        );
      await assert.rejects(promote(), /PdsModeChangeBlocked/);
      // Atomic: nothing moved and the receipt is still the current one.
      const host = await seeded.registry.readHost("host");
      assert.equal(host.activeRevision, 1);
      assert.equal(host.stagedRevision, 2);
      assert.equal(
        (await seeded.checks.status("host")).last.receiptId,
        receiptId,
      );
      assert.deepEqual(
        (await fixture.db.read("pds_host_enrollment_events")).filter(
          (event) => event.kind === "promote",
        ),
        [],
      );
      await blocker.finish(fixture);
      const result = await promote();
      assert.deepEqual(result.changes, ["mode"]);
      assert.equal((await seeded.registry.readHost("host")).activeRevision, 2);
    });

/** The claim step of an incoming arrival as submit-handoff performs it inside
 * one authority transaction: reserve and re-offer the saved pin (naming a
 * changed destination rather than an unavailable one), then record the claim
 * on the arrival. `node` is the connection that claims. */
async function claimOffer(fixture, node, arrival, saved) {
  const claim = await createOperationOwnershipStore(node).acquire({
    resource: `arrival:${arrival.did}:${randomBytes(4).toString("hex")}`,
    kind: "incoming-arrival",
    requestDigest: "c".repeat(64),
    workerId: "worker",
    leaseMs: 60_000,
  });
  const placement = fixture.seeded.placement(node);
  return node.transact(async () => {
    try {
      await placement.reserve(
        claim,
        "incoming-arrival",
        "d".repeat(64),
        ["incoming-reservation"],
        "host",
      );
      const current = await placement.offer("host", saved.revision);
      if (current.stagedIncomingMigration !== saved.staged)
        throw new Error("PdsLifecycleIneligible");
    } catch (error) {
      if (error.message !== "PdsLifecycleIneligible") throw error;
      const active = await placement.resolve("host");
      throw new Error(
        active &&
          (active.revision !== saved.revision ||
            active.stagedIncomingMigration !== saved.staged)
          ? "ArrivalDestinationChanged"
          : "PdsLifecycleIneligible",
      );
    }
    await node.update(
      "arrivals",
      { claim_operation_id: claim.operationId, did_root: arrival.did },
      eq(node.tables.arrivals.operation_id, arrival.operation_id),
    );
  });
}
const unclaimedOffer = async (fixture, staged) => {
  await fixture.arrival({ staged_incoming_migration: staged });
  return (await fixture.db.read("arrivals"))[0];
};
const arrivalState = async (db) => ({
  claimed: (await db.read("arrivals"))[0].claim_operation_id !== null,
  reservations: (await db.read("pds_placement_reservations")).length,
});

for (const { name, staged } of directions) {
  test(`${name}: a claim committed first blocks the promotion`, async (t) => {
    const fixture = await modeFixture(t, undefined, staged);
    const { seeded } = fixture;
    const arrival = await unclaimedOffer(fixture, staged);
    const receiptId = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: !staged },
      {},
    );
    await claimOffer(fixture, fixture.peer, arrival, { revision: 1, staged });
    await assert.rejects(
      seeded.enrollment.promote(
        "host",
        promotion(receiptId, { modeDeclared: true }),
      ),
      /PdsModeChangeBlocked/,
    );
    assert.equal((await seeded.registry.readHost("host")).activeRevision, 1);
    assert.deepEqual(await arrivalState(fixture.db), {
      claimed: true,
      reservations: 1,
    });
  });

  test(`${name}: a promotion committed first refuses the claim as a changed destination`, async (t) => {
    const fixture = await modeFixture(t, undefined, staged);
    const { seeded } = fixture;
    const arrival = await unclaimedOffer(fixture, staged);
    const receiptId = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: !staged },
      {},
    );
    await seeded.enrollment.promote(
      "host",
      promotion(receiptId, { modeDeclared: true }),
    );
    // Refused before the promoted revision is healthy, and after.
    for (const samples of [0, 2]) {
      await sampleUnder(seeded, 2, samples);
      await assert.rejects(
        claimOffer(fixture, fixture.peer, arrival, { revision: 1, staged }),
        { message: "ArrivalDestinationChanged" },
      );
    }
    assert.deepEqual(await arrivalState(fixture.db), {
      claimed: false,
      reservations: 0,
    });
  });
}

// Both nodes start together, so the store decides the order. Whichever commits
// first, the other must observe it: a claim then blocks the promotion, or the
// promotion then refuses the claim. The sequential cases above pin each order.
test("a claim racing a mode-change promotion on two connections admits exactly one", async (t) => {
  const outcomes = [];
  for (const [round, promoteFirst] of [
    [1, true],
    [2, false],
    [3, true],
  ]) {
    const fixture = await modeFixture(t);
    const { seeded } = fixture;
    const arrival = await unclaimedOffer(fixture, false);
    const receiptId = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: true },
      {},
    );
    const promote = () =>
      seeded.enrollment.promote(
        "host",
        promotion(receiptId, { modeDeclared: true }),
      );
    const claim = () =>
      claimOffer(fixture, fixture.peer, arrival, {
        revision: 1,
        staged: false,
      });
    const settled = await Promise.allSettled(
      promoteFirst ? [promote(), claim()] : [claim(), promote()],
    );
    const [promoted, claimed] = promoteFirst
      ? settled
      : [settled[1], settled[0]];
    const state = await arrivalState(fixture.db);
    const active = (await seeded.registry.readHost("host")).activeRevision;
    if (promoted.status === "fulfilled") {
      assert.equal(claimed.status, "rejected", `round ${round}`);
      assert.equal(claimed.reason.message, "ArrivalDestinationChanged");
      assert.equal(active, 2);
      assert.deepEqual(state, { claimed: false, reservations: 0 });
      outcomes.push("promoted-first");
    } else {
      assert.match(promoted.reason.message, /PdsModeChangeBlocked/);
      assert.equal(claimed.status, "fulfilled", `round ${round}`);
      assert.equal(active, 1);
      assert.deepEqual(state, { claimed: true, reservations: 1 });
      outcomes.push("claimed-first");
    }
  }
  assert.equal(outcomes.length, 3);
});

for (const { name, staged } of directions)
  test(`${name}: an unclaimed offer is refused after the change and fresh preparation waits for health under it`, async (t) => {
    const fixture = await modeFixture(t, undefined, staged);
    const { seeded } = fixture;
    const placement = seeded.placement();
    const offered = await placement.offer("host");
    assert.deepEqual(
      [offered.revision, offered.stagedIncomingMigration],
      [1, staged],
    );
    const receiptId = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: !staged },
      {},
    );
    await seeded.enrollment.promote(
      "host",
      promotion(receiptId, { modeDeclared: true }),
    );
    const refused = (...args) =>
      assert.rejects(placement.offer(...args), /PdsLifecycleIneligible/);
    // Health is not carried forward: the pin and a fresh offer are both
    // refused until two passing samples under the promoted revision.
    await refused("host", 1);
    await refused("host");
    await sampleUnder(seeded, 2, 1);
    await refused("host");
    await sampleUnder(seeded, 2, 1);
    await refused("host", 1);
    const fresh = await placement.offer("host");
    assert.deepEqual(
      [fresh.revision, fresh.stagedIncomingMigration],
      [2, !staged],
    );
    assert.deepEqual(await placement.offer("host", 2), fresh);
    const active = await placement.resolve("host");
    assert.deepEqual(
      [active.revision, active.stagedIncomingMigration],
      [2, !staged],
    );
  });

/** Registry stores on a connection opened after the first one: a restart. */
async function restarted(t, fixture) {
  const db = await openDatabase(fixture.configuration);
  t.after(() => db.close());
  const { seeded } = fixture;
  const registry = createPdsRegistry(db, seeded.keyring, () => seeded.trust);
  const checks = createPdsOutboundCheckStore(
    db,
    () => seeded.trust,
    seeded.policyFor,
  );
  return {
    db,
    registry,
    checks,
    enrollment: createPdsEnrollment(db, registry, checks),
    placement: seeded.placement(db),
    async sample(passes) {
      const revision = await registry.readHostRevision("host", 2);
      const health = createPdsHealthStore(db);
      for (let pass = 0; pass < passes; pass++)
        await health.complete(
          await health.claim("host", 2, 30_000, 0, seeded.policyFor(revision)),
          { publicOk: true, internalOk: true },
        );
    },
  };
}

for (const { name, staged } of directions)
  test(`${name}: the candidate, the refusal and the promoted state survive reopening the database`, async (t) => {
    const fixture = await modeFixture(t, undefined, staged);
    const { seeded } = fixture;
    const receiptId = await checkedCandidate(
      seeded,
      { stagedIncomingMigration: !staged },
      {},
    );
    await fixture.claimedArrival();
    // A reopened database still holds the candidate and its receipt, and
    // still refuses the promotion while the claimed arrival is unfinished.
    const first = await restarted(t, fixture);
    const candidate = await first.registry.readHost("host");
    assert.deepEqual(
      [candidate.activeRevision, candidate.stagedRevision],
      [1, 2],
    );
    assert.equal((await first.checks.status("host")).last.receiptId, receiptId);
    await assert.rejects(
      first.enrollment.promote(
        "host",
        promotion(receiptId, { modeDeclared: true }),
      ),
      /PdsModeChangeBlocked/,
    );
    await fixture.db.update(
      "arrivals",
      finishedArrival,
      eq(fixture.db.tables.arrivals.pds_id, "host"),
    );
    const second = await restarted(t, fixture);
    await second.enrollment.promote(
      "host",
      promotion(receiptId, { modeDeclared: true }),
    );
    // After another reopening the promoted state and its refusals are the same.
    const third = await restarted(t, fixture);
    assert.equal((await third.registry.readHost("host")).activeRevision, 2);
    const refused = (...args) =>
      assert.rejects(third.placement.offer(...args), /PdsLifecycleIneligible/);
    await refused("host", 1);
    await refused("host");
    await third.sample(2);
    await refused("host", 1);
    const fresh = await third.placement.offer("host");
    assert.deepEqual(
      [fresh.revision, fresh.stagedIncomingMigration],
      [2, !staged],
    );
    // Replaying the promotion after a reopening returns the same result.
    const fourth = await restarted(t, fixture);
    assert.equal(
      (
        await fourth.enrollment.promote(
          "host",
          promotion(receiptId, { modeDeclared: true }),
        )
      ).revision,
      2,
    );
  });

test("a withdrawn candidate cannot be promoted", async (t) => {
  const { seeded } = await modeFixture(t);
  const receiptId = await checkedCandidate(seeded);
  await seeded.enrollment.withdraw("host", withdrawal(2, "withdraw"));
  await assert.rejects(
    seeded.enrollment.promote("host", promotion(receiptId)),
    /PdsEnrollmentConflict/,
  );
  assert.equal((await seeded.registry.readHost("host")).activeRevision, 1);
});

test("a promotion leaves the health sweep anchored at the promotion", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const contacts = {
    fleet: "fleet@example.test",
    hosts: { host: "host@example.test", other: "other@example.test" },
  };
  const incidents = createPdsHealthIncidents(
    db,
    createMailOutbox(db),
    contacts,
  );
  const sweep = createPdsHealthSweep(db, incidents);
  const receiptId = await checkedCandidate(seeded);
  await seeded.enrollment.promote("host", promotion(receiptId));
  const events = db.tables.pds_host_enrollment_events;
  // Backdate everything earlier than the promotion and the old samples.
  const old = (await db.databaseTime()) - 90_000;
  await db.update(
    "pds_host_enrollment_events",
    { created_at: old },
    eq(events.kind, "associate"),
  );
  await db.update(
    "pds_host_health",
    { observed_at: old, monitor_observed_at: old },
    eq(db.tables.pds_host_health.host_id, "host"),
  );
  await sweep.run();
  assert.equal(await incidents.status("host"), null);
  await db.update(
    "pds_host_enrollment_events",
    { created_at: (await db.databaseTime()) - 45_000 },
    eq(events.kind, "promote"),
  );
  await sweep.run();
  assert.equal((await incidents.status("host")).cause, "monitoring-stale");
});

test("host references map an account on a promoted revision and not one on a candidate", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const account = (revision) => ({
    did: `did:plc:${"b".repeat(24)}`,
    email: "promoted@example.test",
    handle: "promoted.example.test",
    pds_id: "host",
    status: "active",
    sequence: 1,
    data: JSON.stringify({
      pdsId: "host",
      pdsUrl: "https://host.example",
      pdsRevision: revision,
    }),
  });
  const receiptId = await checkedCandidate(seeded);
  await db.insert("accounts", account(2));
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "other")),
    /PdsEnrollmentReferencesUnmapped/,
  );
  await seeded.enrollment.promote("host", promotion(receiptId));
  await db.transact(() => assertNoPdsHostReferences(db, "other"));
  await assert.rejects(
    db.transact(() => assertNoPdsHostReferences(db, "host")),
    /PdsEnrollmentReferencesExist/,
  );
});

test("a promoted revision is reauthorized on the promotion as its base, including a staged one", async (t) => {
  let fingerprint = "policy-1";
  const { seeded } = await modeFixture(t, {
    policy: (revision) =>
      revision.hostId === "host" ? fingerprint : "policy-other",
  });
  const { enrollment, checks, lifecycle } = seeded;
  const receiptId = await checkedCandidate(
    seeded,
    { stagedIncomingMigration: true },
    {},
  );
  await enrollment.promote(
    "host",
    promotion(receiptId, { modeDeclared: true }),
  );
  fingerprint = "policy-2";
  await checks.transitionPolicy("host", 2, 1, fingerprint);
  assert.deepEqual(await candidateIds(seeded), ["other"]);
  const { attemptId } = await checks.begin("host", 2);
  await checks.complete("host", 2, attemptId, passingRegistryObservation);
  await assert.rejects(
    enrollment.reauthorize("host", {
      revision: 2,
      policyGeneration: 2,
      receiptId: unusedReceipt,
      idempotencyKey: "wrong-receipt",
    }),
    /PdsEnrollmentConflict/,
  );
  await enrollment.reauthorize("host", {
    revision: 2,
    policyGeneration: 2,
    receiptId: attemptId,
    idempotencyKey: "reauthorize-promoted",
  });
  await sampleUnder(seeded, 2, 2);
  assert.deepEqual(
    (await lifecycle.candidates()).map((candidate) => candidate.hostId),
    ["host", "other"],
  );
});

const policyOf = (seeded) => (revision) => seeded.policyFor(revision);

test("a settled account on the old revision resolves and authorizes on the promoted one", async (t) => {
  const { seeded } = await modeFixture(t);
  const { enrollment, credentials } = seeded;
  const placement = seeded.placement();
  const outbound = token();
  const receiptId = await checkedCandidate(
    seeded,
    {},
    { outboundPassword: outbound },
  );
  // The candidate has no evidence and is not served.
  assert.equal(await placement.resolveCurrent("host", 2), undefined);
  await enrollment.promote("host", promotion(receiptId));
  for (const saved of [1, 2]) {
    const current = await placement.resolveCurrent("host", saved);
    assert.equal(current.revision, 2);
    assert.equal(current.did, "did:web:host.example");
    const authorized = await placement.resolveAuthenticatedCurrent(
      "host",
      saved,
      policyOf(seeded),
    );
    assert.equal(authorized.revision, 2);
    assert.equal(authorized.did, "did:web:host.example");
  }
  // Admin calls use the serving revision's credential, not the saved one's.
  assert.equal(
    (await placement.resolveMigration("host", 2)).adminPassword,
    outbound,
  );
  assert.equal(
    (await placement.resolveMigration("host", 1)).adminPassword,
    credentials.host.adminPassword,
  );
  // Saved work stays pinned: the old revision no longer authorizes (B4).
  assert.equal(
    await placement.resolveAuthenticated("host", 1, policyOf(seeded)),
    undefined,
  );
  assert.equal(
    (await placement.resolveAuthenticated("host", 2, policyOf(seeded)))
      .revision,
    2,
  );
});

test("account resolution refuses revisions without evidence, newer ones, other hosts and retired hosts", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { enrollment } = seeded;
  const placement = seeded.placement();
  // Revision 2 is superseded before it is ever served.
  await stage(seeded.registry, {}, { inboundToken: token() }, 1, "skipped");
  const receiptId = await checkedCandidate(
    seeded,
    {},
    { inboundToken: token() },
    2,
    "served",
  );
  await enrollment.promote("host", promotion(receiptId, { revision: 3 }));
  assert.equal((await placement.resolveCurrent("host", 1)).revision, 3);
  assert.equal((await placement.resolveCurrent("host", 3)).revision, 3);
  for (const saved of [0, 2, 4, 1.5, Number.NaN])
    assert.equal(await placement.resolveCurrent("host", saved), undefined);
  assert.equal(
    await placement.resolveAuthenticatedCurrent("host", 2, policyOf(seeded)),
    undefined,
  );
  assert.equal(
    await placement.resolveAuthenticatedCurrent("host", 4, policyOf(seeded)),
    undefined,
  );
  // Another host's revision never satisfies this host's lineage.
  assert.equal(
    (await placement.resolveCurrent("other", 1)).did,
    "did:web:other.example",
  );
  assert.equal(await placement.resolveCurrent("other", 3), undefined);
  assert.equal(await placement.resolveCurrent("missing", 1), undefined);
  // Serve "other" at revision 4 without ever evidencing its revision 3, a
  // revision "host" did serve: only the host filter separates them.
  for (const [expected, key] of [
    [1, "other-2"],
    [2, "other-3"],
    [3, "other-4"],
  ])
    await seeded.registry.stageHostWithCredentials(
      {
        host: identity(hosts[1]),
        credentials: { inboundToken: token() },
      },
      expected,
      key,
    );
  const { attemptId } = await seeded.checks.begin("other", 4);
  await seeded.checks.complete(
    "other",
    4,
    attemptId,
    passingRegistryObservation,
  );
  await enrollment.promote("other", {
    ...promotion(attemptId, { revision: 4 }),
    idempotencyKey: "promote-other",
  });
  assert.equal((await seeded.registry.readHost("other")).activeRevision, 4);
  assert.equal(
    (await db.read("pds_host_enrollment_events")).some(
      (event) =>
        event.host_id === "other" &&
        event.revision === 3 &&
        ["associate", "promote"].includes(event.kind),
    ),
    false,
  );
  assert.equal(await placement.resolveCurrent("other", 3), undefined);
  assert.equal(
    await placement.resolveAuthenticatedCurrent("other", 3, policyOf(seeded)),
    undefined,
  );
  assert.equal((await placement.resolveCurrent("other", 4)).revision, 4);
  // The authenticated form still needs the matching policy.
  assert.equal(
    await placement.resolveAuthenticatedCurrent(
      "host",
      1,
      () => "other-policy",
    ),
    undefined,
  );
  await db.update(
    "pds_hosts",
    { lifecycle: "retired" },
    eq(db.tables.pds_hosts.id, "host"),
  );
  assert.equal(await placement.resolveCurrent("host", 1), undefined);
  assert.equal(
    await placement.resolveAuthenticatedCurrent("host", 1, policyOf(seeded)),
    undefined,
  );
});

test("associated resources list the serving revision only and follow a mode change of a path URL", async (t) => {
  const pathHost = {
    id: "host",
    did: "did:web:host.example",
    url: "https://host.example/pds",
    internalUrl: "https://internal.host.example",
  };
  const directory = mkdtempSync(join(tmpdir(), "entryway-resources-"));
  const db = await openDatabase(
    await testDatabaseConfiguration(join(directory, "authority.sqlite")),
  );
  t.after(async () => {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const seeded = await seedRegistry(db, [pathHost, hosts[1]]);
  const placement = seeded.placement();
  const advertised = async () =>
    (await placement.associatedResources()).map((resource) => [
      resource.id,
      resource.revision,
      resource.protectedResource,
    ]);
  assert.deepEqual(await advertised(), [
    ["host", 1, "https://host.example"],
    ["other", 1, "https://other.example"],
  ]);
  const candidate = await seeded.registry.stageHostWithCredentials(
    {
      host: {
        hostId: "host",
        serviceDid: pathHost.did,
        publicUrl: pathHost.url,
        internalUrl: pathHost.internalUrl,
        order: 0,
        stagedIncomingMigration: true,
      },
      credentials: {},
    },
    1,
    "mode",
  );
  // A candidate is not advertised.
  assert.equal((await advertised())[0][1], 1);
  const { attemptId } = await seeded.checks.begin("host", candidate.revision);
  await seeded.checks.complete(
    "host",
    candidate.revision,
    attemptId,
    passingRegistryObservation,
  );
  await seeded.enrollment.promote(
    "host",
    promotion(attemptId, { modeDeclared: true }),
  );
  assert.deepEqual(await advertised(), [
    ["host", 2, "https://host.example/pds"],
    ["other", 1, "https://other.example"],
  ]);
  // The audience is the frozen service DID of both revisions.
  assert.equal((await placement.resolveCurrent("host", 1)).did, pathHost.did);
});

test("each composition root resolves settled accounts with the host and saved work with its pin", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const placement = seeded.placement();
  const receiptId = await checkedCandidate(seeded);
  await seeded.enrollment.promote("host", promotion(receiptId));
  const calls = [];
  const recording = new Proxy(placement, {
    get(target, name) {
      const value = target[name];
      return typeof value === "function"
        ? (...args) => {
            calls.push(name);
            return value.apply(target, args);
          }
        : value;
    },
  });
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const accounts = await createAccounts({
    db,
    placement: recording,
    registryVerifier: seeded.verifier,
    config: {
      plcRecoveryKeyDid: offline.did(),
      plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
  });
  const row = {
    pdsId: "host",
    pdsRevision: 1,
    pdsUrl: "https://host.example/",
  };
  calls.length = 0;
  assert.equal((await accounts.resourceFor(row)).revision, 2);
  assert.deepEqual(calls, ["resolveCurrent"]);
  calls.length = 0;
  assert.equal((await accounts.pdsFor(row)).revision, 2);
  assert.deepEqual(calls, ["resolveAuthenticatedCurrent"]);
  // Saved work keeps the pinned resolvers; the root text is the contract.
  const source = (path) =>
    readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  for (const path of [
    "src/compose-incoming-arrival.mjs",
    "src/features/pds-migration/move-between-pds.mjs",
    "src/features/account-registration/create-account.ts",
    "src/features/external-migration/import-account.ts",
    "src/plc/operations.ts",
  ])
    assert.doesNotMatch(
      source(path),
      /resolve(Current|AuthenticatedCurrent|LiveAssociated)\b/,
    );
  assert.match(
    source("src/compose-incoming-arrival.mjs"),
    /placement\.resolveMigration\(/,
  );
  // In-progress registration, import and signing-key reservations resolve the
  // revision they saved.
  assert.match(
    source("src/features/account-registration/create-account.ts"),
    /placement\.resolve\(pdsId, saved\?\.revision\)/,
  );
  assert.match(
    source("src/features/external-migration/import-account.ts"),
    /placement\.resolve\(\s*reserved\.host_id,\s*reserved\.revision/,
  );
  assert.match(
    source("src/plc/operations.ts"),
    /placement\.resolve\(\s*reservation\.host_id,\s*reservation\.revision,?\s*\)/,
  );
  assert.match(
    source("src/pds/registry-policy.mjs"),
    /placement\.resolveAuthenticated\(/,
  );
  assert.doesNotMatch(
    source("src/pds/registry-policy.mjs"),
    /resolveAuthenticatedCurrent/,
  );
});

/** A registration reserved on the serving revision, with the first dispatch it
 * would make. `node` is the connection that dispatches. */
async function reservedRegistration(seeded, db, node = db) {
  const claim = await createOperationOwnershipStore(db).acquire({
    resource: "account:saved-work",
    kind: "registration",
    requestDigest: "a".repeat(64),
    workerId: "worker",
    leaseMs: 60_000,
  });
  const reservation = await seeded
    .placement(db)
    .reserve(claim, "registration", "d".repeat(64), ["create-account"]);
  assert.equal(reservation.revision, 1);
  return {
    claim,
    reservation,
    placement: seeded.placement(node),
    dispatch: {
      step: "create-account",
      target: reservation.public_target,
      method: "com.atproto.server.createAccount",
      intentDigest: "b".repeat(64),
    },
  };
}
const promoteCredentialOnly = async (seeded) => {
  const receiptId = await checkedCandidate(seeded);
  const result = await seeded.enrollment.promote("host", promotion(receiptId));
  assert.deepEqual(result.changes, ["inbound"]);
};
const savedWork = async (db) => ({
  reservation: (await db.read("pds_placement_reservations"))[0],
  attempts: (await db.read("external_operation_attempts")).length,
  phase: (await db.read("authority_operations"))[0].phase,
});

test("a registration reserved before a credential-only promotion is refused at first dispatch", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const saved = await reservedRegistration(seeded, db);
  await promoteCredentialOnly(seeded);
  // The promoted revision serves and is healthy: only the pin refuses.
  await sampleUnder(seeded, 2, 2);
  assert.deepEqual(await candidateIds(seeded), ["host", "other"]);
  const begin = () =>
    saved.placement.beginFirstDispatch(
      saved.claim,
      saved.reservation.id,
      saved.dispatch,
    );
  // The refusal is recorded and replays unchanged.
  assert.deepEqual(await begin(), { kind: "refused" });
  assert.deepEqual(await begin(), { kind: "refused" });
  const after = await savedWork(db);
  assert.equal(after.reservation.state, "refused");
  assert.equal(after.reservation.revision, 1);
  assert.equal(after.attempts, 0);
  assert.equal(after.phase, "placement-refused");
});

// A smoke test: the two calls are started together but the order in which the
// store commits them is not controlled, so each round records the outcome it
// got and every outcome must satisfy the pin. It does not prove that both
// orders occurred; the deterministic cases are the sequential tests above.
test("smoke: promotion started alongside the first dispatch never dispatches under the promoted revision", async (t) => {
  const outcomes = [];
  for (const [round, promoteFirst] of [
    [1, true],
    [2, false],
    [3, true],
  ]) {
    const { db, peer, seeded } = await modeFixture(t);
    const saved = await reservedRegistration(seeded, db, peer);
    const receiptId = await checkedCandidate(seeded);
    const begin = () =>
      saved.placement.beginFirstDispatch(
        saved.claim,
        saved.reservation.id,
        saved.dispatch,
      );
    const promote = () =>
      seeded.enrollment.promote("host", promotion(receiptId));
    const [first, second] = await Promise.all(
      promoteFirst ? [promote(), begin()] : [begin(), promote()],
    );
    const outcome = promoteFirst ? second : first;
    outcomes.push(outcome.kind);
    assert.equal((await seeded.registry.readHost("host")).activeRevision, 2);
    const raced = await savedWork(db);
    assert.equal(raced.reservation.revision, 1, `round ${round}`);
    if (outcome.kind === "dispatched") {
      // The dispatch committed before the promotion: one marker, pinned to A.
      assert.equal(raced.reservation.state, "dispatched");
      assert.equal(raced.attempts, 1);
    } else {
      assert.deepEqual(outcome, { kind: "refused" });
      assert.equal(raced.reservation.state, "refused");
      assert.equal(raced.attempts, 0);
    }
    // Once the promoted revision is healthy no later call can dispatch under it.
    await sampleUnder(seeded, 2, 2);
    const later = await begin();
    assert.equal(
      later.kind,
      outcome.kind === "dispatched" ? "existing" : "refused",
    );
    assert.deepEqual(await savedWork(db), raced);
  }
  assert.equal(
    outcomes.every((kind) => ["dispatched", "refused"].includes(kind)),
    true,
    outcomes.join(),
  );
});

test("a dispatched reservation on the old revision is refused by authorization without a request", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const saved = await reservedRegistration(seeded, db);
  const dispatched = await saved.placement.beginFirstDispatch(
    saved.claim,
    saved.reservation.id,
    saved.dispatch,
  );
  assert.equal(dispatched.kind, "dispatched");
  const old = await seeded.registry.readHostRevision("host", 1);
  const pinned = {
    id: "host",
    revision: 1,
    url: old.publicUrl,
    internalUrl: old.internalUrl,
    did: old.serviceDid,
  };
  const authorize = () =>
    authorizeRegistryTarget(saved.placement, seeded.verifier, pinned);
  assert.equal((await authorize()).revision, 1);
  await promoteCredentialOnly(seeded);
  await sampleUnder(seeded, 2, 2);
  const before = await savedWork(db);
  await assert.rejects(authorize(), { code: "PdsVerifierPolicyConflict" });
  let marked = 0;
  await assert.rejects(
    authorizeRegistryAttempt(
      db,
      saved.placement,
      seeded.verifier,
      pinned,
    )(saved.claim, saved.dispatch, async () => {
      marked++;
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  assert.equal(marked, 0);
  // Fail closed and pending: nothing was rewritten, released or sent.
  assert.deepEqual(await savedWork(db), before);
  assert.equal(before.reservation.state, "dispatched");
  assert.equal((await db.read("authority_operations"))[0].pending, true);
});

test("revoking the active token also revokes it on a pending successor that carries it", async (t) => {
  const { seeded } = await modeFixture(t);
  const { registry, enrollment, credentials } = seeded;
  const carried = credentials.host.inboundToken;
  // The successor changes only the outbound password and carries the token.
  const receiptId = await checkedCandidate(
    seeded,
    {},
    { outboundPassword: token() },
  );
  assert.equal(await registry.verifyInbound("host", 2, carried), true);
  await registry.revokeInbound("host", 1);
  assert.equal(await registry.verifyInbound("host", 1, carried), false);
  assert.equal(await registry.verifyInbound("host", 2, carried), false);
  await enrollment.promote("host", promotion(receiptId));
  assert.equal((await registry.readHost("host")).activeRevision, 2);
  assert.equal(await registry.verifyInbound("host", 2, carried), false);
});

test("a candidate cannot be promoted back onto a token revoked on the active revision", async (t) => {
  const { db, seeded } = await modeFixture(t);
  const { registry, enrollment, credentials } = seeded;
  const carried = credentials.host.inboundToken;
  const receiptId = await checkedCandidate(
    seeded,
    {},
    { outboundPassword: token() },
  );
  // Revocation that predates the sweep: only the active revision is marked.
  await db.update(
    "pds_host_credentials",
    { inbound_revoked_at: await db.databaseTime() },
    eq(db.tables.pds_host_credentials.revision, 1),
  );
  const before = {
    host: await registry.readHost("host"),
    credentials: await db.read("pds_host_credentials"),
    events: await db.read("pds_host_enrollment_events"),
    policy: await rows(db, "pds_host_verifier_policies", "host_id"),
  };
  await assert.rejects(enrollment.promote("host", promotion(receiptId)), {
    message: "PdsInboundCredentialConflict",
  });
  assert.deepEqual(await registry.readHost("host"), before.host);
  assert.deepEqual(await db.read("pds_host_credentials"), before.credentials);
  assert.deepEqual(await db.read("pds_host_enrollment_events"), before.events);
  assert.deepEqual(
    await rows(db, "pds_host_verifier_policies", "host_id"),
    before.policy,
  );
  assert.equal(await registry.verifyInbound("host", 2, carried), true);
});

test("the signup reference proof maps a registration on a promoted revision and refuses one on a candidate", async (t) => {
  const { createAccounts } =
    await import("../../dist/src/compose-accounts.mjs");
  const { Secp256k1Keypair } = await import("@atproto/crypto");
  const { default: https } = await import("node:https");
  const { EventEmitter } = await import("node:events");
  const { Readable } = await import("node:stream");
  const { db, seeded } = await modeFixture(t);
  await promoteCredentialOnly(seeded);
  await sampleUnder(seeded, 2, 2);
  const signer = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const signingKey = await Secp256k1Keypair.create();
  t.mock.method(https, "request", (url, _options, respond) => {
    const request = new EventEmitter();
    request.write = () => true;
    request.end = () =>
      queueMicrotask(() => {
        const { pathname } = new URL(url);
        let result = {};
        if (pathname.endsWith("reserveSigningKey"))
          result = { signingKey: signingKey.did() };
        else if (pathname.endsWith("reserveKemKey"))
          result = { kemKey: signingKey.did() };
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
      plcRotationKeyHex: Buffer.from(await signer.export()).toString("hex"),
      plcUrl: "https://plc.example",
      handleDomains: [".example"],
    },
    placement: seeded.placement(db),
    registryVerifier: seeded.verifier,
  });
  accounts.plcClient.getAuditableLog = async () => {
    throw Object.assign(new Error("offline"), { status: 503 });
  };
  const account = await accounts.create({
    email: "alice@example.test",
    handle: "alice.example",
    pdsId: "host",
    pdsSelection: "explicit",
  });
  assert.equal(account.pdsId, "host");
  const [reservation] = await db.read("pds_placement_reservations");
  assert.equal(reservation.revision, 2);
  // Completed on the promoted stock revision: the history maps.
  await db.transact(() => assertNoPdsHostReferences(db, "other"));
  // The same registration saved on a staged candidate has no association.
  await stage(seeded.registry, {}, { inboundToken: token() }, 2, "candidate");
  const events = await db.read("pds_host_enrollment_events");
  assert.equal(
    events.some(
      (event) =>
        event.host_id === "host" &&
        event.revision === 3 &&
        ["associate", "promote"].includes(event.kind),
    ),
    false,
  );
  const [saved] = await db.read("key_value_state", {
    where: eq(
      db.tables.key_value_state.namespace,
      "registration:host-references",
    ),
  });
  await assert.rejects(
    db.transact(async () => {
      await db.update(
        "pds_placement_reservations",
        { revision: 3 },
        eq(db.tables.pds_placement_reservations.id, reservation.id),
      );
      await db.update(
        "key_value_state",
        { value: JSON.stringify({ ...JSON.parse(saved.value), revision: 3 }) },
        eq(db.tables.key_value_state.key, saved.key),
      );
      const [row] = await db.read("accounts");
      await db.update(
        "accounts",
        { data: JSON.stringify({ ...JSON.parse(row.data), pdsRevision: 3 }) },
        eq(db.tables.accounts.did, row.did),
      );
      await assert.rejects(assertNoPdsHostReferences(db, "other"), {
        message: "PdsEnrollmentReferencesUnmapped",
      });
      throw new Error("rollback-candidate-registration");
    }),
    /rollback-candidate-registration/,
  );
  // Only the signup proof can refuse here: no account or journal is touched.
  const proof = (hostId) =>
    assertCompletedSignupReferences(
      db,
      hostId,
      new Set(),
      new Set(),
      (value) => value,
      (value) => value,
    );
  await db.transact(() => proof("other"));
  await assert.rejects(
    db.transact(async () => {
      await db.update(
        "pds_placement_reservations",
        { revision: 3 },
        eq(db.tables.pds_placement_reservations.id, reservation.id),
      );
      await db.update(
        "key_value_state",
        { value: JSON.stringify({ ...JSON.parse(saved.value), revision: 3 }) },
        eq(db.tables.key_value_state.key, saved.key),
      );
      const [row] = await db.read("accounts");
      await db.update(
        "accounts",
        { data: JSON.stringify({ ...JSON.parse(row.data), pdsRevision: 3 }) },
        eq(db.tables.accounts.did, row.did),
      );
      await assert.rejects(proof("other"), {
        message: "PdsEnrollmentReferencesUnmapped",
      });
      throw new Error("rollback-proof-only");
    }),
    /rollback-proof-only/,
  );
  // A candidate that shares the reserved host is refused as referenced.
  await assert.rejects(
    db.transact(() => proof("host")),
    { message: "PdsEnrollmentReferencesExist" },
  );
  // Each departure from the completed registration shape stays unmapped.
  const state = (namespace, key, value) =>
    db.insert("key_value_state", {
      namespace,
      key,
      value: JSON.stringify(value),
    });
  const journal = async () => {
    const [row] = await db.read("key_value_state", {
      where: eq(db.tables.key_value_state.namespace, "operations"),
    });
    return row;
  };
  const touch =
    (table, value, column = "operation_id") =>
    () =>
      db.update(
        table,
        value,
        eq(db.tables[table][column], reservation.operation_id),
      );
  const date = { $date: "2025-01-01T00:00:00.000Z" };
  const mutations = {
    "the reservation purpose": touch(
      "pds_placement_reservations",
      {
        purpose: "migration",
      },
      "operation_id",
    ),
    "unparsable target steps": touch("pds_placement_reservations", {
      target_steps: "{",
    }),
    "missing target steps": touch("pds_placement_reservations", {
      target_steps: JSON.stringify(["create-account"]),
    }),
    "an unfinished operation": () =>
      db.update(
        "authority_operations",
        { state: "running" },
        eq(db.tables.authority_operations.id, reservation.operation_id),
      ),
    "an unexpected attempt method": touch("external_operation_attempts", {
      method: "com.atproto.server.deleteAccount",
    }),
    "an unacknowledged attempt": touch("external_operation_attempts", {
      state: "dispatched",
    }),
    "an attempt for another target": touch("external_operation_attempts", {
      target: "https://elsewhere.example",
    }),
    "an attempt with an unknown step": async () => {
      await db.update(
        "external_operation_attempts",
        { step: "constructor" },
        eq(
          db.tables.external_operation_attempts.operation_id,
          reservation.operation_id,
        ),
      );
    },
    "a signed event without Entryway provenance": () =>
      db.update(
        "custody_history",
        { provenance: "directory-observed-publication" },
        eq(db.tables.custody_history.kind, "signed"),
      ),
    "a signed event for another operation": () =>
      db.update(
        "custody_history",
        { operation_id: "other-operation" },
        eq(db.tables.custody_history.kind, "signed"),
      ),
    "a journal with an extra key": async () => {
      const row = await journal();
      await db.update(
        "key_value_state",
        { value: JSON.stringify({ ...JSON.parse(row.value), extra: 1 }) },
        eq(db.tables.key_value_state.key, row.key),
      );
    },
    "a journal that is not complete": async () => {
      const row = await journal();
      await db.update(
        "key_value_state",
        { value: JSON.stringify({ ...JSON.parse(row.value), phase: "x" }) },
        eq(db.tables.key_value_state.key, row.key),
      );
    },
    "a registration identity of another kind": async () => {
      const row = await journal();
      await db.update(
        "key_value_state",
        {
          value: JSON.stringify({
            ...JSON.parse(row.value),
            registrationIdentity: { kind: "other" },
          }),
        },
        eq(db.tables.key_value_state.key, row.key),
      );
    },
    "a registration identity that is not an object": async () => {
      const row = await journal();
      await db.update(
        "key_value_state",
        {
          value: JSON.stringify({
            ...JSON.parse(row.value),
            registrationIdentity: [],
          }),
        },
        eq(db.tables.key_value_state.key, row.key),
      );
    },
    "a host reference with another genesis": async () => {
      await db.update(
        "key_value_state",
        {
          value: JSON.stringify({
            ...JSON.parse(saved.value),
            signedGenesis: { type: "plc_operation" },
          }),
        },
        eq(db.tables.key_value_state.key, saved.key),
      );
    },
    "an unknown state namespace": () =>
      state("inherited", "constructor", { a: 1 }),
    "an inherited state namespace": () => state("constructor", "k", {}),
    "a pending refresh for no journal": () =>
      state("custody:refresh-pending", "did:plc:none", {
        error: "CustodyEvidenceUnavailable",
        operationId: "none",
      }),
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    await assert.rejects(
      db.transact(async () => {
        await mutate();
        await assert.rejects(
          proof("other"),
          { message: "PdsEnrollmentReferencesUnmapped" },
          name,
        );
        throw new Error("rollback-mutation");
      }),
      /rollback-mutation/,
      name,
    );
  }
  // Malformed rows of host-free namespaces are neither parsed nor shape-checked:
  // the proof still passes with each of them written.
  const hostFreeRows = {
    "an invalid one-time-code counter": () => state("otp-limits", "k", -1),
    "an unparsable one-time-code counter": () =>
      db.insert("key_value_state", {
        namespace: "otp-limits",
        key: "k",
        value: "{",
      }),
    "a browser record with another shape": () =>
      state("browser", "k", { csrf: 1, createdAt: date }),
    "an auth flow for another key": () =>
      state("auth-flows", "k", { id: "j", deviceId: "d", createdAt: date }),
    "a device with a bad date": () =>
      state("oauth:devices", "k", {
        ipAddress: "a",
        lastSeenAt: { $date: "never" },
        sessionId: "s",
        userAgent: "u",
      }),
    "a device account for an unknown account": () =>
      state("oauth:device-accounts", "d/did:plc:none", {
        createdAt: date,
        updatedAt: date,
        deviceId: "d",
        did: "did:plc:none",
        membershipId: "m",
      }),
  };
  for (const [name, write] of Object.entries(hostFreeRows)) {
    await assert.rejects(
      db.transact(async () => {
        await write();
        await proof("other");
        throw new Error("rollback-mutation");
      }),
      /rollback-mutation/,
      name,
    );
  }
  // Well-formed rows of the same namespaces pass as well.
  await db.transact(async () => {
    await state("browser", "k", { csrf: "c", createdAt: date });
    await state("auth-flows", "k", { id: "k", deviceId: "d", createdAt: date });
    await state("oauth:devices", "k", {
      ipAddress: "a",
      lastSeenAt: date,
      sessionId: "s",
      userAgent: "u",
    });
    await state("otp-limits", "k", 3);
    await proof("other");
  });
});

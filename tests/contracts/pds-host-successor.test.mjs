import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createPdsRegistry } from "../../dist/src/database/drizzle/pds-registry.js";
import { testDatabaseConfiguration } from "../support/database-fixture.mjs";
import {
  passingRegistryObservation,
  seedRegistry,
} from "../support/registry-fixture.mjs";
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

async function modeFixture(t, options) {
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
  const seeded = await seedRegistry(db, hosts, options);
  const now = await db.databaseTime();
  let serial = 0;
  const next = (prefix) => `${prefix}-${++serial}`;
  return {
    db,
    peer,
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
    { active: 0, did_root: null, cancelled_at: 1 },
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
    /Pds/,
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

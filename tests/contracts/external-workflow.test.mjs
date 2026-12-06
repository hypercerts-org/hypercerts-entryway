import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { openDatabase } from "../../dist/src/database/connection.js";
import { createAccounts } from "../../dist/src/compose-accounts.mjs";
import { seedRegistry } from "../support/registry-fixture.mjs";
import { PdsMigrationClient } from "../../dist/src/pds/migration-client.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import {
  query,
  verifiedUser,
  browserSession,
  testDatabaseConfiguration,
} from "../support/database-fixture.mjs";
import assert from "node:assert/strict";
const didKey = (char) => "did:key:zQ3sh" + char.repeat(44);
// A reserveKemKey reply must parse as a real key, so the fake answers one.
const reservedKem = (await P256Keypair.create()).did();
const cid = (char) => "bafyreih" + char.repeat(52);
const heads = {
  initial: cid("a"),
  handoff: cid("b"),
  moved: cid("c"),
  foreign: cid("d"),
  commit: cid("e"),
};
const signed = (prev) => ({
  type: "plc_operation",
  prev,
  sig: "fixture-signature-of-sufficient-length",
  rotationKeys: [didKey("a"), didKey("b")],
  verificationMethods: { atproto: didKey("c") },
  alsoKnownAs: ["at://moved.entryway.test"],
  services: {
    atproto_pds: {
      type: "AtprotoPersonalDataServer",
      endpoint: "https://target.test",
    },
  },
});
import test from "node:test";
import { openTestDatabase } from "../support/database-fixture.mjs";
import {
  createMigrationStartTransactor,
  createMigrationWorkflowStorage,
} from "../../dist/src/database/drizzle/migration-workflow.js";
import { createSnapshotManifestStorage } from "../../dist/src/database/drizzle/migration-snapshot.js";
import {
  ExternalMigrationService,
  FixtureCheckpointPause,
} from "../../dist/src/features/external-migration/import-account.js";

async function fixture({ concreteKey = false, historyStorage = false } = {}) {
  const sqlite = await openDatabase(await testDatabaseConfiguration());
  const host = {
    id: "pds1",
    did: "did:web:target.test",
    url: "https://target.test/",
  };
  const historyHosts = ["a", "b", "c", "next-target"].map((id) => ({
    id,
    did: `did:web:${id}.test`,
    url: `https://${id}.test/`,
  }));
  const seeded = await seedRegistry(sqlite, [
    host,
    ...(historyStorage ? historyHosts : []),
  ]);
  const placement = seeded?.placement(sqlite);

  const ownership = createOperationOwnership({
    store: createOperationOwnershipStore(sqlite),
  });
  const workflows = createMigrationWorkflowStorage(sqlite),
    snapshots = createSnapshotManifestStorage(sqlite);
  const calls = [],
    state = {
      head: heads.initial,
      owner: true,
      payload: true,
      active: false,
      lostReply: false,
      frozen: false,
    };
  const rotation = await Secp256k1Keypair.create({ exportable: true });
  const offline = await Secp256k1Keypair.create();
  const composed = await createAccounts({
    db: sqlite,
    ownership,
    placement,
    registryVerifier: seeded.verifier,
    config: {
      plcRotationKeyHex: Buffer.from(await rotation.export()).toString("hex"),
      plcRecoveryKeyDid: offline.did(),
      plcUrl: "https://plc.test",
    },
  });
  const accounts = composed.storage;
  await verifiedUser(sqlite, "user-1", "owner@example.test");
  await browserSession(
    sqlite,
    "session-1",
    "user-1",
    Date.now(),
    Date.now() + 600_000,
  );
  const originalOwner = accounts.getVerifiedOwner;
  accounts.getVerifiedOwner = (actor) =>
    state.owner ? originalOwner(actor) : null;
  for (const [method, event] of [
    ["reserveExternalMigration", "reserve"],
    ["finalizeImportedAccount", "bind"],
    ["activateImportedAccount", "local-active"],
  ]) {
    const perform = accounts[method];
    accounts[method] = async (...args) => {
      if (method === "activateImportedAccount")
        assert.equal(state.active, true);
      const result = await perform(...args);
      calls.push(event);
      return result;
    };
  }
  if (historyStorage) {
    accounts.reserveExternalMigration = async (input) => {
      calls.push("reserve");
      await sqlite.insert("migration_reservations", {
        workflow_id: input.workflowId,
        did: input.did,
        handle: input.handle,
        email: "owner@example.test",
        user_id: input.userId,
        session_id: input.sessionId,
        target_pds_id: input.targetPdsId,
        target_pds_url: input.targetPdsUrl,
        target_pds_revision: input.targetPdsRevision,
        state: "reserved",
        created_at: new Date().toISOString(),
      });
    };
    accounts.finalizeImportedAccount = async (input) => {
      calls.push("bind");
      await query(
        sqlite,
        "UPDATE migration_reservations SET state=? WHERE workflow_id=?",
        ["placed", input.workflowId],
        "run",
      );
    };
    accounts.activateImportedAccount = async (input) => {
      assert.equal(state.active, true);
      calls.push("local-active");
      await query(
        sqlite,
        "UPDATE migration_reservations SET state=? WHERE workflow_id=?",
        ["complete", input.workflowId],
        "run",
      );
    };
  }
  const source = {
    async status() {
      return { did: input.did, head: state.head, frozen: state.frozen };
    },
    async observePlcHead() {
      return state.head;
    },
    async freezeSource() {
      calls.push("freeze");
      state.frozen = true;
    },
    async captureSnapshot() {
      calls.push("snapshot");
      return {
        carDigest: "a".repeat(64),
        carBytes: 3,
        sourceCommit: heads.commit,
        blobs: [],
      };
    },
    async publishPlcOperation({ cid }) {
      calls.push("handoff");
      assert.equal(cid, heads.handoff);
      state.head = heads.handoff;
      if (state.lostReply) {
        state.lostReply = false;
        throw Error("lost reply");
      }
      return "published";
    },
  };
  const target = {
    async verifySnapshotPayload() {
      calls.push("check-payload");
      if (!state.payload) throw Error("missing payload");
    },
    async reserveTargetRepositoryKey(did, authorizeFirst) {
      calls.push("reserve-key");
      if (!concreteKey) {
        // Controlled key response for workflow-only cases; registry admission
        // and first dispatch still run through the production coordinator.
        const { signingKeyResult } =
          await import("../../dist/src/accounts/operation-ownership.js");
        const result = await ownership.dispatch(
          {
            authorizeFirst,
            step: "external-target-key",
            target: input.targetPdsUrl,
            method: "com.atproto.server.reserveSigningKey",
            intent: { did },
          },
          {
            ...signingKeyResult,
            send: async () => ({ signingKey: didKey("c") }),
            observe: async () => ({ state: "diverged" }),
          },
        );
        return result.signingKey;
      }
      // Exercise the real key-dispatch client, not a storage admission helper.
      const client = new PdsMigrationClient({
        ownership,
        origin: host.url,
        plcUrl: "https://plc.test",
      });
      return client.reserveTargetRepositoryKey(did, authorizeFirst);
    },
    async reserveTargetKemKey(did) {
      calls.push("reserve-kem-key");
      if (!concreteKey) return undefined;
      // The real client against a 0.5.36-like destination (see the fetch stub).
      return new PdsMigrationClient({
        ownership,
        origin: host.url,
        plcUrl: "https://plc.test",
      }).reserveTargetKemKey(did);
    },
    async createInactiveTarget() {
      calls.push("create-target");
      state.head = heads.moved;
      return "created";
    },
    async importRepository() {
      calls.push("import-car");
    },
    async importBlobs() {
      calls.push("import-blobs");
    },
    async verifyInactiveTarget() {
      calls.push("verify-inactive");
      assert.equal(state.active, false);
    },
    async activateTarget() {
      calls.push("activate");
      state.active = true;
    },
  };
  const handoff = {
    async signBoundHandoff() {
      calls.push("sign-handoff");
      return { operation: signed(heads.initial), cid: heads.handoff };
    },
  };
  const moveEndpoints = [];
  const moveTargets = [];
  const signer = {
    keyReference: "test",
    async signMigrationMove({ handle, targetPdsUrl, target }, authorize) {
      assert.equal(handle, "moved.entryway.test");
      moveEndpoints.push(targetPdsUrl);
      moveTargets.push(target);
      const operation = signed(heads.handoff);
      const { sig: _signature, ...facts } = operation;
      await authorize(operation, facts, heads.moved);
      return { operation: signed(heads.handoff), cid: heads.moved };
    },
  };
  const custodyEvents = [];
  const custody = {
    async recordSigned(event) {
      assert.equal(event.provenance, "synthetic-fixture");
      assert.ok(!("sig" in event.operation));
      custodyEvents.push(event);
      calls.push(`custody-${event.kind}`);
    },
    async save(inventory) {
      calls.push("save-custody");
      assert.equal(inventory.did, "did:plc:" + "a".repeat(24));
      assert.equal(inventory.keys.length, 4);
    },
  };
  const oauthIssuerKey = {
    keyReference: `jwk-thumbprint:${"a".repeat(43)}`,
    purpose: "oauth-issuer",
    custodian: "oauth-issuer",
    algorithm: "ES256K",
    fingerprint: `sha256:${"a".repeat(64)}`,
    lifecycle: "active",
  };
  const start = createMigrationStartTransactor(sqlite, accounts);
  const make = (stopAt, targetOverride = target) =>
    new ExternalMigrationService({
      ownership,
      ...(placement ? { placement } : {}),
      transact: (operation) => sqlite.transact(operation),
      workflows,
      snapshots,
      start,
      accounts,
      source,
      target: targetOverride,
      sourceHandoffSigner: handoff,
      plcRotationSigner: signer,
      custody,
      oauthIssuerKey,
      audit() {},
      checkpointObserver: stopAt
        ? async (w) => {
            if (w.phase === stopAt) throw new FixtureCheckpointPause(w.phase);
          }
        : undefined,
    });
  const input = {
    workflowId: "workflow-1",
    did: "did:plc:" + "a".repeat(24),
    ownerUserId: "user-1",
    ownerSessionId: "session-1",
    sourceEmail: "owner@example.test",
    handle: "moved.entryway.test",
    sourcePdsUrl: "https://source.test",
    targetPdsId: "pds1",
    targetPdsUrl: host.url,
    authority: {
      sourceRecoveryKey: didKey("a"),
      rotationAuthorityKey: didKey("b"),
      sourceRepositoryKey: didKey("d"),
      sourcePlcHead: heads.initial,
    },
  };
  return {
    sqlite,
    seeded,
    placement,
    composed,
    accounts,
    custodyEvents,
    moveEndpoints,
    moveTargets,
    target,
    ownership,
    async withOwner(work) {
      const operationId = await workflows.getAuthorityOperationId(
        input.workflowId,
      );
      return ownership.resumePending(
        input.did,
        operationId,
        {
          kind: "external-migration",
          request: {
            workflowId: input.workflowId,
            targetPdsUrl: input.targetPdsUrl,
          },
        },
        () => work(ownership.currentClaim),
      );
    },
    async recover() {
      const pending = await ownership.pendingExternal(input.did);
      assert.ok(pending);
      await ownership.approveRecovery({
        operationId: pending.operationId,
        externalAttemptId: pending.id,
        executionAttemptId: pending.executionAttemptId,
        target: pending.target,
        dispatcherIsolationReference: "fixture:callback-completed",
        upstreamDrainReference: "fixture:no-outstanding-transport",
        action: "retry-if-safe",
      });
    },
    workflows,
    snapshots,
    calls,
    state,
    make,
    input,
    actor: { userId: "user-1", sessionId: "session-1" },
  };
}

test("real service order journals before publication and binds after import", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  assert.equal(
    (await f.make().resume("workflow-1", f.actor)).phase,
    "complete",
  );
  assert.ok(f.calls.indexOf("check-payload") < f.calls.indexOf("handoff"));
  assert.ok(f.calls.indexOf("verify-inactive") < f.calls.indexOf("bind"));
  assert.ok(f.calls.indexOf("save-custody") < f.calls.indexOf("bind"));
  assert.ok(f.calls.indexOf("activate") < f.calls.indexOf("local-active"));
  assert.deepEqual(
    f.custodyEvents.map((event) => [event.kind, event.cid]),
    [
      ["observed", heads.handoff],
      ["signed", heads.moved],
      ["observed", heads.moved],
    ],
  );
  assert.ok(f.calls.indexOf("handoff") < f.calls.indexOf("custody-observed"));
  const phases = (
    await query(
      f.sqlite,
      "SELECT phase FROM migration_checkpoint ORDER BY id",
      [],
      "all",
    )
  ).map((x) => x.phase);
  assert.ok(
    phases.indexOf("handoff-journaled") <
      phases.indexOf("authority-handed-off"),
  );
  assert.ok(
    phases.indexOf("move-journaled") < phases.indexOf("target-created"),
  );
});

test("restart after handoff preserves immutable owner, handle, target and content", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make("authority-handed-off").resume("workflow-1", f.actor),
    FixtureCheckpointPause,
  );
  assert.equal(
    (await f.workflows.getById("workflow-1")).phase,
    "authority-handed-off",
  );
  assert.equal(
    (await f.make().resume("workflow-1", f.actor)).phase,
    "complete",
  );
  const w = await f.workflows.getById("workflow-1");
  assert.equal(w.ownerUserId, f.input.ownerUserId);
  assert.equal(w.handle, f.input.handle);
  assert.equal(w.targetPdsUrl, f.input.targetPdsUrl);
  assert.equal(
    (await f.snapshots.getManifest(w.id)).sourceCommit,
    heads.commit,
  );
});

test("lost handoff reply reconciles exact recorded CID", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  f.state.lostReply = true;
  await assert.rejects(f.make().resume("workflow-1", f.actor), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(
    (await f.workflows.getById("workflow-1")).phase,
    "handoff-journaled",
  );
  assert.equal(f.state.head, heads.handoff);
  await assert.rejects(f.make().resume("workflow-1", f.actor), {
    code: "OperationRecoveryRequired",
  });
  await f.recover();
  assert.equal(
    (await f.make().resume("workflow-1", f.actor)).phase,
    "complete",
  );
});

test("revoked owner stops before handoff publication", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make("handoff-journaled").resume("workflow-1", f.actor),
    FixtureCheckpointPause,
  );
  f.state.owner = false;
  await assert.rejects(f.make().resume("workflow-1", f.actor), {
    code: "OwnerBindingChanged",
  });
  assert.equal(f.state.head, heads.initial);
  assert.ok(!f.calls.includes("handoff"));
});

test("missing payload stops before PLC publication", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make("handoff-journaled").resume("workflow-1", f.actor),
    FixtureCheckpointPause,
  );
  f.state.payload = false;
  await assert.rejects(
    f.make().resume("workflow-1", f.actor),
    /missing payload/,
  );
  assert.equal(f.state.head, heads.initial);
});

test("foreign PLC head stops before target creation", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make("authority-handed-off").resume("workflow-1", f.actor),
    FixtureCheckpointPause,
  );
  f.state.head = heads.foreign;
  await assert.rejects(f.make().resume("workflow-1", f.actor), {
    code: "UnexpectedPlcHead",
  });
  assert.ok(!f.calls.includes("create-target"));
});

test("stale journal CAS rejects second transition", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  const old = await f.make().start(f.input),
    next = { ...old, phase: "source-frozen", version: 1 };
  await assert.rejects(
    f.withOwner((owner) =>
      f.workflows.transition(
        owner,
        old,
        { ...next, targetPdsUrl: "https://foreign.test" },
        "tamper",
      ),
    ),
    /MigrationIntentMismatch/,
  );
  await assert.rejects(
    f.withOwner((owner) =>
      f.workflows.transition(
        owner,
        { ...old, handle: "other.entryway.test" },
        next,
        "forged-prior",
      ),
    ),
    /StaleMigrationWorkflow/,
  );
  await f.withOwner((owner) =>
    f.workflows.transition(owner, old, next, "freeze"),
  );
  await assert.rejects(
    f.withOwner((owner) => f.workflows.transition(owner, old, next, "freeze")),
    /StaleMigrationWorkflow/,
  );
});

test("verified destination email may differ from the source email", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  const started = await f.make().start({
    ...f.input,
    sourceEmail: "source@example.test",
  });
  assert.equal(started.ownerEmail, "owner@example.test");
  assert.equal(started.ownerUserId, f.actor.userId);
  assert.equal(f.calls.filter((call) => call === "reserve").length, 1);
});

test("a second start cannot replace the immutable target or handle", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make().start({
      ...f.input,
      targetPdsUrl: "https://foreign.test",
      handle: "foreign.entryway.test",
    }),
    { code: "ManualRecoveryRequired" },
  );
  const stored = await f.workflows.getById("workflow-1");
  assert.equal(stored.targetPdsUrl, f.input.targetPdsUrl);
  assert.equal(stored.handle, f.input.handle);
  assert.equal(f.calls.filter((x) => x === "reserve").length, 1);
});

test("verified source freeze repair keeps original journal identity and resumes", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  const started = await f.make().start(f.input);
  await f.withOwner((owner) =>
    f.workflows.markManualRecovery(owner, {
      ...started,
      phase: "manual-recovery-required",
      stableErrorCode: "SourceChanged",
      version: 1,
    }),
  );
  const blocked = await f.workflows.getById(started.id);
  const repaired = await f.withOwner((owner) =>
    f.workflows.recoverVerifiedSourceFreeze(owner, blocked),
  );
  assert.equal(repaired.id, started.id);
  assert.equal(repaired.ownerUserId, started.ownerUserId);
  assert.equal(repaired.handle, started.handle);
  assert.equal(repaired.targetPdsUrl, started.targetPdsUrl);
  assert.equal(repaired.phase, "source-frozen");
  assert.equal((await f.make().resume(started.id, f.actor)).phase, "complete");
});

test("manual repair refuses workflows with a published or journaled handoff", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  const started = await f.make().start(f.input);
  await f.withOwner((owner) =>
    f.workflows.markManualRecovery(owner, {
      ...started,
      phase: "manual-recovery-required",
      stableErrorCode: "SourceChanged",
      handoffOperation: signed(heads.initial),
      handoffOperationCid: heads.handoff,
      version: 1,
    }),
  );
  const blocked = await f.workflows.getById(started.id);
  await assert.rejects(
    f.withOwner((owner) =>
      f.workflows.recoverVerifiedSourceFreeze(owner, blocked),
    ),
    /InvalidManualRecovery/,
  );
});

test("concrete target status error retains the saved phase for verified recovery and later completion", async (t) => {
  const { PdsMigrationClient } =
    await import("../../dist/src/pds/migration-client.js");
  const f = await fixture();
  t.after(() => f.sqlite.close());
  const nativeFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = nativeFetch;
  });
  let writes = 0;
  const concrete = new PdsMigrationClient({
    ownership: f.ownership,
    origin: "https://target.test",
    plcUrl: "https://plc.test",
    token: async () => "fixture-only",
    adminAuthorization: "Basic fixture-only",
    snapshots: f.snapshots,
    payloads: {},
  });
  // Controlled PLC observation and HTTP status response isolate the concrete
  // adapter's durable-dispatch failure handling; no live PDS conformance claim.
  concrete.head = async () => heads.moved;
  globalThis.fetch = async (url) => {
    if (String(url).includes("updateSubjectStatus")) {
      writes++;
      f.state.active = true;
      return Response.json({ error: "Unavailable" }, { status: 503 });
    }
    assert.ok(String(url).includes("checkAccountStatus"));
    return Response.json({ activated: f.state.active, validDid: true });
  };
  const target = {
    ...f.target,
    activateTarget: concrete.activateTarget.bind(concrete),
  };
  await f.make().start(f.input);
  await assert.rejects(
    f.make(undefined, target).resume("workflow-1", f.actor),
    { code: "OperationRecoveryRequired" },
  );
  assert.equal(
    (await f.workflows.getById("workflow-1")).phase,
    "account-bound",
  );
  await assert.rejects(
    f.make(undefined, target).resume("workflow-1", f.actor),
    { code: "OperationRecoveryRequired" },
  );
  assert.equal(writes, 1);
  await f.recover();
  assert.equal(
    (await f.make(undefined, target).resume("workflow-1", f.actor)).phase,
    "complete",
  );
  assert.equal(writes, 1);
});

test("completed workflows retain history while later admissions have distinct owners", async (t) => {
  const f = await fixture({ historyStorage: true });
  t.after(async () => await f.sqlite.close());
  const histories = [];
  let staleOwner, staleBound;
  for (const [index, target] of [
    "https://b.test",
    "https://c.test",
    "https://a.test",
    "https://b.test",
  ].entries()) {
    f.input.workflowId = `workflow-history-${index}`;
    f.input.targetPdsUrl = `${target}/`;
    f.input.targetPdsId = new URL(target).hostname.split(".")[0];
    f.state.head = heads.initial;
    f.state.active = false;
    const started = await f.make().start(f.input);
    assert.equal(
      (await f.workflows.getActiveByDid(f.input.did)).id,
      started.id,
    );
    if (index === 0) {
      await assert.rejects(
        f.make("account-bound").resume(started.id, f.actor),
        FixtureCheckpointPause,
      );
      staleBound = await f.workflows.getById(started.id);
      assert.equal(staleBound.phase, "account-bound");
      staleOwner = await f.withOwner((owner) => ({ ...owner }));
    }
    if (index === 1) {
      const successorBefore = await f.workflows.getById(started.id);
      const reservationsBefore = await f.sqlite.read("migration_reservations");
      await assert.rejects(
        f.workflows.transition(
          staleOwner,
          staleBound,
          { ...staleBound, phase: "complete", version: staleBound.version + 1 },
          "stale",
        ),
        { code: "OperationLeaseLost" },
      );
      assert.deepEqual(
        await f.workflows.getById(histories[0].id),
        histories[0],
      );
      assert.deepEqual(await f.workflows.getById(started.id), successorBefore);
      assert.deepEqual(
        await f.sqlite.read("migration_reservations"),
        reservationsBefore,
      );
      assert.equal(
        (await f.workflows.getActiveByDid(f.input.did)).id,
        started.id,
      );
    }
    const completed = await f.make().resume(started.id, f.actor);
    if (index === 0) {
      const authority = (await f.sqlite.read("authority_operations")).find(
        (row) => row.id === staleOwner.operationId,
      );
      assert.ok(authority.fence > staleOwner.fence);
      assert.equal(authority.state, "complete");
    }
    assert.equal(completed.phase, "complete");
    assert.equal(await f.workflows.getActiveByDid(f.input.did), null);
    histories.push(structuredClone(completed));
    for (const prior of histories)
      assert.deepEqual(await f.workflows.getById(prior.id), prior);
  }
  assert.equal(
    new Set(
      await Promise.all(
        histories.map((w) => f.workflows.getAuthorityOperationId(w.id)),
      ),
    ).size,
    histories.length,
  );
  f.input.workflowId = histories[0].id;
  await assert.rejects(f.make().start(f.input), {
    code: "ManualRecoveryRequired",
  });
});

test("two database clients cannot admit competing external workflows for one DID", async (t) => {
  const { mkdirSync, mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  mkdirSync(".runtime", { recursive: true });
  const directory = mkdtempSync(
    join(process.cwd(), ".runtime", "migration-race-"),
  );
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const sameIntent of [true, false]) {
    const path = join(
      directory,
      sameIntent ? "same.sqlite" : "different.sqlite",
    );
    const firstDb = await openTestDatabase(path);
    const secondDb = await openTestDatabase(path);
    try {
      const expectedBackend = process.env.CONTRACT_DATABASE_BACKEND ?? "sqlite";
      assert.equal(firstDb.backend, expectedBackend);
      assert.equal(secondDb.backend, expectedBackend);
      if (expectedBackend === "postgresql") {
        const [firstConnection, secondConnection] = await Promise.all([
          query(firstDb, "SELECT pg_backend_pid() AS pid", [], "get"),
          query(secondDb, "SELECT pg_backend_pid() AS pid", [], "get"),
        ]);
        assert.notEqual(firstConnection.pid, secondConnection.pid);
        t.diagnostic(
          "PostgreSQL race uses two independent backend connections",
        );
      }
      const did = `did:plc:${"b".repeat(24)}`;
      const now = new Date().toISOString();
      const prepare = (id, targetPdsUrl) => ({
        id,
        did,
        ownerUserId: "race-owner",
        ownerEmail: "owner@example.test",
        ownerSessionReference: "race-session",
        sourcePdsUrl: "https://source.test",
        targetPdsId: "pds1",
        targetPdsUrl,
        handle: "race.entryway.test",
        authority: {
          sourceRecoveryKey: didKey("a"),
          rotationAuthorityKey: didKey("b"),
          sourceRepositoryKey: didKey("c"),
          sourcePlcHead: heads.initial,
        },
        phase: "owner-confirmed",
        expectedPlcHead: heads.initial,
        version: 0,
        createdAt: now,
        updatedAt: now,
      });
      const run = (db, worker, workflow) => {
        const ownership = createOperationOwnership({
          store: createOperationOwnershipStore(db),
          workerId: worker,
          heartbeatMs: 0,
        });
        const start = createMigrationStartTransactor(db, {
          reserveExternalMigration: async (reservation) =>
            db.insert("migration_reservations", {
              workflow_id: reservation.workflowId,
              did: reservation.did,
              handle: reservation.handle,
              email: "owner@example.test",
              user_id: reservation.userId,
              session_id: reservation.sessionId,
              target_pds_id: reservation.targetPdsId,
              target_pds_url: reservation.targetPdsUrl,
              state: "reserved",
              created_at: now,
            }),
        });
        const reservation = {
          workflowId: workflow.id,
          did,
          handle: workflow.handle,
          userId: workflow.ownerUserId,
          sessionId: workflow.ownerSessionReference,
          targetPdsId: workflow.targetPdsId,
          targetPdsUrl: workflow.targetPdsUrl,
        };
        return ownership.run(
          did,
          {
            kind: "external-migration",
            request: {
              workflowId: workflow.id,
              targetPdsUrl: workflow.targetPdsUrl,
            },
          },
          () =>
            db.transact(async () => {
              await start.createReservedWorkflow({
                owner: ownership.currentClaim,
                workflow,
                reservation,
              });
              await ownership.checkpoint(workflow.phase, {
                workflowId: workflow.id,
              });
            }),
        );
      };
      const first = prepare("race-first", "https://target.test");
      const second = sameIntent
        ? first
        : prepare("race-second", "https://other.test");
      const results = await Promise.allSettled([
        run(firstDb, "worker-first", first),
        run(secondDb, "worker-second", second),
      ]);
      assert.equal(
        results.filter((result) => result.status === "fulfilled").length,
        1,
      );
      assert.equal(
        results.filter((result) => result.status === "rejected").length,
        1,
      );
      const workflows = await firstDb.read("migration_workflow");
      const reservations = await firstDb.read("migration_reservations");
      assert.equal(workflows.length, 1);
      assert.equal(reservations.length, 1);
      assert.equal(workflows[0].id, reservations[0].workflow_id);
      assert.equal(workflows[0].active_did, did);
      assert.equal(
        (await firstDb.read("operation_admissions")).filter(
          (entry) => entry.resource === did,
        ).length,
        1,
      );
    } finally {
      await firstDb.close();
      await secondDb.close();
    }
  }
});

test("unresolved external dispatch prevents releasing the workflow claim and rolls back completion", async (t) => {
  const f = await fixture();
  t.after(async () => await f.sqlite.close());
  const started = await f.make().start(f.input);
  await assert.rejects(
    f.make("account-bound").resume(started.id, f.actor),
    FixtureCheckpointPause,
  );
  const bound = await f.workflows.getById(started.id);
  await f.withOwner(async (owner) => {
    const now = await f.sqlite.databaseTime();
    await f.sqlite.insert("external_operation_attempts", {
      id: "unresolved-fixture",
      operation_id: owner.operationId,
      execution_attempt_id: owner.attemptId,
      worker_id: owner.workerId,
      fence: owner.fence,
      step: "fixture-pending",
      target: f.input.targetPdsUrl,
      method: "fixture.test",
      intent_digest: "a".repeat(64),
      state: "dispatched",
      result: null,
      recovery: null,
      created_at: now,
      updated_at: now,
    });
    await assert.rejects(
      f.sqlite.transact(async () => {
        await query(
          f.sqlite,
          "UPDATE migration_reservations SET state=? WHERE workflow_id=?",
          ["complete", started.id],
          "run",
        );
        await f.workflows.transition(
          owner,
          bound,
          { ...bound, phase: "complete", version: bound.version + 1 },
          "finish",
        );
      }),
      /MigrationCompletionUnverified/,
    );
  });
  assert.equal((await f.workflows.getActiveByDid(f.input.did)).id, started.id);
  assert.equal((await f.workflows.getById(started.id)).phase, "account-bound");
  assert.equal(
    (await f.sqlite.read("migration_reservations"))[0].state,
    "placed",
  );
  assert.equal(
    (await f.sqlite.read("external_operation_attempts")).find(
      (attempt) => attempt.id === "unresolved-fixture",
    ).state,
    "dispatched",
  );
});

test("completed replay returns the exact saved workflow without touching a successor or the current PLC head", async (t) => {
  const f = await fixture({ historyStorage: true });
  t.after(async () => await f.sqlite.close());
  const initial = await f.make().start(f.input);
  const completed = await f.make().resume(initial.id, f.actor);
  const completedHistory = structuredClone(completed);
  f.input.workflowId = "successor-workflow";
  f.input.targetPdsUrl = "https://next-target.test/";
  f.input.targetPdsId = "next-target";
  f.state.head = heads.initial;
  f.state.active = false;
  const successor = await f.make().start(f.input);
  const attemptsBefore = await f.sqlite.read("external_operation_attempts");
  const authoritiesBefore = await f.sqlite.read("authority_operations");
  const reservationsBefore = await f.sqlite.read("migration_reservations");
  const callsBefore = [...f.calls];
  f.state.head = heads.foreign;
  assert.deepEqual(
    await f.make().resume(initial.id, f.actor),
    completedHistory,
  );
  assert.deepEqual(await f.workflows.getById(successor.id), successor);
  assert.equal(
    (await f.workflows.getActiveByDid(initial.did)).id,
    successor.id,
  );
  assert.deepEqual(
    await f.sqlite.read("external_operation_attempts"),
    attemptsBefore,
  );
  assert.deepEqual(
    await f.sqlite.read("authority_operations"),
    authoritiesBefore,
  );
  assert.deepEqual(
    await f.sqlite.read("migration_reservations"),
    reservationsBefore,
  );
  assert.deepEqual(f.calls, callsBefore);
  await assert.rejects(
    f.make().resume(initial.id, { ...f.actor, userId: "other-owner" }),
    { code: "OwnerBindingChanged" },
  );
  f.state.owner = false;
  await assert.rejects(f.make().resume(initial.id, f.actor), {
    code: "OwnerBindingChanged",
  });
});

test("registry external workflow imports the reserved revision and routes the resulting account", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let keyRequests = 0;
  globalThis.fetch = async (url) => {
    // A 0.5.36-like destination has no reserveKemKey method.
    if (new URL(url).pathname === "/xrpc/com.atproto.server.reserveKemKey")
      return Response.json(
        {
          error: "InvalidRequest",
          message: "No service configured for com.atproto.server.reserveKemKey",
        },
        { status: 400 },
      );
    assert.equal(
      new URL(url).pathname,
      "/xrpc/com.atproto.server.reserveSigningKey",
    );
    const [saved] = await query(
      f.sqlite,
      "SELECT * FROM pds_placement_reservations",
    );
    assert.equal(saved.state, "dispatched");
    assert.equal(saved.purpose, "external-migration");
    keyRequests++;
    return Response.json({ signingKey: didKey("c") });
  };
  const started = await f.make().start(f.input);
  const activeRevision = (await f.seeded.registry.readHost(f.input.targetPdsId))
    .activeRevision;
  assert.equal(started.targetPdsRevision, activeRevision);
  assert.equal((await f.make().resume(started.id, f.actor)).phase, "complete");
  // The stored target keeps the registry's canonical URL; the signed move
  // publishes the stock PLC endpoint, the bare origin.
  assert.equal(started.targetPdsUrl, "https://target.test/");
  assert.deepEqual(f.moveEndpoints, ["https://target.test"]);
  const row = await f.accounts.getByDid(f.input.did);
  assert.equal(row.pdsRevision, activeRevision);
  assert.equal(row.status, "active");
  const resource = await f.composed.resourceFor(row);
  assert.equal(resource.id, f.input.targetPdsId);
  assert.equal(resource.url, f.input.targetPdsUrl);
  assert.equal(resource.revision, activeRevision);
  assert.equal(keyRequests, 1);
  const [reservation] = await query(
    f.sqlite,
    "SELECT * FROM migration_reservations",
  );
  assert.equal(reservation.target_pds_revision, activeRevision);
  const [operation] = await query(
    f.sqlite,
    "SELECT kind FROM authority_operations",
  );
  assert.equal(operation.kind, "external-migration");
});

for (const revision of [undefined, 999]) {
  test(`registry workflow recovery refuses ${revision === undefined ? "missing" : "wrong"} target revision before dispatch`, async (t) => {
    const f = await fixture({ concreteKey: true });
    t.after(() => f.sqlite.close());
    const started = await f.make().start(f.input);
    const changed = { ...started, targetPdsRevision: revision };
    await query(
      f.sqlite,
      "UPDATE migration_workflow SET value=? WHERE id=?",
      [JSON.stringify(changed), started.id],
      "run",
    );
    await assert.rejects(f.make().resume(started.id, f.actor), {
      code: "InvalidAccount",
    });
    assert.equal(f.calls.includes("freeze"), false);
    assert.equal(
      (await query(f.sqlite, "SELECT * FROM external_operation_attempts"))
        .length,
      0,
    );
    assert.equal(await f.accounts.getByDid(f.input.did), null);
  });
}

test("registry workflow refuses a drained host before its first target dispatch", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  await f.make().start(f.input);
  await assert.rejects(
    f.make("authority-handed-off").resume("workflow-1", f.actor),
    FixtureCheckpointPause,
  );
  const host = await f.seeded.registry.readHost("pds1");
  await f.seeded.lifecycle.transition(
    host.hostId,
    "drain",
    host.activeRevision,
    host.lifecycleVersion,
    "drain-before-key",
  );
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = () => {
    throw new Error("Refused placement must not dispatch");
  };
  await assert.rejects(f.make().resume("workflow-1", f.actor), {
    code: "PdsLifecycleIneligible",
  });
  const [reservation] = await query(
    f.sqlite,
    "SELECT * FROM pds_placement_reservations",
  );
  assert.equal(reservation.state, "refused");
  assert.equal(reservation.first_attempt_id, null);
  assert.equal(
    (await f.workflows.getById("workflow-1")).phase,
    "authority-handed-off",
  );
});

test("registry import finalization rejects missing/wrong revisions and keeps the original tuple after uncertain key dispatch", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let requests = 0;
  globalThis.fetch = async (url) => {
    // A 0.5.36-like destination has no reserveKemKey; only key requests count.
    if (new URL(url).pathname === "/xrpc/com.atproto.server.reserveKemKey")
      return Response.json(
        {
          error: "InvalidRequest",
          message: "No service configured for com.atproto.server.reserveKemKey",
        },
        { status: 400 },
      );
    requests++;
    if (requests === 1) throw Error("lost key reply");
    return Response.json({ signingKey: didKey("c") });
  };
  const started = await f.make().start(f.input);
  await assert.rejects(f.make().resume(started.id, f.actor), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(
    (await f.workflows.getById(started.id)).phase,
    "authority-handed-off",
  );
  const pending = await f.ownership.pendingExternal(f.input.did);
  assert.equal(pending.step, "external-target-key");
  await assert.rejects(f.make().resume(started.id, f.actor), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(requests, 1);
  const host = await f.seeded.registry.readHost("pds1");
  await f.seeded.lifecycle.transition(
    host.hostId,
    "drain",
    host.activeRevision,
    host.lifecycleVersion,
    "drain-after-key",
  );
  await f.recover();
  await assert.rejects(
    f.make("target-ready").resume(started.id, f.actor),
    FixtureCheckpointPause,
  );
  for (const pdsRevision of [undefined, started.targetPdsRevision + 1]) {
    await f.ownership.run(
      f.input.did,
      {
        kind: "external-migration",
        request: {
          workflowId: started.id,
          targetPdsUrl: started.targetPdsUrl,
        },
      },
      async () => {
        await assert.rejects(
          f.accounts.finalizeImportedAccount({
            workflowId: started.id,
            did: started.did,
            userId: started.ownerUserId,
            email: started.ownerEmail,
            handle: started.handle,
            pdsId: started.targetPdsId,
            pdsUrl: started.targetPdsUrl,
            pdsRevision,
          }),
          { code: "IdentityConflict" },
        );
      },
    );
    assert.equal(await f.accounts.getByDid(started.did), null);
  }
  assert.equal((await f.make().resume(started.id, f.actor)).phase, "complete");
  const row = await f.accounts.getByDid(started.did);
  assert.equal(row.pdsRevision, started.targetPdsRevision);
  assert.equal(
    (await f.composed.resourceFor(row)).revision,
    started.targetPdsRevision,
  );
  assert.equal(requests, 2);
  const completed = await f.workflows.getById(started.id);
  const evidence = async () => ({
    operations: await query(f.sqlite, "SELECT * FROM authority_operations"),
    placements: await query(
      f.sqlite,
      "SELECT * FROM pds_placement_reservations",
    ),
    attempts: await query(
      f.sqlite,
      "SELECT * FROM external_operation_attempts",
    ),
    accounts: await query(f.sqlite, "SELECT * FROM accounts"),
    reservations: await query(f.sqlite, "SELECT * FROM migration_reservations"),
  });
  const before = await evidence();
  const callsBefore = [...f.calls];
  assert.deepEqual(await f.make().resume(started.id, f.actor), completed);
  assert.deepEqual(await evidence(), before);
  assert.deepEqual(f.calls, callsBefore);
  assert.equal(requests, 2);
  await query(
    f.sqlite,
    "UPDATE migration_reservations SET target_pds_revision=? WHERE workflow_id=?",
    [started.targetPdsRevision + 1, started.id],
    "run",
  );
  const inconsistent = await evidence();
  await assert.rejects(f.make().resume(started.id, f.actor), {
    code: "InvalidAccount",
  });
  assert.deepEqual(await evidence(), inconsistent);
  assert.deepEqual(f.calls, callsBefore);
  assert.equal(requests, 2);
});

test("registry workflow pending resume cannot replace its saved authority operation", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  const started = await f.make().start(f.input);
  assert.ok(started.authorityOperationId);
  const callsBefore = [...f.calls];
  await query(
    f.sqlite,
    "UPDATE migration_workflow SET value=? WHERE id=?",
    [
      JSON.stringify({ ...started, authorityOperationId: "missing-operation" }),
      started.id,
    ],
    "run",
  );
  await assert.rejects(f.make().resume(started.id, f.actor));
  assert.deepEqual(f.calls, callsBefore);
  assert.equal(
    (await query(f.sqlite, "SELECT * FROM authority_operations")).length,
    1,
  );
  assert.equal(
    (await query(f.sqlite, "SELECT * FROM pds_placement_reservations")).length,
    1,
  );
});

test("registry import reservation refusal has a stable domain error and rolls back admission", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  const host = await f.seeded.registry.readHost("pds1");
  await f.seeded.lifecycle.transition(
    host.hostId,
    "drain",
    host.activeRevision,
    host.lifecycleVersion,
    "drain-before-import",
  );
  const { DomainError } = await import("../../dist/src/accounts/errors.js");
  await assert.rejects(f.make().start(f.input), (error) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, "PdsLifecycleIneligible");
    assert.equal(error.status, 409);
    return true;
  });
  assert.equal(await f.workflows.getById(f.input.workflowId), null);
  for (const table of [
    "pds_placement_reservations",
    "migration_reservations",
    "external_operation_attempts",
  ])
    assert.equal((await query(f.sqlite, `SELECT * FROM ${table}`)).length, 0);
  assert.equal(f.calls.length, 0);
});

/** A destination whose reserveSigningKey answers a key and whose reserveKemKey
 * answers `kemReply`. */
const destinationAnswering = (t, kemReply) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async (url) =>
    new URL(url).pathname === "/xrpc/com.atproto.server.reserveKemKey"
      ? Response.json(kemReply.body, { status: kemReply.status ?? 200 })
      : Response.json({ signingKey: didKey("c") });
};

test("an external import names the destination's reserved KEM key in the move and journals it", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  destinationAnswering(t, { body: { kemKey: reservedKem } });
  const started = await f.make().start(f.input);
  assert.equal((await f.make().resume(started.id, f.actor)).phase, "complete");
  assert.deepEqual(f.moveTargets, [
    { repositoryKey: didKey("c"), kemKey: reservedKem },
  ]);
  assert.equal(
    (await f.workflows.getById(started.id)).targetKemKey,
    reservedKem,
  );
  const attempts = await query(
    f.sqlite,
    "SELECT step, method FROM external_operation_attempts ORDER BY step",
  );
  assert.deepEqual(
    attempts
      .map((attempt) => attempt.step)
      .filter((step) => step.startsWith("external-target-")),
    ["external-target-kem-key", "external-target-key"],
  );
});

for (const [name, reply] of [
  [
    "HTTP 501 MethodNotImplemented",
    { status: 501, body: { error: "MethodNotImplemented" } },
  ],
  [
    "the 0.5.36 catch-all 400 (No service configured)",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: "No service configured for com.atproto.server.reserveKemKey",
      },
    },
  ],
])
  test(`an external import to a destination answering ${name} names no KEM key`, async (t) => {
    const f = await fixture({ concreteKey: true });
    t.after(() => f.sqlite.close());
    destinationAnswering(t, reply);
    const started = await f.make().start(f.input);
    assert.equal(
      (await f.make().resume(started.id, f.actor)).phase,
      "complete",
    );
    assert.deepEqual(f.moveTargets, [
      { repositoryKey: didKey("c"), kemKey: undefined },
    ]);
    assert.equal(
      (await f.workflows.getById(started.id)).targetKemKey,
      undefined,
    );
  });

for (const [name, reply] of [
  ["a 5xx", { status: 503, body: { error: "Unavailable" } }],
  [
    "an authorization refusal",
    { status: 401, body: { error: "AuthRequired" } },
  ],
  [
    "the No-service message for a different method",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message:
          "No service configured for com.atproto.server.reserveSigningKey",
      },
    },
  ],
  [
    "a 400 InvalidRequest with another message",
    {
      status: 400,
      body: {
        error: "InvalidRequest",
        message: 'Input must have the property "did"',
      },
    },
  ],
  ["a body with no key", { body: {} }],
  ["a null key", { body: { kemKey: null } }],
  ["a malformed key", { body: { kemKey: "not-a-key" } }],
  // Matches the did:key shape but is not a key signing can parse.
  ["an unparseable did:key", { body: { kemKey: didKey("e") } }],
])
  test(`an external import fails closed on ${name} from reserveKemKey and signs and creates nothing`, async (t) => {
    const f = await fixture({ concreteKey: true });
    t.after(() => f.sqlite.close());
    destinationAnswering(t, reply);
    const started = await f.make().start(f.input);
    const { DomainError } = await import("../../dist/src/accounts/errors.js");
    await assert.rejects(f.make().resume(started.id, f.actor), (error) => {
      assert.ok(error instanceof DomainError);
      assert.equal(error.code, "OperationRecoveryRequired");
      assert.equal(error.status, 409);
      return true;
    });
    assert.deepEqual(f.moveTargets, []);
    assert.ok(!f.calls.includes("create-target"));
    assert.ok(!f.custodyEvents.some((event) => event.kind === "signed"));
    assert.notEqual(
      (await f.workflows.getById(started.id)).phase,
      "move-journaled",
    );
    assert.equal(
      (await f.workflows.getById(started.id)).targetKemKey,
      undefined,
    );
  });

test("a journaled target KEM key cannot be changed and an invalid stored key is refused", async (t) => {
  const f = await fixture({ concreteKey: true });
  t.after(() => f.sqlite.close());
  destinationAnswering(t, { body: { kemKey: reservedKem } });
  const started = await f.make().start(f.input);
  await assert.rejects(
    f.make("move-journaled").resume(started.id, f.actor),
    FixtureCheckpointPause,
  );
  const journaled = await f.workflows.getById(started.id);
  assert.equal(journaled.targetKemKey, reservedKem);
  await assert.rejects(
    f.withOwner((owner) =>
      f.workflows.transition(
        owner,
        journaled,
        {
          ...journaled,
          phase: "target-created",
          version: journaled.version + 1,
          targetKemKey: didKey("f"),
        },
        "swap-kem-key",
      ),
    ),
    /MigrationIntentMismatch/,
  );
  await query(
    f.sqlite,
    "UPDATE migration_workflow SET value=? WHERE id=?",
    [JSON.stringify({ ...journaled, targetKemKey: "not-a-key" }), started.id],
    "run",
  );
  await assert.rejects(
    f.workflows.getById(started.id),
    (error) =>
      error.code === "ManualRecoveryRequired" &&
      error.message === "Stored target KEM key is invalid",
  );
});

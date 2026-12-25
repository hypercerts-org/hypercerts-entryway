import { blocksToCarFile, verifyCommitSig, verifyRepoCar } from "@atproto/repo";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import * as plc from "@did-plc/lib";
import { P256Keypair } from "@atproto/crypto";
import { cidForCbor } from "@atproto/common";
import { createCustodyInventoryStorage } from "../../dist/src/database/drizzle/migration-custody.js";
import { requestFailureEvent } from "../../dist/src/logging/request-event.js";
import { createActiveDidTransferStore } from "../../dist/src/database/drizzle/active-did-transfer.js";
import {
  completedDrainMove,
  countSigns,
  createAccountCalls,
  destinationRefusal,
  drainMove,
  effects,
  fixture,
  blobChecks,
  sourceChecks,
  userMove,
} from "../support/migration-fixture.mjs";

test("managed migration retains its journal and sends no target request when admission becomes ineligible", async (t) => {
  const f = await fixture(t, { drainAfterReserve: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.ok(await f.db.get("migration:operations", `migrate:${f.row.did}`));
  const [reservation] = await f.db.read("pds_placement_reservations");
  assert.equal(reservation.purpose, "managed-migration");
  assert.deepEqual(JSON.parse(reservation.target_steps), [
    "managed-migration:v1",
  ]);
  assert.equal(reservation.host_id, "pds2");
  assert.equal(f.getProofUsed(), true);
  assert.deepEqual(
    f.state.calls.filter((call) => call.startsWith("pds2/")),
    [],
  );
  assert.equal(f.state.source.active, true);
});

test("managed migration pins target and credentials across a recovered target-create response", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const [reservation] = await f.db.read("pds_placement_reservations");
  assert.equal(reservation.state, "dispatched");
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.targetPdsId, "pds2");
  assert.equal(saved.sourcePdsRevision, 1);
  assert.equal(
    reservation.revision,
    (await f.registryClient.readHost("pds2")).activeRevision,
  );
  await f.recover();
  await f.reopen();
  await f.migration.reconcile();
  assert.equal((await f.db.get("accounts", f.row.did)).pdsId, "pds2");
  assert.equal((await f.db.get("accounts", f.row.did)).pdsRevision, 1);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    2,
  );
});

test("managed migration uses real registry revisions and credentials through recovery", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("target-create-after-plc", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.targetPdsId, "pds2");
  assert.equal(saved.sourcePdsRevision, 1);
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "dispatched",
  );
  // An associated host accepts a successor revision; it keeps serving revision 1.
  const candidate = await f.registryClient.stageHostWithCredentials(
    {
      host: {
        hostId: "pds2",
        serviceDid: f.hosts[1].did,
        publicUrl: f.hosts[1].url,
        internalUrl: f.hosts[1].internalUrl,
        order: 1,
      },
      credentials: {
        outboundPassword: randomBytes(32).toString("base64url"),
        inboundToken: randomBytes(32).toString("base64url"),
      },
    },
    1,
    "rotate-candidate",
  );
  assert.equal(candidate.revision, 2);
  const serving = await f.registryClient.readHost("pds2");
  assert.equal(serving.activeRevision, 1);
  assert.equal(serving.stagedRevision, 2);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-after-dispatch",
  );
  await f.recover();
  await f.reopen();
  const results = await f.migration.reconcile();
  assert.equal(results[0].status, "complete");
  const moved = await f.db.get("accounts", f.row.did);
  assert.equal(moved.pdsId, "pds2");
  assert.equal(moved.pdsRevision, 1);
  assert.equal(f.state.source.active, false);
  assert.equal(f.state.target.active, true);
});

test("real registry drain preserves move intent and refuses before target requests", async (t) => {
  const f = await fixture(t, { drainAfterReserve: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "PdsLifecycleIneligible" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  assert.equal(f.state.source.active, true);
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.placementRefused, true);
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    saved.id,
  );
  await f.registryLifecycle.transition("pds2", "enable", 1, 2, "reenable");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "OperationConflict" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
});

test("drain after admitted target read refuses key allocation without claiming zero reads", async (t) => {
  const f = await fixture(t, { drainAfterProbe: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(f.state.probeMarkedBeforeRequest, true);
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.admin.getAccountInfo",
    ).length,
    1,
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    0,
  );
  assert.equal(f.state.source.active, true);
  const attempts = await f.db.read("external_operation_attempts");
  assert.equal(
    attempts.find((attempt) => attempt.step === "probe-target").state,
    "acknowledged",
  );
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
});

test("lost target read remains uncertain and is recovered before drain refusal", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("probe-loss", true);
  const input = { did: f.row.did, pdsId: "pds2", token: "migration-proof" };
  await assert.rejects(f.migration.importAccount(f.actor, input));
  assert.equal(f.state.probeMarkedBeforeRequest, true);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-after-lost-read",
  );
  await assert.rejects(f.migration.importAccount(f.actor, input));
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "reserved",
  );
  await f.recover("retry-if-safe");
  await f.reopen();
  await f.migration.reconcile();
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.admin.getAccountInfo",
    ).length,
    2,
  );
  assert.equal(
    f.state.calls.filter(
      (call) => call === "pds2/com.atproto.server.reserveSigningKey",
    ).length,
    0,
  );
});

test("drain between preflight and read admission prevents the target read", async (t) => {
  const f = await fixture(t, { drainAfterHint: true });
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  assert.equal((await f.db.read("external_operation_attempts")).length, 0);
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    saved.id,
  );
  assert.equal(
    (await f.db.read("pds_placement_reservations"))[0].state,
    "refused",
  );
  assert.equal(
    (await f.db.get("migration:operations", `migrate:${f.row.did}`))
      .placementRefused,
    true,
  );
});

test("managed migration refuses changed verifier policy before contacting a PDS", async (t) => {
  const f = await fixture(t);
  await f.supersedePolicy("pds2");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { code: "PdsVerifierPolicyConflict" },
  );
  assert.deepEqual(f.state.calls, []);
});

for (const lifecycle of ["draining", "retired"])
  test(`independent PLC signing stays available for a ${lifecycle} target while managed move refuses`, async (t) => {
    const { createProtocolOperations } =
      await import("../../dist/src/compose-protocol-operations.mjs");
    const f = await fixture(t);
    await f.registryLifecycle.transition(
      "pds2",
      "drain",
      1,
      1,
      "drain-independent",
    );
    if (lifecycle === "retired") {
      // The fixture keeps its synthetic account in key-value state. Remove it
      // while establishing an otherwise empty target, then restore it for signing.
      await f.db.delete("accounts", f.row.did);
      await f.registryLifecycle.transition(
        "pds2",
        "retire",
        1,
        2,
        "retire-independent",
      );
      await f.db.set("accounts", f.row.did, f.row);
    }
    f.config.betterAuthSecret = "fixture-secret-at-least-32-characters-long";
    f.accounts.custody = createCustodyInventoryStorage(f.db);
    let code;
    const protocol = await createProtocolOperations({
      db: f.db,
      config: f.config,
      accounts: f.accounts,
      registryTransport: (url, options) => fetch(url, options),
      plcMail: {
        async queueOtp(request) {
          return {
            async deliver() {
              code = request.otp;
            },
          };
        },
      },
    });
    await protocol.requestPlcOperationSignature(f.row);
    const { operation } = await protocol.signPlcOperation(f.row, {
      token: code,
      services: {
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: f.hosts[1].url,
        },
      },
    });
    assert.equal(operation.services.atproto_pds.endpoint, f.hosts[1].url);
    assert.equal(
      (await f.db.read("custody_history")).filter(
        (event) => event.kind === "signed",
      ).length,
      1,
    );
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "migration-proof",
      }),
      lifecycle === "draining"
        ? { error: "PdsLifecycleIneligible" }
        : /PdsVerifierPolicyConflict/,
    );
    assert.equal(
      f.state.calls.filter((call) => call.startsWith("pds2/")).length,
      0,
    );
    assert.equal(
      (await f.registryClient.readHost("pds2")).lifecycle,
      lifecycle,
    );
  });

test("incoming DID claim blocks managed admission without remote writes or journal", async (t) => {
  const f = await fixture(t);
  const transfers = createActiveDidTransferStore(f.db);
  const incoming = {
    did: f.row.did,
    operationId: "incoming-owner",
    transferKind: "incoming",
  };
  assert.equal(await transfers.claim(incoming), true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
    { error: "OperationConflict" },
  );
  assert.equal(await f.migration.status(f.actor), null);
  assert.deepEqual(f.state.calls, sourceChecks);
  assert.equal(await transfers.release(incoming), true);
});

test("pending managed admission excludes incoming and exact owner survives stale release", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const transfers = createActiveDidTransferStore(f.db);
  assert.equal(
    await transfers.claim({
      did: f.row.did,
      operationId: "incoming-owner",
      transferKind: "incoming",
    }),
    false,
  );
  assert.equal(
    await transfers.release({
      did: f.row.did,
      operationId: "stale-owner",
      transferKind: "managed",
    }),
    false,
  );
  assert.equal(
    (await f.db.read("active_did_transfers"))[0].operation_id,
    operation.id,
  );
  assert.equal(
    (await f.db.get("migration:history", operation.id)).id,
    operation.id,
  );
});

test("ambiguous tokenless retry does not mutate and saved challenge selects the pending operation", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const current = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  await f.db.set("migration:history", "prior", {
    ...current,
    id: "prior",
    phase: "complete",
  });
  await f.db.set("security:challenges", "selected", {
    did: f.row.did,
    purpose: "account-migrate",
    consumedAt: Date.now(),
    data: { operationId: current.id },
  });
  await f.db.set("security:challenges", "stale", {
    did: f.row.did,
    purpose: "account-migrate",
    consumedAt: Date.now(),
    data: { operationId: "prior" },
  });
  const before = await f.db.read("authority_operations");
  const calls = [...f.state.calls];
  await assert.rejects(
    f.migration.importAccount(f.actor, { did: f.row.did, pdsId: "pds2" }),
    { error: "OperationConflict" },
  );
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "stale.",
    }),
    { error: "OperationConflict" },
  );
  assert.deepEqual(await f.db.read("authority_operations"), before);
  assert.deepEqual(f.state.calls, calls);
  await f.recover();
  assert.equal(
    (
      await f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds2",
        token: "selected.",
      })
    ).status,
    "complete",
  );
});

test("browser panel resumes the exact interrupted second move and rejects stale selection", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    }),
  );
  const current = await f.migration.status(f.actor, { did: f.row.did });
  await f.db.set("migration:history", "prior", {
    ...current,
    id: "prior",
    phase: "complete",
  });
  const { renderMigrationPanel } = await import("#entryway-ssr/pds-migration");
  const { createMigrationActions } =
    await import("../../dist/src/features/pds-migration/actions.mjs");
  const panel = renderMigrationPanel({
    csrf: "csrf-value",
    did: f.row.did,
    migrationState: current,
    recoveryRequired: false,
  }).body;
  assert.match(panel, /action="\/account\/migration-confirm"/);
  assert.match(panel, /name="csrf" value="csrf-value"/);
  assert.ok(panel.includes(`name="did" value="${f.row.did}"`));
  assert.ok(panel.includes(`name="operationId" value="${current.id}"`));
  assert.doesNotMatch(panel, /migration-proof|challengeId|name="token"/);
  const selection = panel.match(/name="operationId" value="([^"]+)"/)[1];
  const actions = createMigrationActions({
    migration: f.migration,
    console: { needed() {} },
  });
  const res = {
    set() {},
    status() {
      return this;
    },
    type() {
      return this;
    },
    send(html) {
      return html;
    },
  };
  const action = (operationId, principal = f.actor) =>
    actions["migration-confirm"]({
      res,
      account: f.row,
      browser: { csrf: "csrf-value" },
      principal,
      value: (key) => ({ operationId })[key] ?? "",
    });
  const before = await f.db.read("authority_operations");
  const calls = [...f.state.calls];
  await assert.rejects(action("prior"), { error: "OperationConflict" });
  await assert.rejects(action(selection, { ...f.actor, did: "did:plc:other" }));
  assert.deepEqual(await f.db.read("authority_operations"), before);
  assert.deepEqual(f.state.calls, calls);
  await f.recover();
  assert.match(await action(selection), /migration complete/i);
  const successor = { ...current, id: "successor", phase: "authorized" };
  await f.db.set("migration:operations", `migrate:${f.row.did}`, successor);
  await f.db.set("migration:history", successor.id, successor);
  const transfers = createActiveDidTransferStore(f.db);
  assert.equal(
    await transfers.claim({
      did: f.row.did,
      operationId: successor.id,
      transferKind: "managed",
    }),
    true,
  );
  const successorCalls = [...f.state.calls];
  const successorAuthority = await f.db.read("authority_operations");
  await assert.rejects(action(selection), { error: "OperationConflict" });
  assert.deepEqual(
    await f.db.get("migration:operations", `migrate:${f.row.did}`),
    successor,
  );
  assert.deepEqual(await f.db.read("authority_operations"), successorAuthority);
  assert.deepEqual(f.state.calls, successorCalls);
});

test("return selects latest departure from the retained host, not the latest overall move", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const original = (await f.db.list("migration:history"))[0].value;
  const older = {
    ...original,
    id: crypto.randomUUID(),
    completedAt: new Date(
      Date.parse(original.completedAt) - 2000,
    ).toISOString(),
    retainedSource: { ...original.retainedSource, repoCommit: "stale-head" },
  };
  const other = {
    ...original,
    id: crypto.randomUUID(),
    sourcePdsId: "pds2",
    targetPdsId: "pds3",
    completedAt: new Date(
      Date.parse(original.completedAt) + 2000,
    ).toISOString(),
  };
  const refused = {
    id: crypto.randomUUID(),
    did: f.row.did,
    sourcePdsId: "pds1",
    targetPdsId: "pds3",
    phase: "refused",
    placementRefused: true,
  };
  await f.db.set("migration:history", older.id, older);
  await f.db.set("migration:history", other.id, other);
  await f.db.set("migration:history", refused.id, refused);
  f.newProof("pds1");
  assert.equal(
    (
      await f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      })
    ).status,
    "complete",
  );
  const saved = await f.db.get("migration:operations", `migrate:${f.row.did}`);
  assert.equal(saved.returnIntent.priorOperationId, original.id);
});

test("return refuses publication if retained-host history changes after import", async (t) => {
  const f = await fixture(t);
  await f.migration.importAccount(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    token: "migration-proof",
  });
  const predecessor = String(await cidForCbor(f.getCurrent()));
  f.state.failures.set("change-return-history", true);
  f.newProof("pds1");
  await assert.rejects(
    f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds1",
      token: "migration-proof",
    }),
    { error: "OperationRecoveryRequired" },
  );
  assert.equal(String(await cidForCbor(f.getCurrent())), predecessor);
});

for (const fault of ["missing", "ambiguous", "newer-invalid", "incomplete"]) {
  test(`return fails closed for ${fault} retained-host history`, async (t) => {
    const f = await fixture(t);
    await f.migration.importAccount(f.actor, {
      did: f.row.did,
      pdsId: "pds2",
      token: "migration-proof",
    });
    const original = (await f.db.list("migration:history"))[0].value;
    if (fault === "missing") {
      await f.db.set("migration:history", original.id, {
        ...original,
        sourcePdsId: "pds2",
      });
    } else {
      const newer = {
        ...original,
        id: crypto.randomUUID(),
        completedAt:
          fault === "ambiguous"
            ? original.completedAt
            : new Date(Date.parse(original.completedAt) + 1000).toISOString(),
        ...(fault === "incomplete" ? { phase: "authorized" } : {}),
        ...(fault === "newer-invalid"
          ? { sourcePdsUrl: "https://invalid.example/" }
          : {}),
      };
      await f.db.set("migration:history", newer.id, newer);
    }
    f.newProof("pds1");
    await assert.rejects(
      f.migration.importAccount(f.actor, {
        did: f.row.did,
        pdsId: "pds1",
        token: "migration-proof",
      }),
      { error: "TargetAccountExists" },
    );
    assert.ok(!f.state.calls.includes("pds1/com.atproto.repo.importRepo"));
  });
}

test("three registered fake hosts return C inventory to retained A", async (t) => {
  const f = await fixture(t, { thirdHost: true, initialExtraRecord: true });
  const move = async (pdsId) => {
    f.newProof(pdsId);
    assert.equal(
      (
        await f.migration.importAccount(f.actor, {
          did: f.row.did,
          pdsId,
          token: "migration-proof",
        })
      ).status,
      "complete",
    );
    return await f.db.get("migration:operations", `migrate:${f.row.did}`);
  };
  const first = await move("pds2");
  const retainedHead = f.state.source.commit;
  const second = await move("pds3");
  assert.notEqual(first.id, second.id);
  assert.equal(first.sourcePdsId, "pds1");
  assert.equal(second.sourcePdsId, "pds2");
  assert.equal(second.targetPdsId, "pds3");
  assert.equal(f.state.source.commit, retainedHead);
  const retainedBefore = await f.retainedRepo();
  assert.equal(String(retainedBefore.cid), retainedHead);
  assert.equal(
    await verifyCommitSig(retainedBefore.commit, f.sourceKey.did()),
    true,
  );
  const expected = await f.editThirdRepository();
  const auditBefore = await f.accounts.plcClient.getAuditableLog(f.row.did);
  const currentHead = String(await cidForCbor(f.getCurrent()));
  const returned = await move("pds1");
  assert.notEqual(returned.id, first.id);
  assert.notEqual(returned.id, second.id);
  assert.equal(returned.returnIntent.priorOperationId, first.id);
  assert.equal(returned.returnIntent.repoCommit, retainedHead);
  assert.equal(returned.returnIntent.signingKey, f.sourceKey.did());
  assert.equal(returned.plcOp.prev, currentHead);
  const auditAfter = await f.accounts.plcClient.getAuditableLog(f.row.did);
  assert.deepEqual(
    auditAfter.slice(0, -1).map((entry) => entry.cid),
    auditBefore.map((entry) => entry.cid),
  );
  assert.equal(auditAfter.length, auditBefore.length + 1);
  assert.equal(auditAfter.at(-1).cid, returned.plcOpCid);
  const repo = await f.retainedRepo();
  const actualCar = await blocksToCarFile(repo.cid, repo.storage.blocks);
  const inventory = (verified) =>
    verified.creates
      .map((item) => `${item.collection}/${item.rkey}/${item.cid}`)
      .sort();
  assert.deepEqual(
    inventory(await verifyRepoCar(actualCar, f.row.did, f.sourceKey.did())),
    inventory(await verifyRepoCar(expected.car, f.row.did, f.thirdKey.did())),
  );
  assert.equal(
    await repo.getRecord("app.bsky.feed.post", "deleted-away"),
    null,
  );
  assert.deepEqual([...f.state.source.references], [expected.cid]);
  assert.deepEqual(f.state.source.blobs.get(expected.cid), expected.bytes);
  assert.equal(f.state.source.active, true);
  assert.equal(f.state.third.active, false);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
  assert.equal(
    (await createCustodyInventoryStorage(f.db).getByDid(f.row.did)).observation
      .headCid,
    returned.plcOpCid,
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
});

// Exactly one operation was signed, and the PLC head is that operation, one
// link above the predecessor and equal to the journaled bytes.
const assertOnePlcOperation = async (f, predecessor, counter) => {
  assert.equal(counter.signs, 1);
  const head = f.getCurrent();
  const saved = await f.db.get("migration:history", "transfer-1");
  assert.equal(head.prev, String(await cidForCbor(predecessor)));
  assert.equal(String(await cidForCbor(head)), saved.plcOpCid);
  assert.deepEqual(head, saved.plcOp);
};

test("a drain-authorized move ends in the owner's move end state with no proof and the drain recorded", async (t) => {
  const f = await fixture(t);
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(result, completedDrainMove(f));
  assert.equal(f.getProofUsed(), false);
  const account = await f.accounts.get(f.row.did);
  assert.equal(account.pdsId, "pds2");
  assert.equal(account.status, "active");
  assert.ok(f.state.source.exists && !f.state.source.active);
  assert.ok(
    f.state.target.active && f.state.target.imported && f.state.target.blob,
  );
  assert.notEqual(f.state.target.commit, f.state.source.commit);
  assert.equal(await f.targetSignatureValid(), true);
  assert.deepEqual(
    [...f.state.target.blobs.keys()],
    [...f.state.source.blobs.keys()],
  );
  assert.equal(f.getCurrent().verificationMethods.atproto, f.targetKey.did());
  assert.equal(await f.db.get("revocation", f.row.did), 2);
  const operation = await f.db.get(
    "migration:operations",
    `migrate:${f.row.did}`,
  );
  const saved = await f.db.get("migration:history", "transfer-1");
  assert.equal(operation.id, "transfer-1");
  assert.equal(saved.phase, "complete");
  assert.deepEqual(saved.authorization, {
    kind: "host-drain",
    drainId: "drain-1",
  });
  assert.equal("requestedPlcOp" in saved, false);
  assert.deepEqual(saved.retainedSource, {
    activated: false,
    repoCommit: saved.snapshot.status.repoCommit,
  });
  assert.equal(saved.sourceSigningKey, f.sourceKey.did());
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.deepEqual(await f.db.read("mail_outbox"), []);
  assert.ok(!f.state.calls.some((call) => call.includes("deleteAccount")));
});

for (const kemKey of [undefined, (await P256Keypair.create()).did()])
  test(`a drain move signs the same PLC operation form as the owner's move (${kemKey ? "destination reserves a KEM key" : "no KEM key"})`, async (t) => {
    const signedBy = async (name, start) => {
      let signed;
      await t.test(name, async (sub) => {
        const f = await fixture(sub);
        if (kemKey) f.state.kem = { pds2: { body: { kemKey } } };
        const predecessor = f.getCurrent();
        const signer = f.accounts.plcSigner;
        const original = signer.signManagedMove.bind(signer);
        let signs = 0;
        signer.signManagedMove = (...args) => {
          signs++;
          return original(...args);
        };
        await start(f);
        assert.equal(signs, 1);
        const op = f.getCurrent();
        assert.equal(
          op.prev,
          String(await cidForCbor(predecessor)),
          "the move extends the predecessor",
        );
        assert.deepEqual(op.rotationKeys, predecessor.rotationKeys);
        assert.equal(
          op.services.atproto_pds.endpoint,
          new URL(f.hosts[1].url).origin,
        );
        assert.equal(op.verificationMethods.atproto, f.targetKey.did());
        assert.equal(op.verificationMethods.atproto_kem, kemKey);
        await plc.assureValidSig(predecessor.rotationKeys, op);
        // Set aside what differs by construction: signature, predecessor link
        // and the per-fixture keys already checked above.
        const { sig, prev, rotationKeys, ...rest } = op;
        assert.ok(sig && prev && rotationKeys);
        signed = {
          fields: Object.keys(op).sort(),
          shape: {
            ...rest,
            verificationMethods: {
              ...rest.verificationMethods,
              atproto: "<destination repository key>",
            },
          },
        };
      });
      return signed;
    };
    const owner = await signedBy("owner move", (f) =>
      f.migration.importAccount(f.actor, userMove(f)),
    );
    const drain = await signedBy("drain move", (f) =>
      f.migration.moveForDrain(drainMove(f)),
    );
    assert.ok(owner && drain);
    assert.deepEqual(drain.fields, owner.fields);
    assert.deepEqual(drain.shape, owner.shape);
  });

test("repeating a completed drain move sends nothing and creates nothing", async (t) => {
  const f = await fixture(t);
  const first = await f.migration.moveForDrain(drainMove(f));
  const before = await effects(f);
  const again = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(again, first);
  assert.equal(await effects(f), before);
  assert.equal(createAccountCalls(f), 1);
});

test("repeating an interrupted drain move resumes the same move: one journal, one reservation, one PLC operation", async (t) => {
  const f = await fixture(t);
  const predecessor = f.getCurrent();
  const counter = countSigns(f);
  const signer = f.accounts.plcSigner;
  const original = signer.signManagedMove.bind(signer);
  let faulted = false;
  signer.signManagedMove = async (...args) => {
    const persist = args.pop();
    return original(...args, async (signed, facts, cid) => {
      await persist(signed, facts, cid);
      if (!faulted) {
        faulted = true;
        throw new Error("fault after signed journal commit before return");
      }
    });
  };
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /fault after signed journal/,
  );
  assert.equal(createAccountCalls(f), 0);
  assert.equal(
    (await f.migration.transferStatus("transfer-1")).phase,
    "authorized",
  );
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.deepEqual(result, completedDrainMove(f));
  assert.equal(createAccountCalls(f), 1);
  await assertOnePlcOperation(f, predecessor, counter);
  assert.equal((await f.db.list("migration:history")).length, 1);
  assert.equal((await f.db.read("pds_placement_reservations")).length, 1);
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal(
    (await f.db.get("migration:history", "transfer-1")).authorization.drainId,
    "drain-1",
  );
});

for (const [name, input] of [
  ["did", { did: "" }],
  ["sourcePdsId", { sourcePdsId: undefined }],
  ["targetPdsId", { targetPdsId: 7 }],
  ["transferId", { transferId: "" }],
  ["drainId", { drainId: null }],
])
  test(`a drain move without a usable ${name} is refused before anything is written`, async (t) => {
    const f = await fixture(t);
    const before = await effects(f);
    await assert.rejects(f.migration.moveForDrain(drainMove(f, input)), {
      error: "InvalidRequest",
      status: 400,
    });
    assert.equal(await effects(f), before);
    assert.deepEqual(f.state.calls, []);
  });

const refusals = [
  {
    name: "a source that is not the account's host",
    input: { sourcePdsId: "pds2", targetPdsId: "pds1" },
    code: "DrainAccountIneligible",
  },
  {
    name: "a deactivated account with a scheduled deletion",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, {
        ...f.row,
        status: "deactivated",
        deleteAfter: "2027-01-01T00:00:00.000Z",
      }),
    code: "DrainAccountIneligible",
    expected: {
      status: "deactivated",
      deleteAfter: "2027-01-01T00:00:00.000Z",
    },
  },
  {
    name: "a provisioning account",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, { ...f.row, status: "provisioning" }),
    code: "DrainAccountIneligible",
    expected: { status: "provisioning" },
  },
  {
    name: "a deleted account",
    prepare: (f) =>
      f.db.set("accounts", f.row.did, { ...f.row, status: "deleted" }),
    code: "DrainAccountIneligible",
    expected: { status: "deleted" },
  },
  {
    name: "an unknown DID",
    input: { did: "did:plc:unknown" },
    code: "AuthorityNotManaged",
    status: 403,
  },
  {
    name: "another managed move pending for the DID",
    prepare: async (f) => {
      f.state.failures.set("pds2/com.atproto.server.createAccount", true);
      await assert.rejects(
        f.migration.importAccount(f.actor, userMove(f)),
        /connection loss/,
      );
    },
    input: { transferId: "transfer-2" },
    code: "OperationPending",
    pending: true,
  },
  {
    name: "an incoming transfer claim on the DID",
    prepare: async (f) => {
      assert.equal(
        await createActiveDidTransferStore(f.db).claim({
          did: f.row.did,
          operationId: "incoming-owner",
          transferKind: "incoming",
        }),
        true,
      );
    },
    code: "OperationConflict",
    claimed: true,
  },
];

for (const refusal of refusals)
  test(`a drain move for ${refusal.name} is refused with no effect`, async (t) => {
    const f = await fixture(t);
    await refusal.prepare?.(f);
    const before = await effects(f);
    const calls = f.state.calls.length;
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f, refusal.input)),
      { error: refusal.code, status: refusal.status ?? 409 },
    );
    // Only a refusal inside the admission comes after the checks of the source.
    assert.deepEqual(
      f.state.calls.splice(calls),
      refusal.claimed ? sourceChecks : [],
    );
    assert.equal(await effects(f), before);
    if (!refusal.pending) {
      assert.deepEqual(await f.db.list("migration:operations"), []);
      assert.deepEqual(await f.db.list("migration:history"), []);
      assert.deepEqual(await f.db.read("pds_placement_reservations"), []);
      assert.equal(
        (await f.db.read("active_did_transfers")).length,
        refusal.claimed ? 1 : 0,
      );
    }
    assert.equal(await f.migration.transferStatus("transfer-1"), null);
    assert.equal(await f.migration.transferStatus("transfer-2"), null);
    for (const [field, value] of Object.entries(refusal.expected ?? {}))
      assert.equal((await f.accounts.get(f.row.did))[field], value);
  });

test("an active account with an unverified email is moved", async (t) => {
  const f = await fixture(t);
  await f.db.set("accounts", f.row.did, { ...f.row, emailVerified: false });
  const result = await f.migration.moveForDrain(drainMove(f));
  assert.equal(result.status, "complete");
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
  assert.equal((await f.accounts.get(f.row.did)).status, "active");
  assert.equal(f.getProofUsed(), false);
});

for (const [name, options, interrupt, stopped, needsRecovery] of [
  [
    "after the source freeze",
    {},
    (f) =>
      f.state.failures.set("pds1/com.atproto.admin.updateSubjectStatus", true),
    async (f) => {
      assert.equal(f.state.source.active, false);
      assert.equal(f.state.target.exists, false);
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    },
    true,
  ],
  [
    "after target creation with a lost response",
    {},
    (f) => f.state.failures.set("pds2/com.atproto.server.createAccount", true),
    async (f) => {
      assert.equal(f.state.target.exists, true);
      assert.equal(createAccountCalls(f), 1);
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds1");
    },
    true,
  ],
  [
    "after local completion",
    { interruptCompletion: true },
    () => {},
    async (f) => {
      assert.equal(
        (await f.db.get("migration:history", "transfer-1")).phase,
        "complete",
      );
      assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    },
    false,
  ],
])
  test(`a drain move interrupted ${name} is finished by reconcile with one PLC operation`, async (t) => {
    const f = await fixture(t, options);
    const predecessor = f.getCurrent();
    const counter = countSigns(f);
    interrupt(f);
    await assert.rejects(
      f.migration.moveForDrain(drainMove(f)),
      /connection loss|Interrupted/,
    );
    await stopped(f);
    await f.reopen();
    let finished = (await f.migration.reconcile())[0];
    if (needsRecovery) {
      assert.equal(finished.status, "pending");
      await f.recover();
      finished = (await f.migration.reconcile())[0];
    }
    assert.equal(finished.status, "complete");
    assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
    assert.equal(createAccountCalls(f), 1);
    await assertOnePlcOperation(f, predecessor, counter);
    assert.deepEqual(
      await f.migration.moveForDrain(drainMove(f)),
      completedDrainMove(f),
    );
    assert.equal((await f.db.list("migration:history")).length, 1);
    assert.equal((await f.db.read("pds_placement_reservations")).length, 1);
    assert.deepEqual(
      (await f.db.get("migration:history", "transfer-1")).authorization,
      { kind: "host-drain", drainId: "drain-1" },
    );
    assert.equal(f.getProofUsed(), false);
  });

test("transferStatus reports no move, the pending phase and error, then complete", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.migration.transferStatus("transfer-1"), null);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    /connection loss/,
  );
  const pending = await f.migration.transferStatus("transfer-1");
  assert.deepEqual(Object.keys(pending).sort(), [
    "abandoned",
    "did",
    "id",
    "lastError",
    "phase",
    "sourcePdsId",
    "targetPdsId",
    "updatedAt",
  ]);
  assert.equal(pending.id, "transfer-1");
  assert.equal(pending.did, f.row.did);
  assert.equal(pending.phase, "operation-ready");
  assert.equal(pending.sourcePdsId, "pds1");
  assert.equal(pending.targetPdsId, "pds2");
  assert.ok(pending.lastError);
  assert.equal(await f.migration.transferStatus("transfer-2"), null);
  await f.reopen();
  assert.equal((await f.migration.reconcile())[0].status, "pending");
  await f.recover();
  assert.equal((await f.migration.reconcile())[0].status, "complete");
  const finished = await f.migration.transferStatus("transfer-1");
  assert.equal(finished.phase, "complete");
  assert.equal(finished.lastError, null);
});

test("the owner's move still needs the owner and a valid proof for an account a drain move would accept", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.migration.importAccount(undefined, userMove(f)), {
    error: "Forbidden",
  });
  await assert.rejects(
    f.migration.importAccount(f.actor, { ...userMove(f), token: "wrong" }),
    { message: "InvalidToken" },
  );
  assert.equal(await f.migration.status(f.actor), null);
  assert.deepEqual(await f.db.list("migration:history"), []);
  assert.deepEqual(f.state.calls, sourceChecks);
  assert.equal(
    (await f.migration.moveForDrain(drainMove(f))).status,
    "complete",
  );
});

test("an owner's move of blobs that cannot be copied is refused while the account is active", async (t) => {
  const f = await fixture(t);
  const { source, takenDownBlobs, failures } = f.state;
  const [cid] = source.references;
  const bytes = source.blobs.get(cid);
  const references = source.references;
  const account = await f.accounts.get(f.row.did);
  const { sendOperation } = f.accounts.plcClient;
  let publications = 0;
  f.accounts.plcClient.sendOperation = (...args) => {
    publications += 1;
    return sendOperation(...args);
  };
  /** Refused at the request for the code and at the move, after `reads`. The
   * PDS fails the read `failing` once for each. */
  const refused = async (
    [code, status, message],
    { reads = blobChecks, failing } = {},
  ) => {
    for (const attempt of [
      () => f.migration.requestMigration(f.actor, { pdsId: "pds2" }),
      () => f.migration.importAccount(f.actor, userMove(f)),
    ]) {
      f.state.calls.length = 0;
      if (failing) failures.set(failing, true);
      await assert.rejects(attempt(), (failure) => {
        assert.deepEqual([failure.error, failure.status], [code, status]);
        assert.match(failure.message, message);
        assert.ok(failure.message.length <= 300);
        // The route's answer keeps the code.
        assert.equal(requestFailureEvent(status, failure).code, code);
        return true;
      });
      assert.deepEqual(f.state.calls, reads);
    }
    assert.equal(publications, 0);
    assert.equal(source.active, true);
    assert.deepEqual(await f.accounts.get(f.row.did), account);
    assert.deepEqual(await f.db.list("migration:operations"), []);
    assert.deepEqual(await f.db.list("migration:history"), []);
    assert.deepEqual(await f.db.read("active_did_transfers"), []);
    assert.deepEqual(await f.db.read("pds_placement_reservations"), []);
  };
  takenDownBlobs.add(cid);
  await refused([
    "MigrationBlobsUnavailable",
    409,
    /1 taken down, 0 missing\. .*no code was used up\. Delete the posts.*ask whoever runs your PDS/,
  ]);
  takenDownBlobs.clear();
  source.blobs.delete(cid);
  await refused([
    "MigrationBlobsUnavailable",
    409,
    /0 taken down, 1 missing\. .*Delete the posts/,
  ]);
  source.blobs.set(cid, bytes);
  source.references = new Set(
    Array.from({ length: 1001 }, (_, index) => `blob-${index}`),
  );
  await refused(
    [
      "MigrationLimitExceeded",
      409,
      /has 1001 blobs .*may copy 1000\. .*Delete posts.*ask whoever runs this service/,
    ],
    { reads: blobChecks.slice(0, 1) },
  );
  source.references = references;
  await refused(["UpstreamUnavailable", 503, /could not check/], {
    failing: blobChecks[2],
  });

  // The fixture's code works once, and it was not used up.
  const moved = await f.migration.importAccount(f.actor, userMove(f));
  assert.equal(moved.status, "complete");
});

test("a saved move of the owner is resumed without another look at its blobs", async (t) => {
  const f = await fixture(t);
  f.state.failures.set("pds2/com.atproto.server.createAccount", true);
  await assert.rejects(f.migration.importAccount(f.actor, userMove(f)));
  const saved = await f.migration.status(f.actor);
  await f.recover();
  let charged = 0;
  f.security.chargeBlobCheck = () => {
    charged += 1;
  };
  f.state.calls.length = 0;
  await f.migration.requestMigration(f.actor, { pdsId: "pds2" });
  const resumed = await f.migration.resumeForBrowser(f.actor, {
    did: f.row.did,
    pdsId: "pds2",
    operationId: saved.id,
  });
  assert.equal(resumed.status, "complete");
  assert.equal(charged, 0);
  assert.ok(!f.state.calls.includes("pds1/com.atproto.admin.getSubjectStatus"));
});

test("a drain move refused at admission is refused again on replay and the spent id is never re-admitted; a new id completes", async (t) => {
  const f = await fixture(t);
  await f.registryLifecycle.transition(
    "pds2",
    "drain",
    1,
    1,
    "drain-before-drain-move",
  );
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  const refused = await f.db.get("migration:history", "transfer-1");
  assert.equal(refused.phase, "refused");
  assert.equal(refused.placementRefused, true);
  assert.equal(
    (await f.migration.transferStatus("transfer-1")).phase,
    "refused",
  );
  assert.deepEqual(await f.db.read("active_did_transfers"), []);
  assert.equal(
    f.state.calls.filter((call) => call.startsWith("pds2/")).length,
    0,
  );
  const before = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  assert.equal(await effects(f), before);

  await f.registryLifecycle.transition(
    "pds2",
    "enable",
    1,
    2,
    "reenable-for-drain-move",
  );
  const enabled = await effects(f);
  await assert.rejects(
    f.migration.moveForDrain(drainMove(f)),
    destinationRefusal,
  );
  assert.equal(await effects(f), enabled, "the spent id stays refused");

  const result = await f.migration.moveForDrain(
    drainMove(f, { transferId: "transfer-2" }),
  );
  assert.deepEqual(result, completedDrainMove(f, "transfer-2"));
  assert.equal((await f.db.list("migration:history")).length, 2);
  assert.deepEqual(
    await f.db.get("migration:history", "transfer-1"),
    refused,
    "the refused record is kept unchanged",
  );
  assert.equal(
    (await f.db.get("migration:history", "transfer-2")).phase,
    "complete",
  );
  assert.equal((await f.accounts.get(f.row.did)).pdsId, "pds2");
});

for (const state of ["complete", "unfinished"])
  for (const [name, overrides] of [
    ["another source host", { sourcePdsId: "pds3" }],
    ["another destination", { targetPdsId: "pds3" }],
    ["another DID", { did: "did:plc:other" }],
  ])
    test(`a ${state} drain move's id used for ${name} is a conflict with no effect`, async (t) => {
      const f = await fixture(t);
      if (state === "unfinished") {
        f.state.failures.set("pds2/com.atproto.server.createAccount", true);
        await assert.rejects(
          f.migration.moveForDrain(drainMove(f)),
          /connection loss/,
        );
      } else await f.migration.moveForDrain(drainMove(f));
      const before = await effects(f);
      await assert.rejects(f.migration.moveForDrain(drainMove(f, overrides)), {
        error: "OperationConflict",
        status: 409,
      });
      assert.equal(await effects(f), before);
    });

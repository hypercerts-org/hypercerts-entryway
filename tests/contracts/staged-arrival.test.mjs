import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { cidForCbor } from "@atproto/common";
import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import * as plc from "@did-plc/lib";
import { Secp256k1MigrationPlcSigner } from "../../dist/src/plc/signing.js";
import { importJWK, jwtVerify } from "jose";
import {
  fixture,
  handle,
  endpoint,
} from "../support/helpers/incoming-arrival-fixture.mjs";
import { summarizeArrival } from "../../dist/src/features/external-migration/arrival-summary.js";
import { createInvites } from "../../dist/src/features/account-registration/invites.mjs";
import { createPdsDrainStore } from "../../dist/src/database/drizzle/pds-drain.js";
import { createPdsRetention } from "../../dist/src/database/drizzle/pds-retention.js";
import { createHostDrainer } from "../../dist/src/features/pds-registry/drain-hosts.js";
import {
  stagedRotationKeys,
  reapprovedSource,
  validateStagedMove,
} from "../../dist/src/plc/policy.js";

const create = "com.atproto.server.createAccount";
const reserveSigningKey = "com.atproto.server.reserveSigningKey";
const neverReserved = "A staged arrival never reserves a repository key";

/** Like a stock PDS, the destination names the repository key it installed
 * only for an account that exists. */
function installedCredentials(f, verificationMethods) {
  return f.backendState.exists
    ? Response.json({ verificationMethods })
    : Response.json(
        { error: "AccountNotFound", message: "Account not found" },
        { status: 400 },
      );
}

for (const scenario of ["interrupted", "acknowledged", "direct"]) {
  const direct = scenario === "direct";
  test(`staged arrival keeps the source canonical through transfer and validates ${scenario} cutover`, async (t) => {
    let registry;
    const f = await fixture(t, "modern", "distinct-handle", "", {
      stagedIncomingMigration: true,
      onRegistry(value) {
        registry = value;
      },
    });
    const target = f.hosts[0];
    // A staged host nominated by a root URL publishes its origin, without a
    // trailing slash, as the DID service endpoint.
    const savedEndpoint = new URL(endpoint).origin;
    let missing = true;
    let creates = 0;
    let failAfterActivation = false;
    const intercepted = [];
    const ordinaryFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      const request = new URL(url);
      const method = request.pathname.split("/").at(-1);
      if (method === reserveSigningKey) throw new Error(neverReserved);
      if ([create, "com.atproto.admin.updateSubjectStatus"].includes(method)) {
        intercepted.push(method);
        const jwt = await jwtVerify(
          options.headers.authorization.slice(7),
          await importJWK(f.config.jwtJwk, "ES256K"),
          {
            issuer: f.config.serviceDid,
            audience: target.did,
            algorithms: ["ES256K"],
            typ: "JWT",
          },
        );
        assert.equal(jwt.payload.lxm, method);
        if (method === "com.atproto.admin.updateSubjectStatus") {
          assert.equal(JSON.parse(options.body).deactivated.applied, false);
          f.backendState.activations++;
          f.backendState.deactivated = false;
          return Response.json({});
        }
        assert.deepEqual(JSON.parse(options.body), { did: f.did, handle });
        assert.equal(f.audit.length, 1);
        creates++;
        f.backendState.exists = true;
        f.backendState.deactivated = true;
        return Response.json({
          did: f.did,
          handle,
          accessJwt: "discarded",
          refreshJwt: "discarded",
        });
      }
      if (method === "com.atproto.repo.listMissingBlobs") {
        if (failAfterActivation && !f.backendState.deactivated) {
          failAfterActivation = false;
          throw new Error("destination unavailable");
        }
        assert.equal(request.searchParams.get("limit"), "1");
        return Response.json({ blobs: missing ? [{ cid: "missing" }] : [] });
      }
      if (method === "com.atproto.server.checkAccountStatus")
        return Response.json({
          activated: !f.backendState.deactivated,
          validDid:
            f.audit.at(-1).operation.services.atproto_pds.endpoint ===
            savedEndpoint,
        });
      if (method === "com.atproto.identity.getRecommendedDidCredentials")
        return installedCredentials(f, { atproto: f.repository.did() });
      return ordinaryFetch(url, options);
    };
    const userKey = (await Secp256k1Keypair.create()).did();
    const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
      did: f.did,
      handle,
      ...(direct ? {} : { retireRotationKeys: f.predecessor.rotationKeys }),
    });
    assert.equal(prepared.migrationMode, "staged");
    assert.equal(prepared.handoff, undefined);
    const approved = direct
      ? [...f.predecessor.rotationKeys, f.hot.did()]
      : [f.hot.did()];
    assert.deepEqual(prepared.approvedRotationKeys, approved);
    const invitation = await createInvites({
      db: f.db,
      config: f.config,
      accounts: { get: async () => null },
    });
    const { code } = await invitation.createInviteCode({ useCount: 1 });
    const createInput = {
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(create),
      body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
    };
    await assert.rejects(
      f.composed.createIncomingAccount({
        ...createInput,
        presentation: await f.credential(),
      }),
    );
    assert.equal(await f.arrivals.readArrivalAccess(f.did), null);
    // A saved offer whose destination can no longer accept it is refused
    // before any destination request and leaves nothing claimed.
    await registry.lifecycle.transition("pds1", "drain", 1, 1, "drain-staged");
    await assert.rejects(f.composed.createIncomingAccount(createInput), {
      code: "PdsLifecycleIneligible",
    });
    assert.equal(await f.arrivals.readArrivalAccess(f.did), null);
    assert.equal(
      (
        await f.arrivals.readArrivalAggregate(
          prepared.operationId,
          f.principal.userId,
        )
      ).reservation,
      null,
    );
    assert.deepEqual(intercepted, []);
    await registry.lifecycle.transition(
      "pds1",
      "enable",
      1,
      2,
      "enable-staged",
    );
    if (!direct) {
      const retiredKey = f.predecessor.rotationKeys[0];
      await assert.rejects(
        f.composed.createIncomingAccount({
          ...createInput,
          body: { ...createInput.body, recoveryKey: retiredKey },
        }),
        { error: "InvalidRequest" },
      );
      // Independently exercise the transaction's defense against a retired key.
      const record = f.arrivals.recordArrivalReplay;
      const entry = t.mock.method(
        f.arrivals,
        "recordArrivalReplay",
        async (owner, version, facts, proof, options) => {
          await assert.rejects(
            record(owner, version, facts, proof, { recoveryKey: retiredKey }),
            { code: "InvalidAccount" },
          );
          entry.mock.restore();
          return record(owner, version, facts, proof, options);
        },
      );
    }
    const session = await f.composed.createIncomingAccount(createInput);
    assert.equal(session.active, false);
    assert.equal(creates, 1);
    assert.equal(f.audit.length, 1);
    assert.equal(f.backendState.pauses, 0);
    assert.equal((await f.arrivals.readArrivalAccess(f.did)).bound, true);
    const final = await plc.signOperation(
      plc.formatAtprotoOp({
        signingKey: f.repository.did(),
        handle,
        pds: savedEndpoint,
        rotationKeys: [userKey, ...approved],
        prev: f.head,
      }),
      f.source,
    );
    const ready = () =>
      f.composed.activateArrivalWithCredential(session.accessJwt);
    f.setDirectoryFault("unavailable");
    await assert.rejects(ready, { code: "AccountUnavailable" });
    f.setDirectoryFault("");
    await assert.rejects(ready, { code: "IdentityConflict" });
    const submission = {
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(),
      body: { operation: final },
    };
    await assert.rejects(f.composed.submitIncomingHandoff(submission), {
      code: "OperationConflict",
    });
    assert.equal(f.audit.length, 1);
    assert.equal(f.publicationAttempts.length, 0);
    if (direct) {
      f.audit.push({
        did: f.did,
        cid: String(await cidForCbor(final)),
        operation: final,
        nullified: false,
        createdAt: new Date().toISOString(),
      });
      const changedSigner = t.mock.method(
        Secp256k1MigrationPlcSigner.prototype,
        "publicKey",
        () => userKey,
      );
      await assert.rejects(ready(), /Restore the approved Entryway/);
      assert.equal(f.backendState.activations, 0);
      assert.equal(
        (
          await f.arrivals.readArrivalAggregate(
            prepared.operationId,
            f.principal.userId,
          )
        ).signedOperations.length,
        0,
      );
      changedSigner.mock.restore();
      await assert.rejects(ready, { code: "OperationConflict" });
      missing = false;
    } else {
      missing = false;
      const { sig: _sourceSignature, ...sourceFacts } = f.predecessor;
      const { sig: _oldSignature, ...moveFacts } = final;
      const updated = await plc.signOperation(
        {
          ...sourceFacts,
          alsoKnownAs: ["at://updated.example.test"],
          prev: f.head,
        },
        f.source,
      );
      const updatedHead = String(await cidForCbor(updated));
      const dispatch = f.ownership.dispatch;
      let dispatchCount = 0;
      const race = t.mock.method(
        f.ownership,
        "dispatch",
        async (input, callbacks) => {
          if (input.step !== "incoming-cutover")
            return dispatch(input, callbacks);
          return dispatch(input, {
            ...callbacks,
            send: async () => {
              if (++dispatchCount === 1)
                throw new Error("interrupted before send");
              // Change the source after the second durable marker and before the send.
              f.audit.push({
                did: f.did,
                operation: updated,
                cid: updatedHead,
                nullified: false,
                createdAt: new Date().toISOString(),
              });
              race.mock.restore();
              // Exercise an actual acknowledged receipt with a null result, with
              // the source update visible when the caller observes the directory.
              return scenario === "acknowledged" ? null : callbacks.send();
            },
          });
        },
      );
      await assert.rejects(
        f.composed.submitIncomingHandoff(submission),
        /interrupted before send/,
      );
      const first = await f.store.pendingExternal(`arrival:${f.did}`);
      await f.store.approveRecovery({
        operationId: first.operationId,
        externalAttemptId: first.id,
        executionAttemptId: first.executionAttemptId,
        target: first.target,
        dispatcherIsolationReference: "case/first-isolation",
        upstreamDrainReference: "case/first-drain",
        action: "retry-if-safe",
      });
      await assert.rejects(f.composed.submitIncomingHandoff(submission), {
        code: "OperationRecoveryRequired",
      });
      const receipt = await f.store.pendingExternal(`arrival:${f.did}`);
      assert.equal(receipt.step, "incoming-cutover");
      if (scenario === "acknowledged") {
        assert.equal(receipt.state, "acknowledged");
        assert.equal(receipt.result, null);
        const row = (await f.db.read("external_operation_attempts")).find(
          (item) => item.id === receipt.id,
        );
        assert.equal(row.result, "null");
      }
      const blocked = await f.arrivals.readArrivalAccess(f.did);
      await assert.rejects(
        f.composed.reapproveArrival(f.request, "fresh-otp", {
          operationId: prepared.operationId,
          expectedVersion: blocked.version,
          expectedPlcHead: updatedHead,
        }),
        { code: "OperationRecoveryRequired" },
      );
      await f.store.approveRecovery({
        operationId: receipt.operationId,
        externalAttemptId: receipt.id,
        executionAttemptId: receipt.executionAttemptId,
        target: receipt.target,
        dispatcherIsolationReference: "case/isolation",
        upstreamDrainReference: "case/drain",
        action: "retry-if-safe",
      });
      assert.equal(
        (
          await f.arrivals.readArrivalAggregate(
            prepared.operationId,
            f.principal.userId,
          )
        ).signedOperations.length,
        1,
      );
      assert.equal(
        summarizeArrival(
          await f.arrivals.readArrivalAggregate(
            prepared.operationId,
            f.principal.userId,
          ),
        ).mayReapproveSource,
        true,
      );
      const predecessor = (await f.db.read("external_operation_attempts")).find(
        (item) => item.id === first.id,
      );
      assert.deepEqual(JSON.parse(predecessor.result), {
        recovery: "replay-safe",
      });
      const attemptsTable = f.db.tables.external_operation_attempts;
      await f.db.update(
        "external_operation_attempts",
        { intent_digest: "a".repeat(64) },
        eq(attemptsTable.id, first.id),
      );
      assert.equal(
        summarizeArrival(
          await f.arrivals.readArrivalAggregate(
            prepared.operationId,
            f.principal.userId,
          ),
        ).mayReapproveSource,
        false,
      );
      await f.db.update(
        "external_operation_attempts",
        { intent_digest: predecessor.intent_digest },
        eq(attemptsTable.id, first.id),
      );

      assert.equal(f.publicationAttempts.length, 0);
      const status = await f.arrivals.readArrivalAccess(f.did);
      const consent = {
        operationId: prepared.operationId,
        expectedVersion: status.version,
        expectedPlcHead: updatedHead,
      };
      await assert.rejects(
        f.composed.reapproveArrival(f.request, "wrong", consent),
        { error: "ArrivalProofRequired" },
      );
      await assert.rejects(
        f.composed.reapproveArrival(f.request, "fresh-otp", {
          ...consent,
          expectedPlcHead: f.head,
        }),
        { code: "IdentityConflict" },
      );
      const originalReceipt = (
        await f.db.read("external_operation_attempts")
      ).find((item) => item.id === receipt.id);
      for (const result of ["{}", "true", "not-json", '"null"']) {
        await f.db.update(
          "external_operation_attempts",
          { result },
          eq(attemptsTable.id, receipt.id),
        );
        assert.equal(
          summarizeArrival(
            await f.arrivals.readArrivalAggregate(
              prepared.operationId,
              f.principal.userId,
            ),
          ).mayReapproveSource,
          false,
        );
      }
      await f.db.update(
        "external_operation_attempts",
        { result: originalReceipt.result },
        eq(attemptsTable.id, receipt.id),
      );
      for (const recovery of [
        null,
        "[]",
        JSON.stringify([
          {
            ...JSON.parse(originalReceipt.recovery)[0],
            externalAttemptId: "wrong",
          },
        ]),
      ]) {
        await f.db.update(
          "external_operation_attempts",
          { recovery },
          eq(attemptsTable.id, receipt.id),
        );
        const summary = summarizeArrival(
          await f.arrivals.readArrivalAggregate(
            prepared.operationId,
            f.principal.userId,
          ),
        );
        assert.equal(summary.mayReapproveSource, false);
        if (recovery === null)
          await assert.rejects(
            f.composed.reapproveArrival(f.request, "fresh-otp", consent),
            { code: "OperationRecoveryRequired" },
          );
      }
      await f.db.update(
        "external_operation_attempts",
        { recovery: originalReceipt.recovery },
        eq(attemptsTable.id, receipt.id),
      );
      const approvedUpdate = await f.composed.reapproveArrival(
        f.request,
        "fresh-otp",
        consent,
      );
      const retired = (await f.db.read("external_operation_attempts")).find(
        (item) => item.id === receipt.id,
      );
      assert.equal(retired.state, "acknowledged");
      assert.deepEqual(JSON.parse(retired.result), {
        recovery: "superseded",
        intentDigest: retired.intent_digest,
      });
      assert.equal(
        JSON.parse(retired.recovery)[0].dispatcherIsolationReference,
        "case/isolation",
      );
      assert.equal(approvedUpdate.expectedPlcHead, updatedHead);
      assert.deepEqual(approvedUpdate.approvedRotationKeys, [
        userKey,
        ...approved,
      ]);
      assert.equal(approvedUpdate.version, status.version + 1);
      await assert.rejects(
        f.composed.createIncomingAccount(createInput),
        /Credentials were already issued/,
      );
      assert.equal(creates, 1);
      submission.body.operation = await plc.signOperation(
        { ...moveFacts, prev: updatedHead },
        f.source,
      );
      await assert.rejects(f.composed.submitIncomingHandoff(submission), {
        code: "OperationConflict",
      });
      await f.db.update(
        "external_operation_attempts",
        { recovery: null },
        eq(attemptsTable.id, receipt.id),
      );
      submission.presentation = await f.credential();
      await assert.rejects(f.composed.submitIncomingHandoff(submission), {
        code: "OperationRecoveryRequired",
      });
      await f.db.update(
        "external_operation_attempts",
        { recovery: retired.recovery },
        eq(attemptsTable.id, receipt.id),
      );
      submission.presentation = await f.credential();
      const changedSigner = t.mock.method(
        Secp256k1MigrationPlcSigner.prototype,
        "publicKey",
        () => userKey,
      );
      await assert.rejects(
        f.composed.submitIncomingHandoff(submission),
        /Restore the approved Entryway/,
      );
      assert.equal(f.publicationAttempts.length, 0);
      changedSigner.mock.restore();
      // The saved contract governs this arrival: the seeded revision is
      // immutable, so no later capability change can alter this cutover.
      await f.composed.submitIncomingHandoff(submission);
      await f.composed.submitIncomingHandoff(submission);
      assert.equal(f.publicationAttempts.length, 1);
    }
    const another = await f.composed.refreshArrivalSession(session.refreshJwt);
    failAfterActivation = true;
    await assert.rejects(ready(), { code: "AccountUnavailable" });
    assert.equal(f.backendState.activations, 1);
    const activated = await ready();
    assert.deepEqual(await ready(), activated);
    await assert.rejects(
      f.composed.activateArrivalWithCredential(session.refreshJwt),
    );
    await assert.rejects(
      f.composed.activateArrivalWithCredential(another.accessJwt),
    );
    await assert.rejects(f.composed.authorizeArrivalAccess(session.accessJwt));
    assert.equal(f.audit.length, direct ? 2 : 3);
    assert.equal(f.backendState.activations, 1);
    assert.equal((await f.storage.getByDid(f.did)).status, "active");
    assert.ok(
      (await f.arrivals.readArrivalFamilies(prepared.operationId)).every(
        (family) => family.revokedAt !== null,
      ),
    );
    await assert.rejects(f.composed.refreshArrivalSession(session.refreshJwt));
    t.mock.timers.enable({ apis: ["Date"] });
    t.mock.timers.tick(6 * 60 * 1000);
    await assert.rejects(ready());
    assert.equal(f.backendState.activations, 1);
  });
}

/** A claimed staged arrival against a destination stub, ready to create. */
async function stagedCreation(t) {
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
  });
  const state = { creates: 0, missing: false };
  installStagedDestinationFetch(f, new URL(endpoint).origin, state);
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const { code } = await (
    await createInvites({
      db: f.db,
      config: f.config,
      accounts: { get: async () => null },
    })
  ).createInviteCode({ useCount: 1 });
  const createInput = {
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(create),
    body: {
      did: f.did,
      handle,
      inviteCode: code,
      recoveryKey: (await Secp256k1Keypair.create()).did(),
    },
  };
  const reservation = async () => {
    const [row] = await f.db.read("arrival_reservations");
    return (
      row && {
        signing_key: row.signing_key,
        uncertain_reason: row.uncertain_reason,
      }
    );
  };
  return { f, state, createInput, reservation };
}

test("a staged arrival records the key its destination installed and resumes an interrupted record without a second create", async (t) => {
  const { f, state, createInput, reservation } = await stagedCreation(t);
  const interrupted = t.mock.method(
    f.arrivals,
    "recordReservationResult",
    async () => {
      interrupted.mock.restore();
      throw new Error("interrupted before the key record");
    },
  );
  await assert.rejects(
    f.composed.createIncomingAccount(createInput),
    /interrupted before the key record/,
  );
  assert.equal(state.creates, 1);
  assert.deepEqual(await reservation(), {
    signing_key: null,
    uncertain_reason: null,
  });
  // The creation was the arrival's first request to the host, so it carried
  // the placement fence; no key was reserved beforehand.
  const attempts = await f.db.read("external_operation_attempts");
  const [placement] = await f.db.read("pds_placement_reservations");
  assert.equal(placement.state, "dispatched");
  assert.equal(
    attempts.find((attempt) => attempt.id === placement.first_attempt_id)?.step,
    "incoming-creation",
  );
  assert.deepEqual(
    attempts.map((attempt) => attempt.method),
    [create],
  );
  // The retry re-reads the installed key; the account is never created twice.
  const session = await f.composed.createIncomingAccount(createInput);
  assert.equal(session.active, false);
  assert.equal(state.creates, 1);
  assert.deepEqual(await reservation(), {
    signing_key: f.repository.did(),
    uncertain_reason: null,
  });
  assert.equal((await f.arrivals.readArrivalAccess(f.did)).bound, true);
});

test("a staged destination reporting a different key after it was recorded is kept for recovery", async (t) => {
  const { f, state, createInput, reservation } = await stagedCreation(t);
  const interrupted = t.mock.method(
    f.arrivals,
    "bindProvisionedArrival",
    async () => {
      interrupted.mock.restore();
      throw new Error("interrupted before binding");
    },
  );
  await assert.rejects(
    f.composed.createIncomingAccount(createInput),
    /interrupted before binding/,
  );
  assert.deepEqual(await reservation(), {
    signing_key: f.repository.did(),
    uncertain_reason: null,
  });
  state.signingKey = (await Secp256k1Keypair.create()).did();
  await assert.rejects(f.composed.createIncomingAccount(createInput), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(state.creates, 1);
  assert.deepEqual(await reservation(), {
    signing_key: f.repository.did(),
    uncertain_reason: "saved-key-differs",
  });
  assert.equal((await f.arrivals.readArrivalAccess(f.did)).bound, false);
});

test("a staged arrival refuses an actor already on the destination without its creation receipt", async (t) => {
  const { f, state, createInput, reservation } = await stagedCreation(t);
  f.backendState.exists = true;
  f.backendState.deactivated = true;
  await assert.rejects(f.composed.createIncomingAccount(createInput), {
    code: "OperationRecoveryRequired",
  });
  assert.equal(state.creates, 0);
  assert.equal((await reservation())?.signing_key ?? null, null);
  assert.equal((await f.db.read("external_operation_attempts")).length, 0);
});

test("a staged submit names the KEM key the destination reports and refuses the predecessor's own", async (t) => {
  const f = await fixture(t, "modern", "previous-kem", "", {
    stagedIncomingMigration: true,
  });
  const destinationKem = (await P256Keypair.create()).did();
  const sourceKem = f.predecessor.verificationMethods.atproto_kem;
  assert.ok(sourceKem, "the predecessor document carries its own #atproto_kem");
  assert.notEqual(sourceKem, destinationKem);
  const savedEndpoint = new URL(endpoint).origin;
  const ordinaryFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === reserveSigningKey) throw new Error(neverReserved);
    if (method === create) {
      f.backendState.exists = true;
      f.backendState.deactivated = true;
      return Response.json({
        did: f.did,
        handle,
        accessJwt: "discarded",
        refreshJwt: "discarded",
      });
    }
    if (method === "com.atproto.repo.listMissingBlobs")
      return Response.json({ blobs: [] });
    if (method === "com.atproto.server.checkAccountStatus")
      return Response.json({
        activated: !f.backendState.deactivated,
        validDid: false,
      });
    if (method === "com.atproto.identity.getRecommendedDidCredentials")
      return installedCredentials(f, {
        atproto: f.repository.did(),
        atproto_kem: destinationKem,
      });
    return ordinaryFetch(url, options);
  };
  const userKey = (await Secp256k1Keypair.create()).did();
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const { code } = await (
    await createInvites({
      db: f.db,
      config: f.config,
      accounts: { get: async () => null },
    })
  ).createInviteCode({ useCount: 1 });
  await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(create),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  const move = (kemKey) =>
    plc.signOperation(
      {
        ...plc.formatAtprotoOp({
          signingKey: f.repository.did(),
          handle,
          pds: savedEndpoint,
          rotationKeys: [userKey, ...prepared.approvedRotationKeys],
          prev: f.head,
        }),
        verificationMethods: {
          atproto: f.repository.did(),
          ...(kemKey ? { atproto_kem: kemKey } : {}),
        },
      },
      f.source,
    );
  const submit = async (kemKey) =>
    f.composed.submitIncomingHandoff({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(),
      body: { operation: await move(kemKey) },
    });
  const signedMoves = async () =>
    (
      await f.arrivals.readArrivalAggregate(
        prepared.operationId,
        f.principal.userId,
      )
    ).signedOperations.filter((item) => item.kind === "destination-move");
  const attempts = async () =>
    (await f.db.read("external_operation_attempts")).length;
  const before = await attempts();
  // The predecessor document's own #atproto_kem, and a move that names no
  // #atproto_kem although the destination reports one, are refused before
  // anything is recorded or dispatched.
  for (const named of [sourceKem, undefined]) {
    await assert.rejects(submit(named), {
      status: 400,
      error: "InvalidPlcOperation",
    });
    assert.deepEqual(await signedMoves(), []);
    assert.equal(f.publicationAttempts.length, 0);
    assert.equal(await attempts(), before);
  }
  // The destination's own key is accepted, recorded and dispatched.
  await submit(destinationKem);
  const [recorded] = await signedMoves();
  assert.equal(
    recorded.operation.verificationMethods.atproto_kem,
    destinationKem,
  );
  assert.equal(f.publicationAttempts.length, 1);
  // Activation also verifies canonical #atproto_kem against the destination's reported key.
  const wrongKem = (await P256Keypair.create()).did();
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === "com.atproto.identity.getRecommendedDidCredentials")
      return Response.json({
        verificationMethods: {
          atproto: f.repository.did(),
          atproto_kem: wrongKem,
        },
      });
    return savedFetch(url, options);
  };
  try {
    await assert.rejects(
      f.composed.activateArrivalAsUser(f.request, "fresh-otp", {
        operationId: prepared.operationId,
        expectedVersion: (await f.arrivals.readArrivalAccess(f.did)).version,
      }),
      { code: "IdentityConflict" },
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test("a staged arrival offered before a credential-only promotion is refused as a changed destination", async (t) => {
  let seeded;
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
    onRegistry(value) {
      seeded = value;
    },
  });
  const destination = f.hosts[0];
  const requests = [];
  const ordinaryFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (new URL(url).origin === new URL(destination.url).origin)
      requests.push(String(url));
    return ordinaryFetch(url, options);
  };
  t.after(() => {
    globalThis.fetch = ordinaryFetch;
  });
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });
  const createInput = async () => ({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(create),
    body: {
      did: f.did,
      handle,
      inviteCode: code,
      recoveryKey: (await Secp256k1Keypair.create()).did(),
    },
  });
  const unclaimed = async () => {
    assert.equal(await f.arrivals.readArrivalAccess(f.did), null);
    const aggregate = await f.arrivals.readArrivalAggregate(
      prepared.operationId,
      f.principal.userId,
    );
    assert.equal(aggregate.arrival.claimOperationId, null);
    assert.equal(aggregate.reservation, null);
    assert.deepEqual(requests, []);
    assert.equal((await f.db.read("external_operation_attempts")).length, 0);
  };
  // A drained host under the saved revision is only temporarily ineligible.
  await seeded.lifecycle.transition("pds1", "drain", 1, 1, "drain-offer");
  await assert.rejects(f.composed.createIncomingAccount(await createInput()), {
    code: "PdsLifecycleIneligible",
  });
  await seeded.lifecycle.transition("pds1", "enable", 1, 2, "enable-offer");
  await unclaimed();
  // A credential-only promotion keeps the mode and endpoint but not the pin.
  const candidate = await seeded.registry.stageHostWithCredentials(
    {
      host: {
        hostId: "pds1",
        serviceDid: destination.did,
        publicUrl: new URL(destination.url).toString(),
        internalUrl: new URL(destination.url).toString(),
        order: 0,
        stagedIncomingMigration: true,
      },
      credentials: { inboundToken: randomBytes(32).toString("base64url") },
    },
    1,
    "stage-credential",
  );
  assert.equal(candidate.revision, 2);
  const { attemptId } = await seeded.checks.begin("pds1", 2);
  await seeded.checks.complete("pds1", 2, attemptId, {
    publicDidOk: true,
    internalDidOk: true,
    publicMetadataOk: true,
    internalMetadataOk: true,
    adminAttempted: true,
    adminOk: true,
    reason: "ok",
  });
  const promoted = await seeded.enrollment.promote("pds1", {
    revision: 2,
    receiptId: attemptId,
    idempotencyKey: "promote-credential",
    configurationApplied: true,
    restartedBeforeCheck: true,
  });
  assert.deepEqual(promoted.changes, ["inbound"]);
  // Placement waits for samples under the promoted revision: still a change.
  await assert.rejects(f.composed.createIncomingAccount(await createInput()), {
    code: "ArrivalDestinationChanged",
    status: 409,
  });
  await unclaimed();
  // Healthy under the promoted revision, the saved pin is still refused.
  const active = await seeded.registry.readHostRevision("pds1", 2);
  for (let pass = 0; pass < 2; pass++)
    await seeded.health.complete(
      await seeded.health.claim("pds1", 2, 30_000, 0, seeded.policyFor(active)),
      { publicOk: true, internalOk: true },
    );
  await assert.rejects(f.composed.createIncomingAccount(await createInput()), {
    code: "ArrivalDestinationChanged",
    status: 409,
  });
  await unclaimed();
});

test("staged custody retains non-ATProto services, methods and aliases and rejects unapproved removals", async () => {
  const source = await Secp256k1Keypair.create();
  const entryway = await Secp256k1Keypair.create();
  const rotationKeys = [source.did(), entryway.did()];
  for (const remove of [
    [source.did(), source.did()],
    [entryway.did()],
    ["did:key:unknown"],
  ])
    assert.throws(() =>
      stagedRotationKeys([source.did()], entryway.did(), remove),
    );
  const facts = plc.formatAtprotoOp({
    signingKey: source.did(),
    handle,
    pds: "https://source.example.test",
    rotationKeys: [source.did()],
    prev: null,
  });
  facts.services.extra = {
    type: "Other",
    endpoint: "https://other.example.test",
  };
  facts.verificationMethods.other = source.did();
  facts.alsoKnownAs.unshift("https://example.test/profile");
  facts.alsoKnownAs.push("at://secondary.example.test");
  const predecessor = await plc.signOperation(facts, source);
  for (const edit of [
    {
      services: {
        ...facts.services,
        atproto_pds: {
          type: "AtprotoPersonalDataServer",
          endpoint: "https://different.example.test",
        },
      },
    },
    {
      verificationMethods: {
        ...facts.verificationMethods,
        atproto: entryway.did(),
      },
    },
    { rotationKeys },
  ]) {
    const intermediate = await plc.signOperation(
      { ...facts, ...edit, prev: String(await cidForCbor(predecessor)) },
      source,
    );
    const restored = await plc.signOperation(
      { ...facts, prev: String(await cidForCbor(intermediate)) },
      source,
    );
    await assert.rejects(
      reapprovedSource(
        predecessor,
        [intermediate, restored],
        String(await cidForCbor(restored)),
      ),
    );
  }
  const ordered = await plc.signOperation({ ...facts, rotationKeys }, source);
  const siblingFacts = {
    ...facts,
    rotationKeys,
    prev: String(await cidForCbor(ordered)),
  };
  const normal = await plc.signOperation(siblingFacts, entryway);
  const powerful = await plc.signOperation(siblingFacts, source);
  await assert.rejects(
    reapprovedSource(
      ordered,
      [normal],
      String(await cidForCbor(normal)),
      powerful,
    ),
  );
  await reapprovedSource(
    ordered,
    [powerful],
    String(await cidForCbor(powerful)),
    normal,
  );
  const moved = {
    ...facts,
    prev: String(await cidForCbor(predecessor)),
    rotationKeys,
    services: {
      ...facts.services,
      atproto_pds: { type: "AtprotoPersonalDataServer", endpoint },
    },
    verificationMethods: {
      ...facts.verificationMethods,
      atproto: entryway.did(),
    },
    alsoKnownAs: [
      `at://${handle}`,
      "https://example.test/profile",
      "at://secondary.example.test",
    ],
  };
  const validate = async (changes, signer = source) =>
    validateStagedMove({
      operation: await plc.signOperation({ ...moved, ...changes }, signer),
      predecessor,
      endpoint,
      handle,
      repositoryKey: entryway.did(),
      rotationKeys,
    });
  await validate({});
  const noHandle = await plc.signOperation(
    { ...facts, alsoKnownAs: ["https://example.test/profile"] },
    source,
  );
  await validateStagedMove({
    operation: await plc.signOperation(
      {
        ...moved,
        prev: String(await cidForCbor(noHandle)),
        alsoKnownAs: [`at://${handle}`, "https://example.test/profile"],
      },
      source,
    ),
    predecessor: noHandle,
    endpoint,
    handle,
    repositoryKey: entryway.did(),
    rotationKeys,
  });
  for (const mutation of [
    { rotationKeys: [entryway.did()] },
    { services: { atproto_pds: moved.services.atproto_pds } },
    { verificationMethods: { atproto: entryway.did() } },
    { alsoKnownAs: [`at://${handle}`] },
    { prev: null },
  ])
    await assert.rejects(validate(mutation));
  await assert.rejects(validate({}, entryway));
});

function installStagedDestinationFetch(f, savedEndpoint, state) {
  const ordinaryFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === reserveSigningKey) throw new Error(neverReserved);
    if (method === "com.atproto.admin.updateSubjectStatus") {
      f.backendState.activations++;
      f.backendState.deactivated = false;
      return Response.json({});
    }
    if (method === create) {
      state.creates++;
      f.backendState.exists = true;
      f.backendState.deactivated = true;
      return Response.json({
        did: f.did,
        handle,
        accessJwt: "discarded",
        refreshJwt: "discarded",
      });
    }
    if (method === "com.atproto.repo.listMissingBlobs")
      return Response.json({
        blobs: state.missing ? [{ cid: "bafy-missing" }] : [],
      });
    if (method === "com.atproto.server.checkAccountStatus")
      return Response.json({
        activated: !f.backendState.deactivated,
        validDid:
          f.audit.at(-1).operation.services.atproto_pds.endpoint ===
          savedEndpoint,
      });
    if (method === "com.atproto.identity.getRecommendedDidCredentials")
      return installedCredentials(f, {
        atproto: state.signingKey ?? f.repository.did(),
      });
    return ordinaryFetch(url, options);
  };
}

test("draining a staged destination excludes new placements, preserves a claimed arrival's pinned recovery path, and refuses retirement", async (t) => {
  let registry;
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
    includeOtherHost: true,
    onRegistry(value) {
      registry = value;
    },
  });
  const target = f.hosts[0];
  const savedEndpoint = new URL(endpoint).origin;
  const state = { creates: 0, missing: true };
  installStagedDestinationFetch(f, savedEndpoint, state);

  // Seed one active existing account on pds1 so the drain has real work to move
  // alongside the unfinished staged arrival (`status: "provisioning"`).
  const existingDid = `did:plc:${"e".repeat(24)}`;
  await f.insertPlacedAccount(
    {
      did: existingDid,
      email: "existing@example.test",
      handle: "existing.example.test",
      pdsId: "pds1",
      pdsUrl: target.url,
      pdsRevision: 1,
      status: "active",
    },
    "existing-user",
  );

  // Claim a staged incoming arrival on pds1, leaving a deactivated destination
  // account (`status: "provisioning"`) with an unfinished incoming transfer.
  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  assert.equal(prepared.migrationMode, "staged");
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });
  const userKey = (await Secp256k1Keypair.create()).did();
  const session = await f.composed.createIncomingAccount({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(create),
    body: { did: f.did, handle, inviteCode: code, recoveryKey: userKey },
  });
  assert.equal(session.active, false);
  assert.equal(state.creates, 1);
  assert.equal(f.backendState.deactivated, true);
  assert.equal((await f.storage.getByDid(f.did)).status, "provisioning");

  // Start an automated host drain on pds1 while the staged arrival is unfinished.
  const drains = createPdsDrainStore(f.db, registry.lifecycle);
  const retention = createPdsRetention(f.db);
  const run = await drains.start("pds1", {
    revision: 1,
    expectedLifecycleVersion: 1,
    targetHostId: "pds2",
    commandKey: "drain-staged-host",
  });
  assert.equal(run.state, "active");
  assert.equal(run.counts.pending, 2);

  // New placements exclude the draining host: implicit selection picks pds2,
  // explicit pds1 is refused.
  assert.equal((await registry.placement.offer()).id, "pds2");
  await assert.rejects(
    registry.placement.offer("pds1"),
    /PdsLifecycleIneligible/,
  );

  // The drain worker skips the provisioning staged arrival with
  // DrainAccountIneligible (without holding back other accounts) and moves the
  // existing active account off pds1.
  const moved = [];
  const transferStates = new Map();
  const drainHosts = createHostDrainer({
    hosts: async () => [{ hostId: "pds1" }, { hostId: "pds2" }],
    drains,
    move: async ({ did, targetPdsId, transferId }) => {
      const account = await f.storage.getByDid(did);
      if (account?.status !== "active")
        throw Object.assign(
          new Error("Only an active account on the drained host can be moved"),
          { code: "DrainAccountIneligible" },
        );
      moved.push({ did, targetPdsId });
      await f.db.update(
        "accounts",
        { pds_id: targetPdsId },
        eq(f.db.tables.accounts.did, did),
      );
      transferStates.set(transferId, {
        phase: "complete",
        lastError: null,
        abandoned: false,
      });
    },
    transferStatus: async (id) => transferStates.get(id) ?? null,
    abandon: async () => {},
    sourceReadable: async () => true,
    destinationEligible: async () => true,
  });
  await drainHosts();
  await drainHosts();
  assert.deepEqual(moved, [{ did: existingDid, targetPdsId: "pds2" }]);
  const duringArrival = await drains.read("pds1");
  assert.equal(duringArrival.state, "active");
  assert.equal(duringArrival.counts.complete, 1);
  assert.equal(duringArrival.counts.admitted, 1);
  assert.deepEqual(duringArrival.errors, [
    { did: f.did, errorCode: "DrainAccountIneligible" },
  ]);

  // Retirement and retention release are refused while the staged arrival
  // reservation, provisioning account, and active drain remain outstanding.
  const whileUnfinished = await retention.status("pds1");
  assert.equal(whileUnfinished.report.placements.provisioning, 1);
  assert.equal(whileUnfinished.report.placements.active, 0);
  assert.equal(whileUnfinished.report.operations.claimedArrivals, 1);
  assert.equal(
    whileUnfinished.report.operations.reservations["incoming-arrival"],
    1,
  );
  assert.equal(whileUnfinished.report.operations.drain, "active");
  assert.equal(whileUnfinished.references, "unmapped");
  await assert.rejects(
    registry.lifecycle.transition("pds1", "retire", 1, 2, "retire-unfinished"),
    /PdsRetirementBlocked/,
  );
  await assert.rejects(
    retention.release("pds1", {
      expectedLifecycleVersion: 2,
      expectedObligations: {
        retainedSources: 0,
        reservedKeys: 0,
        deletedAccounts: 0,
      },
      commandKey: "release-while-arrival-open",
    }),
    /PdsRetentionConflict/,
  );

  // While pds1 stays draining, the claimed arrival cannot be dropped via
  // cancelArrival, and its pinned recovery path (session refresh, source-head
  // reapproval, signed handoff, and activation) remains operational.
  assert.equal(
    (await registry.registry.readHost("pds1")).lifecycle,
    "draining",
  );
  const accessBeforeCancel = await f.arrivals.readArrivalAccess(f.did);
  await assert.rejects(
    f.composed.cancelArrival(f.request, "fresh-otp", {
      operationId: prepared.operationId,
      expectedVersion: accessBeforeCancel.version,
    }),
    { code: "OperationRecoveryRequired" },
  );
  const refreshed = await f.composed.refreshArrivalSession(session.refreshJwt);
  assert.ok(refreshed.accessJwt);

  const { sig: _oldSig, ...sourceFacts } = f.predecessor;
  const updatedSource = await plc.signOperation(
    {
      ...sourceFacts,
      alsoKnownAs: ["at://draining-updated.example.test"],
      prev: f.head,
    },
    f.source,
  );
  const updatedHead = String(await cidForCbor(updatedSource));
  f.audit.push({
    did: f.did,
    cid: updatedHead,
    operation: updatedSource,
    nullified: false,
    createdAt: new Date().toISOString(),
  });
  const accessBeforeReapprove = await f.arrivals.readArrivalAccess(f.did);
  const reapproved = await f.composed.reapproveArrival(f.request, "fresh-otp", {
    operationId: prepared.operationId,
    expectedVersion: accessBeforeReapprove.version,
    expectedPlcHead: updatedHead,
    handle,
    confirm: true,
  });
  assert.equal(reapproved.expectedPlcHead, updatedHead);

  state.missing = false;
  const approved = [f.hot.did()];
  const cutover = await plc.signOperation(
    plc.formatAtprotoOp({
      signingKey: f.repository.did(),
      handle,
      pds: savedEndpoint,
      rotationKeys: [userKey, ...approved],
      prev: updatedHead,
    }),
    f.source,
  );
  await f.composed.submitIncomingHandoff({
    arrivalCode: prepared.arrivalCode,
    presentation: await f.credential(),
    body: { operation: cutover },
  });
  await f.composed.activateArrivalWithCredential(refreshed.accessJwt);
  assert.equal(f.backendState.activations, 1);
  assert.equal((await f.storage.getByDid(f.did)).status, "active");
  assert.equal((await f.storage.getByDid(f.did)).pdsId, "pds1");

  // Once the arrived account activates, the active drain run picks it up on
  // the next pass and finishes cleanly, yet retirement remains refused while
  // the arrival/retention obligation remains unmapped.
  await drainHosts();
  await drainHosts();
  assert.equal((await drains.read("pds1")).state, "complete");
  assert.deepEqual(moved, [
    { did: existingDid, targetPdsId: "pds2" },
    { did: f.did, targetPdsId: "pds2" },
  ]);
  const afterDrain = await retention.status("pds1");
  assert.equal(afterDrain.report.placements.active, 0);
  assert.equal(afterDrain.report.operations.claimedArrivals, 0);
  assert.equal(afterDrain.references, "unmapped");
  await assert.rejects(
    registry.lifecycle.transition("pds1", "retire", 1, 2, "retire-after-drain"),
    /^Error: PdsEnrollmentReferencesUnmapped$/,
  );
});

test("draining a host with an unclaimed staged offer refuses claim while allowing user cancellation", async (t) => {
  let registry;
  const f = await fixture(t, "modern", "distinct-handle", "", {
    stagedIncomingMigration: true,
    includeOtherHost: true,
    onRegistry(value) {
      registry = value;
    },
  });
  const savedEndpoint = new URL(endpoint).origin;
  const state = { creates: 0, missing: true };
  installStagedDestinationFetch(f, savedEndpoint, state);

  const prepared = await f.composed.prepareArrival(f.request, "fresh-otp", {
    did: f.did,
    handle,
    retireRotationKeys: f.predecessor.rotationKeys,
  });
  const invitation = await createInvites({
    db: f.db,
    config: f.config,
    accounts: { get: async () => null },
  });
  const { code } = await invitation.createInviteCode({ useCount: 1 });

  await registry.lifecycle.transition("pds1", "drain", 1, 1, "drain-unclaimed");
  await assert.rejects(
    f.composed.createIncomingAccount({
      arrivalCode: prepared.arrivalCode,
      presentation: await f.credential(create),
      body: {
        did: f.did,
        handle,
        inviteCode: code,
        recoveryKey: (await Secp256k1Keypair.create()).did(),
      },
    }),
    { code: "PdsLifecycleIneligible" },
  );
  assert.equal(state.creates, 0);

  // Unclaimed preparation can be cancelled while the host drains, leaving no
  // arrival row or destination obligation behind.
  const cancelled = await f.composed.cancelArrival(f.request, "fresh-otp", {
    operationId: prepared.operationId,
    expectedVersion: prepared.version,
  });
  assert.equal(cancelled.state, "cancelled");
  const retention = createPdsRetention(f.db);
  const status = await retention.status("pds1");
  assert.equal(status.references, "mapped");
});

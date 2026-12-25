import assert from "node:assert/strict";
import { cidForCbor } from "@atproto/common";
import * as plc from "@did-plc/lib";
import { requestDigest } from "../../dist/src/accounts/operation-ownership.js";
import { validateAuditObservation } from "../../dist/src/plc/observations.js";
import { verifiedUser } from "./database-fixture.mjs";

export const unsignedFacts = ({ sig: _signature, ...unsigned }) => unsigned;

/**
 * Create a signed PLC genesis operation for a departure fixture together with
 * its audit-envelope helper and initial anchor entry.
 */
export async function createPlcGenesis({
  signingKey,
  kemKey,
  rotationKeys,
  handle,
  pds,
  signer,
  at,
}) {
  const genesis = await plc.signOperation(
    {
      type: "plc_operation",
      rotationKeys: [...rotationKeys],
      verificationMethods: {
        atproto: signingKey,
        ...(kemKey ? { atproto_kem: kemKey } : {}),
      },
      alsoKnownAs: [handle.startsWith("at://") ? handle : `at://${handle}`],
      services: {
        atproto_pds: { type: "AtprotoPersonalDataServer", endpoint: pds },
      },
      prev: null,
    },
    signer,
  );
  const did = await plc.didForCreateOp(genesis);
  const envelope = async (operation, nullified = false) => ({
    did,
    operation,
    cid: String(await cidForCbor(operation)),
    nullified,
    createdAt: at,
  });
  const anchor = await envelope(genesis);
  return { did, genesis, envelope, anchor };
}

/**
 * Seed the real registration placement, account row, host reference, signed
 * genesis custody entry, and initial directory observation for a departure
 * contract fixture.
 */
export async function seedDepartureRegistration({
  db,
  ownership,
  placement,
  store,
  storage,
  ledger,
  sourceId,
  did,
  email,
  handle,
  status = "active",
  genesis,
  anchor,
  directoryUrl,
  at,
  accountExtras = {},
  includeReserveKemKey = false,
}) {
  return ownership.run(
    `email:${email}`,
    {
      kind: "create",
      request: { email },
      completeOnReturn: true,
    },
    async () => {
      const claim = ownership.currentClaim;
      const steps = includeReserveKemKey
        ? ["reserve-signing-key", "reserve-kem-key", "create-account"]
        : ["reserve-signing-key", "create-account"];
      const intent = { did };
      const intentDigest = requestDigest(intent);
      const placed = await placement.reserve(
        claim,
        "registration",
        intentDigest,
        steps,
        sourceId,
      );
      const first = await placement.beginFirstDispatch(claim, placed.id, {
        step: steps[0],
        target: placed.public_target,
        method: "com.atproto.server.reserveSigningKey",
        intent,
        intentDigest,
      });
      assert.equal(first.kind, "dispatched");
      await store.acknowledgeExternal(claim, first.attempt, null);
      if (includeReserveKemKey) {
        const kem = await store.beginExternal(claim, {
          step: "reserve-kem-key",
          target: placed.public_target,
          method: "com.atproto.server.reserveKemKey",
          intentDigest,
        });
        await store.acknowledgeExternal(claim, kem, {
          kemKey: genesis.verificationMethods.atproto_kem ?? null,
        });
      }
      const second = await store.beginExternal(claim, {
        step: steps.at(-1),
        target: placed.public_target,
        method: "com.atproto.server.createAccount",
        intentDigest,
      });
      await store.acknowledgeExternal(claim, second, null);
      await db.transact(async () => {
        await ownership.bindResource(did);
        await storage.insertAccount({
          did,
          email,
          handle,
          pdsId: placed.host_id,
          pdsRevision: placed.revision,
          pdsUrl: placed.public_target,
          status,
          emailVerified: true,
          ...(status === "deactivated"
            ? { deleteAfter: "2027-01-01T00:00:00.000Z" }
            : {}),
          ...accountExtras,
        });
        await db.set("operations", `create:${did}`, {
          id: `create:${did}`,
          did,
          kind: "create",
          phase: "complete",
          at: new Date(at),
          authorityOperationId: claim.operationId,
        });
        await db.set("registration:host-references", did, {
          operationId: claim.operationId,
          did,
          hostId: placed.host_id,
          revision: placed.revision,
          publicTarget: placed.public_target,
          internalTarget: placed.target,
          signedGenesis: genesis,
        });
        await ledger.recordSigned({
          id: `${claim.operationId}:genesis`,
          did,
          cid: anchor.cid,
          operation: unsignedFacts(genesis),
          kind: "signed",
          operationId: claim.operationId,
          provenance: "entryway-authorized",
          at,
        });
      });
      await ledger.recordObservation(
        await validateAuditObservation(
          did,
          [anchor],
          claim.operationId,
          directoryUrl,
        ),
      );
      return claim.operationId;
    },
  );
}

/**
 * Record one `plc-sign` authority step with its pre-sign directory observation
 * and signed release custody event.
 */
export async function recordDeparturePlcSign({
  ownership,
  ledger,
  did,
  entry,
  priorAudit,
  directoryUrl,
  at,
}) {
  return ownership.accountStep(
    did,
    { kind: "plc-sign", request: unsignedFacts(entry.operation) },
    async () => {
      const signingOperationId = ownership.currentClaim.operationId;
      const preSignObservation = await validateAuditObservation(
        did,
        priorAudit,
        signingOperationId,
        directoryUrl,
      );
      await ledger.recordObservation(preSignObservation);
      const signingEventId = `${signingOperationId}:release`;
      await ledger.recordSigned({
        id: signingEventId,
        did,
        cid: entry.cid,
        operation: unsignedFacts(entry.operation),
        kind: "signed",
        operationId: signingOperationId,
        provenance: "entryway-authorized",
        at,
      });
      return { signingEventId, signingOperationId, preSignObservation };
    },
  );
}

/**
 * Seed the user binding, backup/pending email claims, and security/OAuth/legacy
 * state rows cleared upon departure settlement.
 */
export async function seedDepartureUserState({ db, userId, email, did, at }) {
  await db.transact(async () => {
    await verifiedUser(db, userId, email);
    await db.insert("account_bindings", { did, user_id: userId });
    await db.insert("backup_emails", {
      did,
      email: "backup@example.test",
      created_at: at,
    });
    await db.insert("email_claims", {
      did,
      email: "backup@example.test",
      purpose: "backup",
    });
    await db.insert("email_claims", {
      did,
      email: "pending@example.test",
      purpose: "pending",
    });
    await db.set("security:versions", did, 3);
    await db.set("oauth:grant-generations", did, "old-approval");
    await db.set("legacy:passwords", did, { revision: "old-password" });
  });
}

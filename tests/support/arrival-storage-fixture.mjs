import { createHash } from "node:crypto";
import { createAccountStorage } from "../../dist/src/database/drizzle/account-storage.js";
import { createOperationOwnership } from "../../dist/src/accounts/operation-ownership.js";
import { createOperationOwnershipStore } from "../../dist/src/database/drizzle/operation-ownership.js";
import {
  seedRegistry,
  placementClaimVerifier,
  withPlacedAccountWrite,
} from "./registry-fixture.mjs";

/** Test maintainers exercising low-level arrival storage use actual registry
 * admission for ordinary writers and an acknowledged fixture dispatch for the
 * arrival's supplied durable claim. No PDS request leaves this fixture. */
export async function createArrivalStorageFixture(db, hosts) {
  const seeded = await seedRegistry(db, hosts);
  const placement = seeded.placement(db);
  const store = createOperationOwnershipStore(db);
  const ownership = createOperationOwnership({ store });
  let arrivalClaim;
  const storage = createAccountStorage(
    db,
    [],
    placementClaimVerifier(placement, {
      get currentClaim() {
        return ownership.currentClaim ?? arrivalClaim;
      },
    }),
  );
  const accounts = {
    ...storage,
    insertAccount: (row, userId) =>
      withPlacedAccountWrite({ db, placement, ownership }, row, (placed) =>
        storage.insertAccount({ ...row, ...placed }, userId),
      ),
    saveAccount: async (row, userId) =>
      storage.saveAccount(
        {
          ...row,
          ...(row.pdsRevision === undefined
            ? {
                pdsRevision: (await seeded.registry.readHost(row.pdsId))
                  .activeRevision,
              }
            : {}),
        },
        userId,
      ),
    reserveExternalMigration: (input) =>
      ownership.run(
        `fixture-import:${input.workflowId}`,
        { kind: "external-migration", request: input, completeOnReturn: true },
        async () => {
          const reserved = await placement.reserve(
            ownership.currentClaim,
            "external-migration",
            ownership.currentClaim.requestDigest,
            ["external-target-key"],
            input.targetPdsId,
          );
          return storage.reserveExternalMigration({
            ...input,
            targetPdsRevision: reserved.revision,
          });
        },
      ),
  };
  return {
    seeded,
    revision: (await seeded.registry.readHost(hosts[0].id)).activeRevision,
    placement,
    storage,
    accounts,
    offer: (hostId, revision) => placement.offer(hostId, revision),
    async authorizeArrival(claim, hostId = hosts[0].id) {
      arrivalClaim = claim;
      const reserved = await placement.reserve(
        claim,
        "incoming-arrival",
        claim.requestDigest,
        ["incoming-reservation"],
        hostId,
      );
      if (reserved.state === "dispatched") return;
      const outcome = await placement.beginFirstDispatch(claim, reserved.id, {
        step: "incoming-reservation",
        target: reserved.public_target,
        method: "com.atproto.server.reserveSigningKey",
        intent: {},
        intentDigest: createHash("sha256")
          .update("fixture-arrival-key")
          .digest("hex"),
      });
      if (outcome.kind !== "dispatched")
        throw new Error(`Fixture arrival placement ${outcome.kind}`);
      await store.acknowledgeExternal(claim, outcome.attempt, null);
    },
  };
}

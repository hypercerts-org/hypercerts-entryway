import { randomUUID } from "node:crypto";
import { fail } from "../../accounts/security-primitives.mjs";

export function createMigrationProof({ proofs, accounts }) {
  const { principal, issue, consume, rate } = proofs;
  const requestMigrationProof = async (actor, { pdsId }) => {
    const row = await principal(actor);
    const valid = (await accounts.placement.choices()).some(
      (pds) => pds.id === pdsId,
    );
    if (!valid || row.pdsId === pdsId)
      throw fail(400, "InvalidPds", "Choose another configured PDS");
    return await issue("account-migrate", row, row.email, {
      pdsId,
      operationId: randomUUID(),
    });
  };
  const operations = {
    requestMigrationProof,
    /** Charges one look at the account's blobs before a move: 10 for each
     * account in ten minutes, whether or not a code goes with it. */
    async chargeBlobCheck(actor) {
      const row = await principal(actor);
      await rate(row.did, "migration-blob-check", 10);
    },
    async confirmMigrationProof(actor, { pdsId, token }) {
      const row = await principal(actor);
      const proof = await consume(token, "account-migrate", {
        did: row.did,
        email: row.email,
      });
      if (proof.data.pdsId !== pdsId)
        throw fail(
          400,
          "InvalidToken",
          "Migration proof was issued for a different PDS",
        );
      return {
        did: row.did,
        email: row.email,
        verifiedAt: new Date(),
        operationId: proof.data.operationId,
      };
    },
  };
  return operations;
}

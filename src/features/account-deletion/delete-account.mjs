import { DomainError } from "../../accounts/errors.js";
import { HttpError } from "../../http/http-error.mjs";

export function createDeletion({
  db,
  get,
  save,
  journal,
  serialized,
  ownership,
  assertNoMigration,
  admin,
}) {
  let finalizeDeletion = async () => {};
  const setDeletionFinalizer = (finalizer) => {
    finalizeDeletion = finalizer;
  };
  const performDeletion = async (did, { mapPdsError } = {}) => {
    await assertNoMigration(did);
    const row = await get(did);
    if (!row || row.status === "deleted") return;
    if (row.status === "departed")
      throw new HttpError(404, "AccountNotFound", "Account not found");
    const op = {
      id: `delete:${did}`,
      kind: "delete",
      did,
      phase: "pds-pending",
      at: new Date(),
    };
    await journal(op);
    try {
      await admin(row, "com.atproto.admin.deleteAccount", { did });
    } catch (error) {
      // Entryway's own ownership/recovery refusals propagate as DomainError;
      // callers such as operator deletion may translate PDS failures.
      if (mapPdsError && !(error instanceof DomainError))
        throw mapPdsError(error);
      throw error;
    }
    row.status = "deleted";
    await db.transact(async () => {
      await save(row);
      await finalizeDeletion(did);
      await journal({ ...op, phase: "complete" });
    });
    // Preserve the PLC DID, as recovery/migration may still use it. Production
    // deletion requires a separately reviewed retention and tombstone policy.
  };
  const deleteAccount = (did, options) =>
    serialized(did, () => performDeletion(did, options), {
      kind: "delete",
      request: {},
    });
  const deleteScheduledAccount = (did, deleteAfter) =>
    ownership.runScheduledDeletion(did, deleteAfter, () =>
      performDeletion(did),
    );
  return { deleteAccount, deleteScheduledAccount, setDeletionFinalizer };
}

import { HttpError } from "../../http/http-error.mjs";

export function createStatusChange({
  db,
  get,
  save,
  journal,
  serialized,
  assertNoMigration,
  admin,
  ownership,
  onReactivated,
}) {
  // `confirm` re-checks request authority under the account's lock, after
  // the row is read and before the PDS or the row changes. Callers that
  // consume a proof inside a transaction may invoke `recordPending` inside
  // that transaction so the recovery journal commits atomically with the proof.
  const setStatus = (did, status, { deleteAfter, confirm } = {}) =>
    serialized(
      did,
      async () => {
        await assertNoMigration(did);
        const row = await get(did);
        if (!row || row.status === "deleted" || row.status === "departed")
          throw new HttpError(404, "AccountNotFound", "Account not found");
        if (!["active", "deactivated"].includes(status))
          throw new HttpError(400, "InvalidStatus", "Invalid status");
        if (deleteAfter && !Number.isFinite(Date.parse(deleteAfter)))
          throw new HttpError(
            400,
            "InvalidRequest",
            "Invalid deletion timestamp",
          );
        const op = {
          id: `status:${did}`,
          kind: "status",
          did,
          status,
          deleteAfter,
          phase: "pds-pending",
          at: new Date(),
        };
        let recorded = false;
        const recordPending = async () => {
          await journal(op);
          await ownership?.checkpoint("pds-pending", {
            did,
            status,
            deleteAfter: deleteAfter ?? null,
          });
          recorded = true;
        };
        if (confirm && !(await confirm(recordPending)))
          throw new HttpError(
            401,
            "InvalidToken",
            "Token no longer authorizes this account",
          );
        if (!recorded) await db.transact(recordPending);
        await admin(row, "com.atproto.admin.updateSubjectStatus", {
          subject: { $type: "com.atproto.admin.defs#repoRef", did },
          deactivated: { applied: status === "deactivated" },
        });
        // Only reactivation cancels a scheduled deletion; deactivating again
        // without a date keeps it. An active row never carries a date worth
        // keeping, so deactivating it starts without one.
        const keptDate =
          row.status === "deactivated" ? row.deleteAfter : undefined;
        row.status = status;
        row.deleteAfter =
          status === "deactivated" ? (deleteAfter ?? keptDate) : undefined;
        await db.transact(async () => {
          await save(row);
          await journal({ ...op, phase: "complete" });
          if (status === "active") await onReactivated?.(did, row.pdsId);
        });
        return row;
      },
      { kind: "status", request: { status, deleteAfter: deleteAfter ?? null } },
    );
  return setStatus;
}

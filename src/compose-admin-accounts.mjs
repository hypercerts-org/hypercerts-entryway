import { randomUUID } from "node:crypto";
import { adminAuditEvent } from "./accounts/admin-audit.js";

/** An administrator's work on invite codes.
 * @returns {import("./features/admin/types.js").AdminInvites} */
export function createAdminInvites({ protocolOperations }) {
  return {
    create: (actor, input) =>
      protocolOperations.createInviteCodes({ ...input, actor }),
    list: (query) => protocolOperations.listInviteCodes(query),
    disable: (actor, input) =>
      protocolOperations.disableInviteCodes({ ...input, actor }),
  };
}

/** An administrator's account actions, each handed to the operation that owns
 * the change together with who asked for it.
 * @returns {import("./features/admin/types.js").AdminAccountActions} */
export function createAdminAccountActions({
  db,
  accounts,
  security,
  protocolOperations,
  accountTakedown,
  migration,
  pdsLifecycle,
}) {
  // `did` is the account acted on: the security operations lock by it.
  const asAdmin = (actor, did) => ({
    kind: "admin",
    did,
    authenticatedAt: new Date(),
    admin: actor,
  });
  return {
    setTakedown: (actor, did, { applied, ref }) =>
      accountTakedown.set(did, { applied, ref, actor }),
    updateEmail: (actor, did, email) =>
      security.adminUpdateEmail(asAdmin(actor, did), { did, email }),
    updatePassword: (actor, did, password) =>
      security.adminUpdatePassword(asAdmin(actor, did), { did, password }),
    sendEmail: (actor, did, message) =>
      protocolOperations.sendAdminEmail(actor, did, message),
    setStatus: (actor, did, status) =>
      security.adminSetStatus(asAdmin(actor, did), { did, status }),
    revokeSessions: (actor, did) =>
      security.adminRevokeSessions(asAdmin(actor, did), { did }),
    deleteAccount: (actor, did) =>
      security.adminDeleteAccount(asAdmin(actor, did), { did }),
    moveAccount: (actor, did, { targetHostId, transferId }) =>
      migration.moveForAdmin({
        did,
        targetPdsId: targetHostId,
        transferId,
        actor,
      }),
    cancelMove: (actor, did, transferId) =>
      migration.cancelForAdmin({ did, transferId, actor }),
    moveStatus: (did) => migration.moveStatus(did),
    moveDestinations: async () =>
      (await pdsLifecycle.candidates()).map(({ hostId }) => hostId),
    approveRecovery: (actor, did, resource, recovery) =>
      db.transact(async () => {
        await accounts.ownership.approveRecovery(recovery);
        const { operationId, externalAttemptId, action } = recovery;
        await db.set(
          "security:events",
          randomUUID(),
          adminAuditEvent("admin-recovery-authorized", did, actor, {
            resource,
            operationId,
            externalAttemptId,
            action,
          }),
        );
      }),
  };
}

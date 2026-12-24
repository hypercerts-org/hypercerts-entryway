import { randomUUID } from "node:crypto";
import { adminAuditEvent } from "./accounts/admin-audit.js";

/** An administrator's work on invite codes.
 * @returns {import("./features/admin/types.js").AdminInvites} */
export function createAdminInvites({ db, protocolOperations }) {
  return {
    create: ({ actor, authorizeHosts }, input) =>
      protocolOperations.createInviteCodes({ ...input, actor, authorizeHosts }),
    list: (query) => protocolOperations.listInviteCodes(query),
    disable: ({ actor, currentHostIds }, input) =>
      db.transact(async () =>
        protocolOperations.disableInviteCodes({
          ...input,
          actor,
          hostIds: await currentHostIds?.(),
        }),
      ),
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
  const asAdmin = ({ actor, authorizeHosts, hostScoped }, did) => ({
    kind: "admin",
    did,
    authenticatedAt: new Date(),
    admin: actor,
    authorizeHosts,
    hostScoped,
  });
  return {
    setTakedown: (authority, did, { applied, ref }) =>
      accountTakedown.set(did, { ...authority, applied, ref }),
    updateEmail: (authority, did, email) =>
      security.adminUpdateEmail(asAdmin(authority, did), { did, email }),
    updatePassword: (authority, did, password) =>
      security.adminUpdatePassword(asAdmin(authority, did), { did, password }),
    sendEmail: ({ actor, authorizeHosts }, did, message) =>
      protocolOperations.sendAdminEmail(actor, did, message, {
        authorizeHosts,
      }),
    setStatus: (authority, did, status) =>
      security.adminSetStatus(asAdmin(authority, did), { did, status }),
    revokeSessions: (authority, did) =>
      security.adminRevokeSessions(asAdmin(authority, did), { did }),
    deleteAccount: (authority, did) =>
      security.adminDeleteAccount(asAdmin(authority, did), { did }),
    moveAccount: (
      { actor, authorizeHosts },
      did,
      { targetHostId, transferId },
    ) =>
      migration.moveForAdmin({
        did,
        targetPdsId: targetHostId,
        transferId,
        actor,
        authorizeHosts,
      }),
    cancelMove: ({ actor, authorizeHosts }, did, transferId) =>
      migration.cancelForAdmin({ did, transferId, actor, authorizeHosts }),
    moveStatus: (did) => migration.moveStatus(did),
    moveDestinations: async () =>
      (await pdsLifecycle.candidates()).map(({ hostId }) => hostId),
    approveRecovery: (
      { actor, authorizeHosts },
      did,
      resource,
      recovery,
      targetHostId,
    ) =>
      db.transact(async () => {
        if (authorizeHosts) {
          await authorizeHosts([(await accounts.get(did))?.pdsId]);
          await authorizeHosts([targetHostId], "attempt");
        }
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

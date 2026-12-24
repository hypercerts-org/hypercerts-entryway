import { randomUUID } from "node:crypto";
import { adminAuditEvent, hostCheckOf } from "./accounts/admin-audit.js";

/** An administrator's work on invite codes.
 * @returns {import("./features/admin/types.js").AdminInvites} */
export function createAdminInvites({ db, protocolOperations }) {
  return {
    create: (authority, input) =>
      protocolOperations.createInviteCodes({ ...input, ...authority }),
    list: (query) => protocolOperations.listInviteCodes(query),
    disable: (authority, input) =>
      db.transact(async () => {
        const currentHostIds = hostCheckOf(authority, "currentHostIds", "pds");
        return protocolOperations.disableInviteCodes({
          ...input,
          actor: authority.actor,
          hostIds: await currentHostIds?.(),
        });
      }),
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
  const asAdmin = ({ actor, ...scope }, did) => ({
    ...scope,
    kind: "admin",
    did,
    authenticatedAt: new Date(),
    admin: actor,
  });
  return {
    setTakedown: (authority, did, { applied, ref }) =>
      accountTakedown.set(did, { ...authority, applied, ref }),
    updateEmail: (authority, did, email) =>
      security.adminUpdateEmail(asAdmin(authority, did), { did, email }),
    updatePassword: (authority, did, password) =>
      security.adminUpdatePassword(asAdmin(authority, did), { did, password }),
    sendEmail: ({ actor, ...scope }, did, message) =>
      protocolOperations.sendAdminEmail(actor, did, message, scope),
    setStatus: (authority, did, status) =>
      security.adminSetStatus(asAdmin(authority, did), { did, status }),
    revokeSessions: (authority, did) =>
      security.adminRevokeSessions(asAdmin(authority, did), { did }),
    deleteAccount: (authority, did) =>
      security.adminDeleteAccount(asAdmin(authority, did), { did }),
    moveAccount: (authority, did, { targetHostId, transferId }) =>
      migration.moveForAdmin({
        ...authority,
        did,
        targetPdsId: targetHostId,
        transferId,
      }),
    cancelMove: (authority, did, transferId) =>
      migration.cancelForAdmin({ ...authority, did, transferId }),
    moveStatus: (did) => migration.moveStatus(did),
    moveDestinations: async () =>
      (await pdsLifecycle.candidates()).map(({ hostId }) => hostId),
    approveRecovery: (authority, did, resource, recovery, targetHostId) =>
      db.transact(async () => {
        const authorizeChange = hostCheckOf(authority, "authorizeChange");
        const authorizeHosts = hostCheckOf(
          authority,
          "authorizeHosts",
          "attempt",
        );
        const row = await accounts.get(did);
        await authorizeChange?.("admin-recovery-authorized", did, row?.pdsId);
        await authorizeHosts?.([targetHostId], "attempt");
        await accounts.ownership.approveRecovery(recovery);
        const { operationId, externalAttemptId, action } = recovery;
        await db.set(
          "security:events",
          randomUUID(),
          adminAuditEvent("admin-recovery-authorized", did, authority.actor, {
            resource,
            operationId,
            externalAttemptId,
            action,
          }),
        );
      }),
  };
}

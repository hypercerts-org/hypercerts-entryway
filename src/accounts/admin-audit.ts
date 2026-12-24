/** Who changed an account as an operator, and the record that says so. */
export type AdminRole = "fleet-admin";

export interface AdminActor {
  /** Null for the shared administrator password, which names no person. */
  readonly did: string | null;
  readonly role: AdminRole;
}

export const fleetAdmin = (did: string | null): AdminActor => ({
  did,
  role: "fleet-admin",
});

export const SHARED_PASSWORD_ACTOR: AdminActor = fleetAdmin(null);

export type AdminAuditType =
  | "admin-takedown"
  | "admin-takedown-reversed"
  | "admin-delete"
  | "admin-email-change"
  | "admin-password-set"
  | "admin-mail"
  | "admin-deactivate"
  | "admin-reactivate"
  | "admin-sessions-revoked"
  | "admin-move"
  | "admin-move-cancelled"
  | "admin-recovery-authorized";

export interface AdminAuditEvent {
  type: AdminAuditType;
  /** The account acted on. */
  did: string;
  actorDid: string | null;
  actorRole: AdminRole;
  at: Date;
}

/** The value to store under `security:events`, in the transaction that makes the
 * change. `detail` must never hold a password, a token or the text of a mail. */
export function adminAuditEvent<D extends object = object>(
  type: AdminAuditType,
  did: string,
  actor: AdminActor,
  detail?: D,
): AdminAuditEvent & D {
  return {
    ...(detail as D),
    type,
    did,
    actorDid: actor.did,
    actorRole: actor.role,
    at: new Date(),
  };
}

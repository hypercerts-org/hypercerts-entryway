import { HttpError } from "../http/http-error.mjs";

/** Who changed an account as an operator, and the record that says so. */
export type AdminRole = "fleet-admin" | "pds-operator" | "delegated-key";

export interface AdminActor {
  /** Null for the shared administrator password, which names no person. For a
   * delegated key, who created it. */
  readonly did: string | null;
  readonly role: AdminRole;
  /** The public id of a delegated key. */
  readonly keyId?: string;
}

export const fleetAdmin = (did: string | null): AdminActor => ({
  did,
  role: "fleet-admin",
});

export const SHARED_PASSWORD_ACTOR: AdminActor = fleetAdmin(null);

const OUT_OF_SCOPE = {
  account: "This account is not on a PDS you administer",
  pds: "That PDS is not one you administer",
  move: "You do not administer both PDSes of this move",
  attempt: "This request was not sent to a PDS you administer",
};

/** The refusal of a PDS operator or a delegated key. It never says whether what was named exists. */
export const outOfScope = (subject: keyof typeof OUT_OF_SCOPE): HttpError =>
  new HttpError(403, "Forbidden", OUT_OF_SCOPE[subject]);

/** Throws unless the caller administers every one of the hosts now. An
 * undefined id stands for the host of an account that does not exist. It joins
 * the caller's transaction: call it in the one that makes the change, with the
 * host read there, before anything is written or said about the account. */
export type AuthorizeHosts = (
  hostIds: readonly (string | undefined)[],
  subject?: keyof typeof OUT_OF_SCOPE,
) => Promise<void>;

/** On whose behalf a change is made. */
export interface AdminAuthority {
  readonly actor: AdminActor;
  /** Present for a PDS operator or a delegated key only, like the two below. */
  readonly authorizeHosts?: AuthorizeHosts;
  /** The hosts that the operator administers now, on the caller's transaction.
   * Undefined for one who has become a fleet administrator. */
  readonly currentHostIds?: () => Promise<readonly string[] | undefined>;
  /** The change must keep browser sessions: they belong to a person, who can
   * have accounts on other hosts. */
  readonly hostScoped?: true;
}

export type AdminAuditType =
  | "admin-takedown"
  | "admin-takedown-reversed"
  | "admin-content-takedown"
  | "admin-delete"
  | "admin-email-change"
  | "admin-handle-change"
  | "admin-password-set"
  | "admin-mail"
  | "admin-deactivate"
  | "admin-reactivate"
  | "admin-sessions-revoked"
  | "admin-invites-disabled"
  | "admin-invites-enabled"
  | "admin-move"
  | "admin-move-cancelled"
  | "admin-recovery-authorized";

export interface AdminAuditEvent {
  type: AdminAuditType;
  /** The account acted on. */
  did: string;
  actorDid: string | null;
  actorRole: AdminRole;
  keyId?: string;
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
    ...(actor.keyId === undefined ? {} : { keyId: actor.keyId }),
    at: new Date(),
  };
}

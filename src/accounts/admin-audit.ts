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

/** Every change that an administrator makes to an account, by the name of its
 * record, and whether it is protected: a caller who administers only some hosts
 * may not make it to an account that has a role in the admin console. Whoever
 * sets the password or the address can sign in as the account, and so gets its
 * role. A deletion takes the role's access to the console away. A new handle does
 * neither: a role belongs to the DID, and a sign-in ends at the DID. */
const PROTECTED = {
  "admin-takedown": false,
  "admin-takedown-reversed": false,
  "admin-content-takedown": false,
  "admin-delete": true,
  "admin-email-change": true,
  "admin-handle-change": false,
  "admin-password-set": true,
  "admin-mail": false,
  "admin-deactivate": false,
  "admin-reactivate": false,
  "admin-sessions-revoked": false,
  "admin-invites-disabled": false,
  "admin-invites-enabled": false,
  "admin-move": false,
  "admin-move-cancelled": false,
  "admin-recovery-authorized": false,
};

export type AdminAuditType = keyof typeof PROTECTED;

export const HAS_CONSOLE_ACCESS =
  "This account has a role in the admin console, so this needs a fleet administrator";

/** The refusal of a protected change to an account that has a role in the admin
 * console. */
export const hasConsoleAccess = (): HttpError =>
  new HttpError(403, "Forbidden", HAS_CONSOLE_ACCESS);

/** Throws when the change is protected and the account has a role in the admin
 * console. `scopeOf` reads that on the caller's transaction: pass the admin
 * store's `consoleRoleOf`, which also counts a role that is still to come. A
 * change that is not known counts as protected, because not every caller is
 * type-checked.
 *
 * Every host-scoped caller asks this in its `AuthorizeChange`, after the check
 * of the host, so that nothing is said about an account elsewhere. */
export async function refuseConsoleAccount(
  change: AdminAuditType,
  did: string,
  scopeOf: (did: string) => Promise<unknown | null>,
): Promise<void> {
  if (PROTECTED[change] !== false && (await scopeOf(did)) !== null)
    throw hasConsoleAccess();
}

const OUT_OF_SCOPE = {
  account: "This account is not on a PDS you administer",
  pds: "That PDS is not one you administer",
  move: "You do not administer both PDSes of this move",
  attempt: "This request was not sent to a PDS you administer",
};

/** The refusal of a PDS operator or a delegated key. It never says whether
 * what was named exists. */
export const outOfScope = (subject: keyof typeof OUT_OF_SCOPE): HttpError =>
  new HttpError(403, "Forbidden", OUT_OF_SCOPE[subject]);

/** Throws unless the caller may make the change to the account now, and also for
 * one who got a higher role during the request. `hostId` is the host of the
 * account, or undefined when there is no such account. It joins the caller's
 * transaction: call it in the one that makes the change, with the host read
 * there, before anything is written or said about the account. */
export type AuthorizeChange = (
  change: AdminAuditType,
  did: string,
  hostId: string | undefined,
) => Promise<void>;

/** Throws unless the caller administers every one of the hosts now, and also
 * for one who got a higher role during the request. An undefined id stands for a
 * host that was not named. It joins the caller's transaction as well. It cannot
 * refuse for an account, which `AuthorizeChange` does. */
export type AuthorizeHosts = (
  hostIds: readonly (string | undefined)[],
  subject: Exclude<keyof typeof OUT_OF_SCOPE, "account">,
) => Promise<void>;

/** A caller who may change every account. */
interface FleetWideAuthority {
  readonly actor: AdminActor;
  readonly hostScoped?: never;
  readonly authorizeChange?: never;
  readonly authorizeHosts?: never;
  readonly currentHostIds?: never;
}

/** A caller who may change only the accounts on the hosts it administers. */
interface HostScopedAuthority {
  readonly actor: AdminActor;
  /** The change must keep browser sessions: they belong to a person, who can
   * have accounts on other hosts. */
  readonly hostScoped: true;
  readonly authorizeChange: AuthorizeChange;
  readonly authorizeHosts: AuthorizeHosts;
  /** The hosts that the caller administers now, on the caller's transaction.
   * Throws for one who administers none, or is not limited to hosts any more:
   * a higher role needs a new sign-in and does not widen the request. */
  readonly currentHostIds: () => Promise<readonly string[]>;
}

/** On whose behalf a change is made. */
export type AdminAuthority = FleetWideAuthority | HostScopedAuthority;

/** Throws for the host of an account that the caller may not read. Undefined
 * stands for an account that does not exist. */
export type AssertHost = (hostId: string | undefined) => void;

type HostChecks = Pick<
  HostScopedAuthority,
  "authorizeChange" | "authorizeHosts" | "currentHostIds"
>;

/** The named check of a host-scoped caller, or null for a caller who may change
 * every account. Because not every caller is type-checked, it refuses one that
 * is limited to hosts in any way and comes without the check, and one that does
 * not say who acts. */
export function hostCheckOf<Name extends keyof HostChecks>(
  authority: {
    readonly actor: AdminActor;
    readonly hostScoped?: boolean | undefined;
  } & Partial<HostChecks>,
  name: Name,
  subject: keyof typeof OUT_OF_SCOPE = "account",
): HostChecks[Name] | null {
  const check: Partial<HostChecks>[Name] = authority[name];
  if (check && authority.actor) return check;
  if (
    authority.hostScoped ||
    authority.actor?.role !== "fleet-admin" ||
    authority.authorizeChange ||
    authority.authorizeHosts ||
    authority.currentHostIds
  )
    throw outOfScope(subject);
  return null;
}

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

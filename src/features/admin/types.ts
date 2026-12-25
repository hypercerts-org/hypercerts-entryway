import type { AdminAuthority } from "../../accounts/admin-audit.js";
import type { AdminKey } from "../../database/admin-keys.port.js";
import type { AccountDirectoryDetail } from "../../database/account-directory.port.js";
import type { AdminScope } from "../../database/admin-store.port.js";
import type { OperatorRecovery } from "../../database/operation-ownership.port.js";
import type {
  PdsImportState,
  PdsOnboardingMode,
} from "../../database/pds-registry.port.js";

export type {
  PdsImportState,
  PdsOnboardingMode,
} from "../../database/pds-registry.port.js";
export type {
  PdsImportCounts,
  PdsImportSession,
  PdsImportStatus,
} from "../../database/pds-import.port.js";
export type {
  KeyRotationException,
  PdsKeyRotationStatus,
} from "../../database/pds-key-rotation.port.js";

export type {
  AccountAttention,
  AccountDirectoryItem as AdminAccountListItem,
} from "../../database/account-directory.port.js";
export type {
  OperatorGroupDetail,
  OperatorGroupSummary,
} from "../../database/operator-groups.port.js";

/** A delegated admin key as administrators see it. For a PDS operator, the group
 * and who made or revoked it are null unless that was the operator. */
export type AdminKeyView = AdminKey;

/** What was created, with the one thing that Entryway does not show again. */
export type CreatedAdminKey =
  /** `secret` is the whole key. */
  | { key: AdminKeyView; secret: string }
  /** One key for each command. `delegations` is a UCAN container with their
   * root Delegations. */
  | { keys: AdminKeyView[]; delegations: string };

/** Who asks for a change, and for which hosts. The hosts were read when the
 * request was authenticated, so the change itself reads them again. */
export type AdminCaller = {
  /** Null for the shared administrator password, which names no person. */
  did: string | null;
} & AdminScope;

export interface AdminAccountCredentialCounts {
  devices: number;
  oauthSessions: number;
  oauthGrants: number;
  passwordSessions: number;
  appPasswords: number;
}

/** An external attempt on the account whose outcome is uncertain. */
export interface AdminAccountAttempt {
  resource: string;
  status: "recovery-required" | "recovery-authorized";
  operationId: string;
  externalAttemptId: string;
  executionAttemptId: string;
  workerId: string;
  step: string;
  method: string;
  target: string;
  authorization: { id: string; version: number; action: string } | null;
}

/** The current or latest move of an account between two hosts. */
export interface AdminAccountMove {
  transferId: string;
  did: string;
  /** `complete` and `refused` are the ends; every other phase is unfinished. */
  phase: string;
  sourceHostId: string;
  targetHostId: string;
  /** The code of the last failure, never its text. */
  lastError: string | null;
  updatedAt: number;
  /** Whether the move was given up before it started. */
  abandoned: boolean;
  authorizedBy: "owner" | "host-drain" | "admin";
}

/** A move as its reader may see it. A PDS that the reader does not administer
 * is not named: its id is null, and `otherPds` says so. */
export type AdminAccountMoveView = Omit<
  AdminAccountMove,
  "sourceHostId" | "targetHostId"
> & {
  sourceHostId: string | null;
  targetHostId: string | null;
  otherPds?: true;
};

export interface AdminAccountDetail extends Omit<
  AccountDirectoryDetail,
  "browserSessions"
> {
  /** Not given to a PDS operator. The sessions belong to the sign-in identity,
   * so their number can tell of an account on another PDS. */
  browserSessions?: number;
  /** Null on a node that does not serve accounts. */
  credentials: AdminAccountCredentialCounts | null;
  /** Null on a node that does not serve accounts. */
  attempts: AdminAccountAttempt[] | null;
  /** Set when an attempt was left out, because it was not sent to a current
   * address of a PDS that the reader administers. */
  attemptsHidden?: true;
  /** Null for an account that never moved, and on a node that does not serve
   * accounts. */
  move: AdminAccountMoveView | null;
  /** The hosts that can take the account now, of those the reader administers.
   * Empty on a node that does not serve accounts. */
  moveDestinations: string[];
}

export interface AdminAccountTakedown {
  did: string;
  applied: boolean;
  ref: string | null;
  /** Whether the PDS has confirmed this state. */
  confirmed: boolean;
  /** The code of the failure that left the PDS unconfirmed. */
  error?: string;
}

/** What an administrator can do to an account. Each records who acted, and
 * asks the authority again in the transaction that makes the change. */
export interface AdminAccountActions {
  setTakedown(
    authority: AdminAuthority,
    did: string,
    input: { applied: boolean; ref?: string | undefined },
  ): Promise<AdminAccountTakedown>;
  updateEmail(
    authority: AdminAuthority,
    did: string,
    email: string,
  ): Promise<unknown>;
  updatePassword(
    authority: AdminAuthority,
    did: string,
    password: string,
  ): Promise<unknown>;
  /** `sent` is false when delivery was not confirmed, usually for good. */
  sendEmail(
    authority: AdminAuthority,
    did: string,
    message: { subject?: string; content: string },
  ): Promise<{ sent: boolean }>;
  /** `changed` is false when the account already had the status. */
  setStatus(
    authority: AdminAuthority,
    did: string,
    status: "active" | "deactivated",
  ): Promise<{ changed: boolean }>;
  revokeSessions(authority: AdminAuthority, did: string): Promise<unknown>;
  deleteAccount(authority: AdminAuthority, did: string): Promise<unknown>;
  /** Answers once the move is complete. A repeat of `transferId` names the same
   * move. */
  moveAccount(
    authority: AdminAuthority,
    did: string,
    move: { targetHostId: string; transferId: string },
  ): Promise<AdminAccountMove>;
  /** `kept` when the move cannot be given up; then nothing changed. */
  cancelMove(
    authority: AdminAuthority,
    did: string,
    transferId: string,
  ): Promise<"abandoned" | "kept">;
  moveStatus(did: string): Promise<AdminAccountMove | null>;
  /** The ids of the hosts that can take an account now. */
  moveDestinations(): Promise<string[]>;
  /** `targetHostId` is the host that the attempt was sent to, for a PDS
   * operator only. */
  approveRecovery(
    authority: AdminAuthority,
    did: string,
    resource: string,
    recovery: OperatorRecovery,
    targetHostId?: string,
  ): Promise<void>;
}

/** An invite code as administrators see it. */
export interface AdminInviteCode {
  code: string;
  /** How many accounts the code can create in all. */
  available: number;
  /** How many more it can create. A started sign-up holds one. */
  remaining: number;
  disabled: boolean;
  /** The DID of the account the code belongs to, or `admin`. */
  forAccount: string;
  createdBy: string;
  createdAt: string;
  uses: { usedBy: string; usedAt: string }[];
  /** The one host the code admits onto. Null admits onto any host. */
  hostId: string | null;
  /** Null for the shared administrator password, and for an older code. A PDS
   * operator is told only of codes of their own. */
  createdByDid: string | null;
  /** The delegated admin key that created the code, if one did. */
  createdByKeyId: string | null;
}

/** Checks the bounds of its input and refuses with `InvalidRequest`. */
export interface AdminInvites {
  create(
    authority: AdminAuthority,
    input: {
      codeCount?: unknown;
      useCount: unknown;
      forAccounts?: string[];
      hostId?: string;
    },
  ): Promise<{ codes: { account: string; codes: string[] }[] }>;
  list(query: {
    /** Only the codes bound to these hosts. */
    hostIds?: readonly string[];
    limit?: number;
    cursor?: string;
  }): Promise<{ codes: AdminInviteCode[]; cursor?: string }>;
  /** For a PDS operator, passes over the codes of other hosts. */
  disable(
    authority: AdminAuthority,
    input: { codes: string[]; accounts: string[] },
  ): Promise<unknown>;
}

export interface AdminFlashMessage {
  kind: "success" | "error";
  text: string;
}

export interface AdminSpacesMigrationHealth {
  publisher: string;
  total?: number;
  storesMigrated?: number;
  keysPublished?: number;
  unpublishable?: number;
  deactivated?: number;
  failing?: number;
  sweepFailing?: number;
}

export interface AdminHealthSummary {
  revision: number;
  state: "unknown" | "healthy" | "unhealthy";
  fresh: boolean;
  split: boolean;
  publicOk: boolean | null;
  internalOk: boolean | null;
  failures: number;
  successes: number;
  observedAt: number | null;
  completedAt: number | null;
  spacesMigration?: AdminSpacesMigrationHealth | null;
}

/** The most recent health incident of a host; see `defs#incident` in `lexicons/`. */
export interface AdminIncidentSummary {
  id: string;
  state: "open" | "closed";
  cause: string;
  openedAt: number;
  closedAt: number | null;
  notices: { phase: string; role: string; state: string }[];
}

/** A host as the operator of the PDS sees it. The service DID and the URL are
 * those of the active revision, and null before there is one. */
export interface AdminPdsHostStatus {
  hostId: string;
  serviceDid: string | null;
  publicUrl: string | null;
  association: "unassociated" | "associated";
  lifecycle: "disabled" | "enabled" | "draining" | "retired";
  health: AdminHealthSummary | null;
  /** For a PDS operator, only with the notices to the host's own contact. */
  incident: AdminIncidentSummary | null;
}

export interface AdminDrainRunSummary {
  hostId: string;
  id: string;
  state: "active" | "cancelled" | "complete";
  targetHostId: string | null;
  version: number;
  finishing: number;
  counts: {
    pending: number;
    admitted: number;
    complete: number;
    cancelled: number;
    abandoned: number;
  };
  errors?: { did: string; errorCode: string }[];
}

export interface AdminDrainStatusView {
  drain: AdminDrainRunSummary | null;
  gate: {
    sourceReadable: boolean;
    destinationEligible: boolean;
  } | null;
}

/**
 * The next operator step after this node's verifier policy for a host diverges
 * from the stored one: advance the stored policy, run an outbound check under
 * it, then reauthorize the serving revision. A pending successor must be
 * withdrawn (or, without a policy change, promoted) first. An unassociated host
 * needs only the advance; onboarding follows as usual. A retired host needs none.
 */
export type VerifierPolicyAction =
  "resolve-successor" | "advance" | "check" | "reauthorize";

export interface AdminHostListItem {
  hostId: string;
  revision: number;
  order: number;
  association: "unassociated" | "associated";
  lifecycle: "disabled" | "enabled" | "draining" | "retired";
  lifecycleVersion: number;
  activeRevision: number | null;
  stagedRevision: number;
  serviceDid: string | null;
  publicUrl: string | null;
  internalUrl: string | null;
  stagedIncomingMigration: boolean;
  hasPendingSuccessor: boolean;
  health: AdminHealthSummary | null;
  incident: AdminIncidentSummary | null;
  drain: AdminDrainStatusView | null;
  policyAction: VerifierPolicyAction | null;
  onboardingMode?: PdsOnboardingMode;
  importState?: PdsImportState;
}

export interface AdminHostRevisionView {
  hostId: string;
  revision: number;
  serviceDid: string;
  publicUrl: string;
  internalUrl: string;
  stagedIncomingMigration: boolean;
  order: number;
}

export interface AdminOutboundCheckReceipt {
  revision: number;
  direction?: string;
  receiptId: string;
  generation: number;
  manifestFingerprint?: string;
  verifierPolicyGeneration?: number;
  verifierPolicyFingerprint?: string;
  observedAt?: number;
  completedAt?: number;
  expiresAt?: number;
  expired?: boolean;
  publicDidOk?: boolean;
  internalDidOk?: boolean;
  publicMetadataOk?: boolean;
  internalMetadataOk?: boolean;
  adminAttempted?: boolean;
  adminOk?: boolean;
  reason?: string;
}

export interface AdminPolicySide {
  revision: number;
  generation: number;
  fingerprint: string;
}

export interface AdminRetentionStatusView {
  report: {
    placements: {
      active: number;
      deactivated: number;
      provisioning: number;
      other?: number;
    };
    deletedAccounts: number;
    departureHolds?: number;
    operations: {
      claimedArrivals: number;
      outboundMoves: number;
      uncertainAttempts: number;
      drain: "none" | "active";
    };
    retention: {
      retainedSources: number;
      reservedKeys: number;
      released: {
        releasedBy: string;
        releasedAt: number;
        current: boolean;
        obligations: {
          retainedSources: number;
          reservedKeys: number;
          deletedAccounts: number;
        };
      } | null;
    };
  };
  references: "mapped" | "blocked" | "unmapped";
}

export interface AdminPublicTrustView {
  issuer: string;
  serviceDid: string;
  jwtPublicKeyHex: string;
  plcRotationKeyDid: string;
}

export interface AdminKeyringStatusView {
  configured: boolean;
  ready: boolean;
  missingCount: number | null;
  activeKeyId: string | null;
  referencedKeyIds: string[];
}

export interface AdminRosterEntry {
  did: string;
  addedByDid: string | null;
  createdAt: number;
}

export interface AdminTrustedClientEntry {
  clientId: string;
  addedByDid: string | null;
  createdAt: number;
}

export interface AdminResendWebhookStatus {
  enabled: boolean;
  configured: boolean;
}

export interface AdminRuntimeSettingEntry {
  key: string;
  value: unknown;
  updatedByDid: string | null;
  updatedAt: number;
}

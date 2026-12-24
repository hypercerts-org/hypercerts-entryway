import type { AdminActor } from "../accounts/admin-audit.js";
import type {
  AccountRow,
  EmailClaim,
  StoredEmailClaimPurpose,
} from "../accounts/types.js";

export interface SecurityChallenge {
  id: string;
  purpose: string;
  did: string;
  email: string;
  hash: string;
  expiresAt: number;
  attempts: number;
  version: number;
  data: Record<string, unknown>;
  consumedAt?: number;
}

export interface PendingEmail {
  email: string;
  recovery: boolean;
  backupEmail?: string;
  expiresAt: number;
  version: number;
}

/** Atomic account authority operations over account and authentication tables.
 * Implementations retain the same database transaction across both schemas. */
export interface AuthenticationState {
  account(did: string): Promise<AccountRow>;
  identity(did: string): Promise<string | undefined>;
  version(did: string): Promise<number>;
  claims(email: string): Promise<EmailClaim[]>;
  claim(email: string): Promise<EmailClaim | null>;
  pendingEmail(did: string): Promise<PendingEmail | null>;
  assertEmailAvailable(
    email: string,
    did: string,
    options?: {
      allowOwnBackup?: boolean;
      purpose?: StoredEmailClaimPurpose;
    },
  ): Promise<string>;
  bindVerifiedIdentity(input: {
    did: string;
    email: string;
    userId?: string;
  }): Promise<string>;
  /** Sync verification only while the DID already has this verified user binding. */
  syncBoundAccountEmailVerification(input: {
    did: string;
    email: string;
    userId: string;
  }): Promise<void>;
  initializeClaims(): Promise<void>;
  hasLiveSession(sessionId: string, userId: string): Promise<boolean>;
  revokeLocal(
    did: string,
    options?: {
      preserveBrowserSessions?: boolean;
      /** Also ends the sign-ins that proved the account's mailbox and are not
       * finished, whichever account they chose. */
      endUnfinishedSignIns?: boolean;
    },
  ): Promise<void>;
  commitEmailChange(input: {
    did: string;
    email: string;
    recovery: boolean;
    verified: boolean;
    previousEmail: string;
    /** The administrator who makes the change; absent for the account's owner. */
    actor?: AdminActor;
    /** Keeps the person's browser sessions, for a PDS operator's change. */
    hostScoped?: boolean;
  }): Promise<void>;
  confirmEmail(input: { did: string; email: string }): Promise<void>;
  reservePendingEmail(input: {
    did: string;
    email: string;
    recovery: boolean;
    backupEmail?: string;
    expiresAt: number;
  }): Promise<{ row: AccountRow; email: string; purpose: string }>;
  consumeChallenge(input: {
    id: string;
    purpose: string;
    hash: string;
    expected: { did?: string; email?: string };
    malformed: boolean;
  }): Promise<SecurityChallenge>;
  listBackupEmails(
    did: string,
  ): Promise<{ email: string; createdAt: string; verified: boolean }[]>;
  backupCount(did: string): Promise<number>;
  backupOwner(email: string): Promise<{ did: string } | undefined>;
  addBackupEmail(did: string, email: string): Promise<Record<string, never>>;
  removeBackupEmail(did: string, email: string): Promise<void>;
  clearDeletedAccountRecovery(did: string): Promise<void>;
}

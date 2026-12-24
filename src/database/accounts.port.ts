import type {
  AccountRow,
  EmailClaim,
  StoredEmailClaimPurpose,
  ExternalEmailReservation,
  ActivateImportedAccount,
  BindVerifiedIdentity,
  ExternalMigrationReservation,
  FinalizeImportedAccount,
  LegacyVerifiedEmail,
  OwnerSession,
  VerifiedBinding,
  VerifiedOwner,
} from "../accounts/types.js";

export interface AccountReader {
  getByDid(did: string): Promise<AccountRow | null>;
  listBoundAccounts(userId: string): Promise<AccountRow[]>;
  listByEmail(email: string): Promise<AccountRow[]>;
  getByHandle(handle: string): Promise<AccountRow | null>;
  listEmailClaims(email: string): Promise<EmailClaim[]>;
  getEmailClaim(email: string): Promise<EmailClaim | null>;
  listExternalReservationsByEmail(
    email: string,
  ): Promise<ExternalEmailReservation[]>;
  getExternalReservationByEmail(
    email: string,
  ): Promise<{ did: string; userId: string } | null>;
  isVerifiedUserEmail(input: {
    userId: string;
    email: string;
  }): Promise<boolean>;
  getHandleClaim(handle: string): Promise<string | null>;
  /** Throws the refusal `reserveHandle` would give, and changes nothing. */
  assertHandleReservable(handle: string, did: string): Promise<void>;
  /** Whether another DID's active arrival or migration reservation holds `handle`. */
  hasForeignHandleReservation(handle: string, did: string): Promise<boolean>;
  getVerifiedBinding(did: string): Promise<VerifiedBinding | null>;
  getVerifiedOwner(input: OwnerSession): Promise<VerifiedOwner | null>;
  hasPendingExternalMigration(did: string): Promise<boolean>;
  /** Whether a sign-up for this email or an accepted arrival to it can still
   * finish. `ownOperationId` is the sign-up or arrival that asks; it does not
   * count. */
  hasUnfinishedCreation(
    email: string,
    ownOperationId?: string,
  ): Promise<boolean>;
  /** Observation only: whether this DID already has a saved published PLC operation. */
  hadPublishedPlcOperation(did: string): Promise<boolean>;
  listAccounts(): Promise<AccountRow[]>;
  /** DIDs whose takedown state the PDS has not confirmed yet, by DID. */
  listPendingTakedowns(): Promise<string[]>;
}

export interface AccountTransactor extends AccountReader {
  /** The only writer of the takedown columns besides `confirmTakedown`. */
  setTakedown(
    did: string,
    ref: string | null,
    syncPending: boolean,
  ): Promise<void>;
  /** Clears the pending flag only while the stored ref still equals `ref`.
   * Returns whether it changed a row. */
  confirmTakedown(did: string, ref: string | null): Promise<boolean>;
  insertAccount(row: AccountRow): Promise<void>;
  saveAccount(
    row: AccountRow,
    ownerUserId?: string,
    options?: { allowSameOwnerActiveMigrationReservation?: boolean },
  ): Promise<void>;
  bindVerifiedIdentity(input: BindVerifiedIdentity): Promise<string>;
  /** Persist a verified email identity before signup provisions its DID.
   * Callers must validate mailbox proof first.
   */
  ensureVerifiedEmailUser(email: string): Promise<string>;
  /** Bind an account to its verified email user. Callers must validate mailbox proof first. */
  bindAccountToVerifiedEmailUser(input: LegacyVerifiedEmail): Promise<string>;
  reserveExternalMigration(input: ExternalMigrationReservation): Promise<void>;
  finalizeImportedAccount(input: FinalizeImportedAccount): Promise<AccountRow>;
  activateImportedAccount(input: ActivateImportedAccount): Promise<AccountRow>;
  /** Bind a placed incoming arrival account to its saved verified user. */
  bindPlacedAccount(did: string, userId: string): Promise<void>;
  /** Atomically transition a departed DID back to `provisioning` on incoming
   * arrival: increments `hosting_generation`, updates same-DID claims while
   * rejecting foreign claims, and creates the saved verified user binding. */
  placeReturningAccount(input: {
    did: string;
    email: string;
    handle: string;
    pdsId: string;
    pdsUrl: string;
    pdsRevision: number;
    userId: string;
  }): Promise<void>;
  /** Incoming-arrival completion: moves the saved placed account from
   * `provisioning` to `active` through `saveAccount`'s reviewed invariants. The
   * arrival storage calls this inside its completion transaction. */
  activatePlacedAccount(did: string): Promise<void>;
  reserveEmail(
    email: string,
    did: string,
    purpose: StoredEmailClaimPurpose,
    ownerUserId?: string,
  ): Promise<void>;
  releaseEmail(
    email: string,
    did: string,
    purpose: StoredEmailClaimPurpose,
  ): Promise<void>;
  unbindAccount(did: string, expectedUserId?: string): Promise<void>;
  rebindVerifiedIdentity(input: BindVerifiedIdentity): Promise<void>;
  reserveHandle(handle: string, did: string): Promise<void>;
  releaseHandle(handle: string, did: string): Promise<void>;
}

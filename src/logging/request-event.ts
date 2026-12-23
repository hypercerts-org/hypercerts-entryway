export interface RequestFailureEvent {
  event: "request.failed";
  status: number;
  code: string;
  operationId: string;
}

// Only known application codes may enter logs. Transport error bodies can
// contain a syntactically plausible value copied from a credential.
const safeCodes = new Set([
  "AccountExists",
  "AccountMismatch",
  "AccountNotFound",
  "AccountSelectionRequired",
  "AccountTakedown",
  "AccountUnavailable",
  "AdminAlreadyExists",
  "AdminNotFound",
  "ArrivalDestinationChanged",
  "ArrivalExpired",
  "ArrivalProofRequired",
  "AuthRequired",
  "AuthenticationRequired",
  "AuthorityBusy",
  "AuthorityNotDelegated",
  "AuthorityNotManaged",
  "AuthorityPhaseImportPending",
  "BlobIntegrityError",
  "CustodyConflict",
  "BackupLimitExceeded",
  "DatabaseStatementTimeout",
  "DatabaseTransactionAborted",
  "DepartureHeld",
  "EmailNotAvailable",
  "EmailReserved",
  "ExpiredToken",
  "Forbidden",
  "HandleDomainInUse",
  "HandleNotAvailable",
  "HandleNotFound",
  "IdentityChanged",
  "IdentityConflict",
  "IncompleteImport",
  "InsufficientScope",
  "InvalidAccount",
  "InvalidCsrf",
  "InvalidEmail",
  "InvalidHandle",
  "InvalidInviteCode",
  "InvalidPassword",
  "InvalidPds",
  "InvalidPhoneNumber",
  "InvalidPlcOperation",
  "InvalidRecoveryKey",
  "InvalidRequest",
  "InvalidScope",
  "InvalidScopeReference",
  "InvalidStatus",
  "InvalidToken",
  "LastAdminCannotBeRemoved",
  "ManualRecoveryRequired",
  "MigrationLimitExceeded",
  "MigrationPending",
  "MigrationUpstreamError",
  "MissingSnapshot",
  "NotFound",
  "OperationConflict",
  "OperationLeaseLost",
  "OperationNoLongerPending",
  "OperationPending",
  "OperationRecoveryRequired",
  "OwnerBindingChanged",
  "PdsDeletionPending",
  "PdsDrainConflict",
  "PdsImportBatchConflict",
  "PdsImportCancelRefused",
  "PdsImportConflict",
  "PdsKeyRotationConflict",
  "PdsImportCountExceeded",
  "PdsImportDigestMismatch",
  "PdsImportIncomplete",
  "PdsImportVerificationFailed",
  "PdsRotationKeyRequired",
  "PdsTakedownPending",
  "PdsLifecycleIneligible",
  "PdsModeChangeBlocked",
  "PdsRegistryKeyUnavailable",
  "PdsRegistryKeyringMismatch",
  "PdsRetentionConflict",
  "PdsRetirementBlocked",
  "PdsSuccessorIdentityChanged",
  "PdsVerifierPolicyConflict",
  "RateLimitExceeded",
  "ReauthenticationRequired",
  "RepoNotFound",
  "RequiredSignerUnavailable",
  "SchemaConflict",
  "ScopeMissingError",
  "SourceChanged",
  "TargetAccountExists",
  "TargetNotReady",
  "TokenRequired",
  "TrustedClientAlreadyExists",
  "TrustedClientNotFound",
  "UnexpectedPlcHead",
  "UpstreamError",
  "UpstreamUnavailable",
]);

export function requestFailureEvent(
  status: number,
  error: unknown,
  operationId: string,
): RequestFailureEvent {
  const candidate =
    error && typeof error === "object" && "error" in error
      ? error.error
      : undefined;
  return {
    event: "request.failed",
    operationId,
    status:
      Number.isInteger(status) && status >= 400 && status < 600 ? status : 500,
    code:
      typeof candidate === "string" && safeCodes.has(candidate)
        ? candidate
        : "RequestFailed",
  };
}

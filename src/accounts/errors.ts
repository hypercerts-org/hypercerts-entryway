export type DomainErrorCode =
  | "AccountNotFound"
  | "AccountUnavailable"
  | "AccountTakedown"
  | "UpstreamUnavailable"
  | "AccountMismatch"
  | "AccountSelectionRequired"
  | "IdentityConflict"
  | "EmailNotAvailable"
  | "HandleNotAvailable"
  | "InvalidHandleDomain"
  | "InvalidAccount"
  | "SchemaConflict"
  | "PdsLifecycleIneligible"
  | "ArrivalDestinationChanged"
  | "OperationNoLongerEligible"
  | "OperationNoLongerPending"
  | "OperationPending"
  | "OperationConflict"
  | "OperationLeaseLost"
  | "OperationScopeMismatch"
  | "OperationRecoveryRequired"
  | "InvalidOperationRecovery"
  | "AuthorityBusy"
  | "DatabaseStatementTimeout"
  | "DatabaseTransactionAborted";

export class DomainError extends Error {
  constructor(
    public readonly code: DomainErrorCode,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }

  get error(): DomainErrorCode {
    return this.code;
  }
}

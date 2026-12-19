export type PdsImportSessionState = "open" | "completed" | "cancelled";
export type PdsImportAccountStatus = "active" | "deactivated";
export type PdsImportItemResultOutcome =
  "imported" | "already-imported" | "conflict" | "invalid";

export interface PdsImportAppPasswordInput {
  name: string;
  passwordScrypt: string;
  createdAt: string;
  privileged: boolean;
}

export interface PdsImportAccountInput {
  did: string;
  handle: string;
  email: string;
  emailConfirmedAt: string | null;
  status: PdsImportAccountStatus;
  createdAt: string;
  passwordScrypt?: string | undefined;
  appPasswords?: readonly PdsImportAppPasswordInput[] | undefined;
}

export interface PdsImportSession {
  id: string;
  hostId: string;
  revision: number;
  exportDigest: string;
  expectedCount: number;
  importedCount: number;
  trustUnconfirmedEmails: boolean;
  state: PdsImportSessionState;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface PdsImportItemOutcome {
  did: string;
  outcome: PdsImportItemResultOutcome;
  emailConfirmed: boolean;
  browserBound: boolean;
  errorCode: string | null;
}

export interface PdsImportCounts {
  imported: number;
  confirmed: number;
  unconfirmed: number;
  bound: number;
  unbound: number;
  conflict: number;
  invalid: number;
}

export interface PdsImportStatus {
  session: PdsImportSession | null;
  counts: PdsImportCounts;
}

export interface PdsImportStartInput {
  revision: number;
  exportDigest: string;
  expectedAccountCount: number;
  trustUnconfirmedEmails?: boolean | undefined;
  commandKey: string;
}

export interface PdsImportBatchInput {
  importId: string;
  dryRun: boolean;
  accounts: readonly PdsImportAccountInput[];
}

export interface PdsImportBatchResult {
  dryRun: boolean;
  importedCount: number;
  results: PdsImportItemOutcome[];
}

export interface PdsImportCommandInput {
  importId: string;
  commandKey: string;
}

export interface PdsImportConflictItem {
  did: string;
  code: string;
}

export type PdsImportErrorCode =
  | "InvalidPdsImportRequest"
  | "PdsImportConflict"
  | "PdsImportDigestMismatch"
  | "PdsImportBatchConflict"
  | "PdsImportCountExceeded"
  | "PdsImportIncomplete"
  | "PdsImportCancelRefused";

export class PdsImportError extends Error {
  readonly code: PdsImportErrorCode;
  readonly conflicts?: readonly PdsImportConflictItem[] | undefined;

  constructor(
    code: PdsImportErrorCode,
    conflicts?: readonly PdsImportConflictItem[] | undefined,
  ) {
    super(code);
    this.name = "PdsImportError";
    this.code = code;
    if (conflicts !== undefined) {
      this.conflicts = conflicts;
    }
  }
}

export interface PdsImportStore {
  start(hostId: string, input: PdsImportStartInput): Promise<PdsImportSession>;
  status(hostId: string): Promise<PdsImportStatus>;
  importBatch(
    hostId: string,
    input: PdsImportBatchInput,
  ): Promise<PdsImportBatchResult>;
  complete(
    hostId: string,
    input: PdsImportCommandInput,
  ): Promise<PdsImportSession>;
  cancel(
    hostId: string,
    input: PdsImportCommandInput,
  ): Promise<PdsImportSession>;
}

import type {
  MigrationWorkflow,
  SnapshotManifest,
} from "../features/external-migration/types.js";
import type {
  ArrivalAccess,
  ArrivalExternalAttempt,
  ArrivalAggregate,
  ArrivalAdmissionProof,
  ArrivalPreparationAuthority,
  ArrivalActivationEvidence,
  ArrivalAllocationIntent,
  ArrivalCredentialFamily,
  ArrivalOutcome,
  ArrivalPlacementEvidence,
  ArrivalRecord,
  ArrivalReplayFacts,
  ArrivalReplayReuse,
  ArrivalReservationResult,
  ArrivalSignedOperationRecord,
  ArrivalUncertainAttempt,
} from "../features/external-migration/arrival-types.js";
import type { AccountTransactor } from "./accounts.port.js";
import type {
  ExternalAttempt,
  ExternalAttemptInput,
  OperationClaim,
} from "./operation-ownership.port.js";
import type { ExternalMigrationReservation } from "../accounts/types.js";

/** External imports reserve and first-dispatch under their workflow operation. */
export interface ExternalMigrationPlacement {
  reserve(
    claim: OperationClaim,
    purpose: string,
    intent: string,
    targetSteps: readonly string[],
    requestedHostId?: string,
  ): Promise<ExternalMigrationPlacementReservation>;
  read(
    claim: OperationClaim,
  ): Promise<ExternalMigrationPlacementReservation | undefined>;
  /** The reserved revision's public URL and stage, from which the signed
   * move derives its PLC endpoint. */
  resolve(
    hostId: string,
    revision: number,
  ): Promise<{ url: string; stagedIncomingMigration: boolean } | undefined>;
  beginFirstDispatch(
    claim: OperationClaim,
    reservationId: string,
    input: ExternalAttemptInput,
  ): Promise<
    | { kind: "dispatched" | "existing"; attempt: ExternalAttempt }
    | { kind: "refused" | "prior-dispatch" }
  >;
}
export interface ExternalMigrationPlacementReservation {
  id: string;
  host_id: string;
  public_target: string;
  revision: number;
  purpose: string;
  intent: string;
  state: string;
}

export interface MigrationStartTransactor {
  createReservedWorkflow(input: {
    reservation: ExternalMigrationReservation;
    workflow: MigrationWorkflow;
    owner: OperationClaim;
  }): Promise<void>;
}

export interface MigrationWorkflowReader {
  verifyCompletion(workflow: MigrationWorkflow): Promise<boolean>;
  getActiveByDid(did: string): Promise<MigrationWorkflow | null>;
  getAuthorityOperationId(id: string): Promise<string | null>;
  getById(id: string): Promise<MigrationWorkflow | null>;
}
export interface MigrationWorkflowTransactor {
  /** Atomically replace the expected version and add its checkpoint. */
  transition(
    owner: OperationClaim,
    previous: MigrationWorkflow,
    next: MigrationWorkflow,
    commandId: string,
  ): Promise<void>;
  markRetryable(
    owner: OperationClaim,
    workflow: MigrationWorkflow,
  ): Promise<void>;
  markManualRecovery(
    owner: OperationClaim,
    workflow: MigrationWorkflow,
  ): Promise<void>;
  recoverVerifiedSourceFreeze(
    owner: OperationClaim,
    workflow: MigrationWorkflow,
  ): Promise<MigrationWorkflow>;
}
export interface SnapshotReader {
  getManifest(workflowId: string): Promise<SnapshotManifest | null>;
}
export interface SnapshotTransactor {
  save(workflowId: string, manifest: SnapshotManifest): Promise<void>;
}
export type DestinationPrincipalPort = Pick<
  AccountTransactor,
  "getVerifiedOwner" | "finalizeImportedAccount" | "activateImportedAccount"
>;

export interface ArrivalTransactor {
  readArrivalAggregate(
    operationId: string,
    ownerUserId: string,
  ): Promise<ArrivalAggregate | null>;
  recordCanonicalHandoff(
    owner: OperationClaim,
    expectedVersion: number,
    input: { operationId: string; did: string; cid: string },
  ): Promise<ArrivalOutcome>;
  /** Cancels a claimed, non-staged arrival whose only work is its signed handoff
   * and releases its DID, handle and email, closing any open handoff receipt as
   * superseded. The caller has established that the directory can never accept
   * the handoff; storage refuses any other state. */
  releaseUnpublishedHandoff(
    owner: OperationClaim,
    expectedVersion: number,
    input: { operationId: string; did: string; cid: string; target: string },
  ): Promise<ArrivalOutcome>;
  /** Records an unclaimed preparation and deletes the user's earlier one. */
  createArrival(
    input: ArrivalPreparationAuthority & {
      operationId: string;
      did: string;
      userId: string;
      email: string;
      handle: string;
      pdsId: string;
      pdsRevision: number;
      stagedIncomingMigration: boolean;
      endpoint: string;
      plcEndpoint?: string;
      sourcePlcHead: string;
      codeHash: string;
      /** Storage issues the expiry from database time; at most 24 hours. */
      codeLifetimeMs: number;
    },
  ): Promise<ArrivalRecord>;
  /** Claims the DID for this owner at handoff admission. Preparing holds
   * nothing; the claim takes the DID, handle and email, and an exact retry by the
   * same owner is already settled. */
  claimArrival(
    owner: OperationClaim,
    expectedVersion: number,
    input: { operationId: string; did: string },
  ): Promise<ArrivalOutcome>;
  /** Selects only this user's live arrival; another owner reads as not found. */
  readArrival(
    operationId: string,
    ownerUserId: string,
  ): Promise<ArrivalRecord | null>;
  /** Resolves a presented code hash to its live, unexpired, current generation. */
  consumeArrivalCode(input: {
    codeHash: string;
    did: string;
    method: string;
  }): Promise<ArrivalRecord | null>;
  reapproveArrivalSource(
    owner: OperationClaim,
    input: {
      operationId: string;
      userId: string;
      expectedVersion: number;
      expectedPlcHead: string;
      updates: readonly unknown[];
      observedCids: readonly string[];
    },
  ): Promise<ArrivalRecord>;
  rotateArrivalCode(input: {
    operationId: string;
    expectedVersion: number;
    ownerUserId: string;
    codeHash: string;
    codeLifetimeMs: number;
  }): Promise<ArrivalRecord>;
  recordAllocationIntent(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalAllocationIntent,
  ): Promise<ArrivalOutcome>;
  /** Records the destination's public repository key once. An identical repeat
   * writes no key; a different key is kept as `saved-key-differs` for
   * recovery. A fresh staged destination installs its own key, so its first
   * write requires this arrival's settled creation receipt. */
  recordReservationResult(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalReservationResult,
  ): Promise<ArrivalOutcome>;
  /** Immutable signed public handoff or destination move, journaled before dispatch.
   * An exact repeat is idempotent without advancing the arrival version; any
   * other operation or CID for the same kind conflicts instead of overwriting. */
  recordSignedOperation(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalSignedOperationRecord,
  ): Promise<ArrivalOutcome>;
  retainUncertainAttempt(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalUncertainAttempt,
  ): Promise<ArrivalOutcome>;
  /** Associate a named generic dispatch under this arrival's persisted resource. */
  associateArrivalAttempt(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalExternalAttempt,
  ): Promise<ArrivalOutcome>;
  /** Retire only an associated acknowledged generic receipt, never allocation uncertainty. */
  settleArrivalAttempt(
    owner: OperationClaim,
    expectedVersion: number,
    input: ArrivalExternalAttempt,
  ): Promise<ArrivalOutcome>;
  /** Each method admits one immutable request; exact fenced retries do not mutate. */
  recordArrivalReplay(
    owner: OperationClaim,
    expectedVersion: number,
    facts: ArrivalReplayFacts,
    proof: ArrivalAdmissionProof,
    /** Saved with a new creation admission only; validated before this call. */
    options?: { readonly recoveryKey?: string | null | undefined },
  ): Promise<ArrivalReplayReuse>;
  /** One fenced transaction: saved user, placement evidence, account and claims. */
  bindProvisionedArrival(input: {
    owner: OperationClaim;
    expectedVersion: number;
    operationId: string;
    did: string;
    userId: string;
    email: string;
    handle: string;
    pdsId: string;
    placement: ArrivalPlacementEvidence;
  }): Promise<ArrivalOutcome>;
  /** Separate completion transaction; requires exact version and evidence. */
  completeArrivalActivation(input: {
    owner: OperationClaim;
    operationId: string;
    expectedVersion: number;
    did: string;
    userId: string;
    activation: ArrivalActivationEvidence | null;
    receiptHash?: string;
  }): Promise<ArrivalOutcome>;
  readActivationReceipt(operationId: string): Promise<string | null>;
  /** Migration-pending projection derived from the current operation. */
  readArrivalAccess(did: string): Promise<ArrivalAccess | null>;
  /** Deletes an unclaimed preparation, which holds nothing remote. A claimed
   * arrival is refused with OperationRecoveryRequired. */
  cancelArrival(input: {
    operationId: string;
    expectedVersion: number;
    ownerUserId: string;
  }): Promise<ArrivalOutcome>;
  /** Never signs or mints a credential; records the association only. */
  recordCredentialFamily(input: {
    owner: OperationClaim;
    operationId: string;
    expectedVersion: number;
    familyId: string;
    did: string;
    pdsId: string;
  }): Promise<ArrivalOutcome>;
  revokeArrivalCredentialFamilies(input: {
    owner: OperationClaim;
    operationId: string;
    expectedVersion: number;
  }): Promise<ArrivalOutcome>;
  /** Read-only: tracked families for one arrival, including revoked ones. */
  readArrivalFamilies(
    operationId: string,
  ): Promise<readonly ArrivalCredentialFamily[]>;
  /** Read-only: the arrival a family is tracked against, or null if untracked. */
  readArrivalFamily(familyId: string): Promise<ArrivalCredentialFamily | null>;
}

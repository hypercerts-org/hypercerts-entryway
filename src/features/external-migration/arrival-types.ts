import type { IncomingSourceFacts } from "../../plc/policy.js";

export type ArrivalApplied = {
  readonly kind: "applied";
  readonly version: number;
};

/** No arrival mutation happened and the saved version did not advance. */
export type ArrivalAlreadySettled = {
  readonly kind: "already-settled";
  readonly version: number;
};

export type ArrivalOutcome =
  | ArrivalApplied
  | ArrivalAlreadySettled
  | {
      readonly kind: "reconciliation-required";
      readonly reason: "saved-key-differs" | "uncertain-attempt";
    };

export interface ArrivalPlacementEvidence {
  readonly provisioned: boolean;
  readonly deactivationObserved: boolean;
}

export interface ArrivalActivationEvidence {
  readonly backendActiveObserved: boolean;
  readonly method: string;
  readonly observedAt: number;
}

/** Completion never infers or manufactures activation evidence. */
export function isObservedArrivalActivation(
  value: ArrivalActivationEvidence | null,
): value is ArrivalActivationEvidence {
  return Boolean(
    value &&
    value.backendActiveObserved === true &&
    typeof value.method === "string" &&
    value.method.startsWith("com.atproto.") &&
    Number.isSafeInteger(value.observedAt) &&
    value.observedAt > 0,
  );
}

export interface ArrivalPreparationAuthority {
  readonly staged?: {
    readonly entrywayKey: string;
    readonly creationPlcHead?: string;
    readonly reusedDestination?: true;
    readonly retireRotationKeys: readonly string[];
  };
  readonly sourcePredecessor: Record<string, unknown>;
  readonly source: IncomingSourceFacts;
  readonly approvedRotationKeys: readonly string[];
}

export interface ArrivalRecord extends ArrivalPreparationAuthority {
  readonly operationId: string;
  readonly did: string;
  /** Null for an unclaimed preparation, which holds nothing. */
  readonly claimOperationId: string | null;
  readonly userId: string;
  readonly email: string;
  readonly handle: string;
  readonly pdsId: string;
  readonly pdsRevision: number;
  readonly stagedIncomingMigration: boolean;
  readonly endpoint: string;
  /** Exact published PLC destination; absent for saved legacy offers. */
  readonly plcEndpoint?: string;
  readonly sourcePlcHead: string;
  readonly version: number;
  readonly codeHash: string;
  readonly codeGeneration: number;
  readonly codeExpiresAt: number;
  readonly generation: number;
  readonly signingKey: string | null;
  /** The reserved destination KEM key a non-staged move names; absent when none. */
  readonly kemKey?: string;
  /** Optional public did:key from the creation admission; null until admitted. */
  readonly recoveryKey: string | null;
  readonly codeDelivered: boolean;
  readonly cancelledAt: number | null;
}

export interface ArrivalAccess {
  readonly operationId: string;
  readonly version: number;
  readonly did: string;
  readonly userId: string;
  readonly pdsId: string;
  readonly pdsRevision: number;
  readonly provisioned: boolean;
  readonly deactivationObserved: boolean;
  readonly bound: boolean;
  readonly complete: boolean;
  readonly unresolvedAttempt: boolean;
}

export interface ArrivalAllocationIntent {
  readonly operationId: string;
  readonly did: string;
  readonly pdsId: string;
  readonly endpoint: string;
}

export interface ArrivalReservationResult extends ArrivalAllocationIntent {
  readonly signingKey: string;
  /** The destination's reserved `#atproto_kem` key; absent when it holds none. */
  readonly kemKey?: string;
  /** True when a staged same-host return adopted a retained deactivated actor's keys. */
  readonly reusedDestination?: boolean;
}

export interface ArrivalUncertainAttempt extends ArrivalAllocationIntent {
  readonly reason: string;
}

/** Links one generic dispatch receipt without changing repository allocation state. */
export interface ArrivalExternalAttempt {
  readonly operationId: string;
  readonly did: string;
  readonly externalAttemptId: string;
  readonly step:
    | "incoming-creation"
    | "incoming-reuse-handle"
    | "incoming-pause"
    | "incoming-activation";
}

/** One credential family tracked against an arrival. Metadata only: the
 * signed tokens and the family's refresh state live in the legacy credential store. */
export interface ArrivalCredentialFamily {
  readonly familyId: string;
  readonly operationId: string;
  readonly pdsId: string;
  readonly revokedAt: number | null;
}

export interface ArrivalReplayFacts {
  readonly operationId: string;
  readonly did: string;
  readonly method: string;
  readonly requestDigest: string;
  readonly credentialIssuer: string;
  readonly credentialJti: string;
}

export interface ArrivalAdmissionProof {
  readonly codeHash: string;
  readonly codeGeneration: number;
}

export interface ArrivalReplayReuse {
  readonly operationId: string;
  readonly generation: number;
}

/** Signed public bytes and their CID stay together; private keys never enter here. */
export interface ArrivalSignedOperation {
  readonly operation: Record<string, unknown>;
  readonly cid: string;
}

/** Source-authorized authority-only handoff, recorded before directory submission. */
export interface ArrivalHandoffRecord extends ArrivalSignedOperation {
  readonly kind: "handoff";
  readonly operationId: string;
  readonly did: string;
}

/** Destination move signed for the reserved public repository key. */
export interface ArrivalDestinationMoveRecord extends ArrivalSignedOperation {
  readonly kind: "destination-move";
  readonly operationId: string;
  readonly did: string;
  readonly repositoryKey: string;
  /** The destination's own `#atproto_kem` key the move names; absent when none. */
  readonly kemKey?: string;
}

export type ArrivalSignedOperationRecord =
  ArrivalHandoffRecord | ArrivalDestinationMoveRecord;

export interface ArrivalAggregate {
  readonly arrival: ArrivalRecord;
  readonly signedOperations: readonly ArrivalSignedOperationRecord[];
  readonly admissions: readonly (ArrivalReplayFacts & {
    readonly userId: string;
    readonly generation: number;
  })[];
  readonly reservation: {
    readonly signingKey: string | null;
    readonly uncertainReason: string | null;
  } | null;
  readonly progress: {
    readonly provisionedAt: number | null;
    readonly deactivatedAt: number | null;
    readonly boundAt: number | null;
    readonly completedAt: number | null;
    readonly canonicalHandoffCid: string | null;
  };
  /** A durable cutover receipt prevents source reapproval. */
  readonly hasCutoverReceipt?: boolean;
  /** A dispatched request of this arrival has no recorded outcome. */
  readonly hasOpenDispatch: boolean;
  readonly attempts: readonly {
    readonly ownershipOperationId: string;
    readonly attemptId: string;
    readonly fence: number;
    readonly reason: string;
  }[];
}

/** An admission is valid for continuation if it was recorded under a code
 * generation that has existed: renewal supersedes the code for new admissions but
 * never strands one already recorded. Storage records the generation only inside
 * the transaction that verified the then-current code, and generations only
 * increase, so a recorded value above the current one is inconsistent. */
export function isRecordedAdmissionGeneration(
  admissionGeneration: number,
  arrivalGeneration: number,
): boolean {
  return (
    Number.isSafeInteger(admissionGeneration) &&
    admissionGeneration >= 1 &&
    admissionGeneration <= arrivalGeneration
  );
}

/** Rotation custody of the destination move, which is also the only list
 * activation accepts: the optional recovery key first (highest priority, as in
 * the reference Entryway), then the approved list without a duplicate. */
export function destinationRotationKeys(arrival: {
  readonly approvedRotationKeys: readonly string[];
  readonly recoveryKey: string | null;
}): string[] {
  const { recoveryKey } = arrival;
  return recoveryKey
    ? [
        recoveryKey,
        ...arrival.approvedRotationKeys.filter((key) => key !== recoveryKey),
      ]
    : [...arrival.approvedRotationKeys];
}

import {
  associatedRevision,
  isRecord,
  unmapped,
  type HostReference,
  type OperationDecoder,
  type ProofContext,
  type ReservedGroup,
} from "./pds-reference-proof.js";

const reserveSigningKeyMethod = "com.atproto.server.reserveSigningKey";

/** The attempt's result names the signing key the host allocated. */
function namesSigningKey(result: string | null): boolean {
  if (result === null) return false;
  try {
    const value: unknown = JSON.parse(result);
    return isRecord(value) && typeof value.signingKey === "string";
  } catch {
    return false;
  }
}

/** A standalone key's host keeps the allocation: a DR-1 class R2 retention. */
function standaloneKeyPlacement(
  { reservation }: ReservedGroup,
  context: ProofContext,
): HostReference[] {
  if (
    reservation.purpose !== "unbound-key" ||
    reservation.state !== "dispatched" ||
    !reservation.first_attempt_id
  )
    unmapped();
  return [
    {
      kind: "retention",
      hostId: reservation.host_id,
      revision: associatedRevision(context, reservation),
    },
  ];
}

function standaloneKeyOperation({
  operation,
  reservation,
  attempts,
}: ReservedGroup): void {
  if (
    operation?.kind !== "unbound-key" ||
    operation.state !== "complete" ||
    operation.pending ||
    !attempts.some((attempt) => attempt.id === reservation.first_attempt_id)
  )
    unmapped();
  for (const attempt of attempts)
    if (
      attempt.step !== "reserve-signing-key" ||
      attempt.method !== reserveSigningKeyMethod ||
      attempt.state !== "acknowledged" ||
      ![reservation.target, reservation.public_target].includes(
        attempt.target,
      ) ||
      !namesSigningKey(attempt.result)
    )
      unmapped();
}

/** The reservation and its acknowledged attempts, and no other record. */
function standaloneKeyEvidence(group: ReservedGroup): Promise<void> {
  const others = [
    group.history,
    group.custody,
    group.journals,
    group.hostReferences,
    group.refreshPending,
    group.moveHistory,
    group.moveOperations,
    group.observations,
    group.inventories,
  ];
  if (others.some((rows) => rows.length)) unmapped();
  return Promise.resolve();
}

/**
 * A completed standalone signing-key reservation (`reserveSigningKey` without
 * a DID). A DID-bound reservation, an unfinished one and any other shape are
 * not decoded.
 */
export const standaloneKeyDecoder: OperationDecoder = {
  placement: standaloneKeyPlacement,
  operation: standaloneKeyOperation,
  evidence: standaloneKeyEvidence,
};

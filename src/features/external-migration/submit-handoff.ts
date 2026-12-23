import type { ArrivalTransactor } from "../../database/migration-journal.port.js";
import type { OperationClaim } from "../../database/operation-ownership.port.js";
import { cidForCbor } from "@atproto/common";
import type * as plc from "@did-plc/lib";
import { DomainError } from "../../accounts/errors.js";
import { HttpError } from "../../http/http-error.mjs";
import {
  requestDigest,
  type OperationOwnership,
} from "../../accounts/operation-ownership.js";
import {
  isRecordedAdmissionGeneration,
  destinationRotationKeys,
  type ArrivalRecord,
  type ArrivalAggregate,
} from "./arrival-types.js";
import {
  incomingHandoffMethod,
  incomingCreationMethod,
  type IncomingMethod,
  type VerifyIncomingAuthorization,
} from "./incoming-authorization.js";
import { arrivalClaimInput, parseArrivalRequest } from "./arrival-request.js";
import { arrivalCodeHash } from "./prepare-arrival.js";
import {
  validateIncomingHandoff,
  validateStagedMove,
} from "../../plc/policy.js";
import {
  isHandoffSuperseded,
  observeIncomingHandoff,
  readIncomingObservation,
} from "../../plc/incoming-observation.js";

function acceptedReplay(
  aggregate: ArrivalAggregate,
  method: IncomingMethod,
  digest: string,
) {
  const accepted = aggregate.admissions.find((item) => item.method === method);
  if (
    accepted?.requestDigest !== digest ||
    accepted.userId !== aggregate.arrival.userId ||
    accepted.did !== aggregate.arrival.did ||
    !isRecordedAdmissionGeneration(
      accepted.generation,
      aggregate.arrival.generation,
    )
  )
    throw new DomainError(
      "OperationConflict",
      409,
      "This request is no longer the admitted request",
    );
  return accepted;
}

type HandoffObservation = Awaited<ReturnType<typeof observeIncomingHandoff>>;
type SignedOperation = ArrivalAggregate["signedOperations"][number];

function savedHandoff(aggregate: ArrivalAggregate) {
  const saved = aggregate.arrival;
  const admission = aggregate.admissions.find(
    (item) => item.method === incomingHandoffMethod,
  );
  const handoff = aggregate.signedOperations.find(
    (item) => item.kind === (saved.staged ? "destination-move" : "handoff"),
  );
  if (
    !admission ||
    !handoff ||
    admission.userId !== saved.userId ||
    admission.did !== saved.did ||
    !isRecordedAdmissionGeneration(admission.generation, saved.generation)
  )
    throw new DomainError(
      "AccountMismatch",
      403,
      "An accepted saved handoff is required",
    );
  return { saved, handoff };
}

function replayObservation(observed: HandoffObservation) {
  if (observed.canonical) return { state: "applied" as const, result: null };
  return {
    state: observed.diverged ? ("diverged" as const) : ("replay-safe" as const),
  };
}

const sourceIdentityChanged = () =>
  new DomainError(
    "IdentityConflict",
    409,
    "The source identity changed after this arrival was prepared, so this handoff was not published. Prepare the arrival again.",
  );

export const arrivalDestinationChangedMessage =
  "The destination's configuration changed after this arrival was prepared. Prepare the arrival again.";

/** Internal composition consumes a trusted browser user separately from the
 * operation resource. No caller observation or digest can authorize publication. */
export function createAuthenticatedArrival({
  arrivals,
  ownership,
  transact,
  verify,
  client,
  admitCreation,
  checkStagedReadiness,
  installedKemKey,
  assertStagingEnabled,
  provision,
  digestKey,
  placement,
  validateDestination,
  authorizeDestinationAttempt,
  receipts,
}: {
  /** Server secret that keys the password commitment inside the request digest. */
  digestKey: string | Buffer;
  receipts: Pick<
    import("../../database/operation-ownership.port.js").OperationOwnershipStore,
    "readExternal"
  >;
  validateDestination?: (saved: ArrivalRecord) => Promise<void>;
  authorizeDestinationAttempt?: (
    saved: ArrivalRecord,
  ) => Parameters<OperationOwnership["dispatch"]>[0]["authorizeAttempt"];
  placement: {
    reserve(
      owner: OperationClaim,
      purpose: string,
      intent: string,
      steps: readonly string[],
      hostId: string,
    ): Promise<{ revision: number; public_target: string }>;
    /** The host's active revision, read without a revision argument. */
    resolve(hostId: string): Promise<
      | {
          revision: number;
          url: string;
          stagedIncomingMigration: boolean;
        }
      | undefined
    >;
    read(owner: OperationClaim): Promise<{ id: string } | undefined>;
    releaseUnused(
      owner: OperationClaim,
      reservationId: string,
    ): Promise<unknown>;
    beginSourceHandoff(
      owner: OperationClaim,
      reservationId: string,
      input: import("../../database/operation-ownership.port.js").ExternalAttemptInput,
    ): Promise<
      | {
          kind: "dispatched";
          attempt: import("../../database/operation-ownership.port.js").ExternalAttempt;
        }
      | { kind: "refused" }
      | { kind: "prior-dispatch" }
    >;
    offer(
      hostId: string,
      revision: number,
    ): Promise<{
      id: string;
      revision: number;
      url: string;
      stagedIncomingMigration: boolean;
    }>;
  };
  arrivals: ArrivalTransactor;
  ownership: OperationOwnership;
  transact: <T>(work: () => Promise<T>) => Promise<T>;
  verify: VerifyIncomingAuthorization;
  client: plc.Client;
  assertStagingEnabled: (saved: ArrivalRecord) => void;
  checkStagedReadiness: (saved: ArrivalRecord) => Promise<void>;
  /** The staged destination's own `#atproto_kem` key; undefined when none. */
  installedKemKey: (saved: ArrivalRecord) => Promise<string | undefined>;
  provision?: (
    owner: OperationClaim,
    aggregate: ArrivalAggregate,
  ) => Promise<unknown>;
  admitCreation: (
    owner: OperationClaim,
    version: number,
    input: {
      ownerUserId: string;
      facts: import("./arrival-types.js").ArrivalReplayFacts;
      proof: import("./arrival-types.js").ArrivalAdmissionProof;
      inviteCode: unknown;
      recoveryKey: string | null;
    },
  ) => Promise<unknown>;
}) {
  const reserveOffer = async (owner: OperationClaim, saved: ArrivalRecord) => {
    try {
      const reservation = await placement.reserve(
        owner,
        "incoming-arrival",
        owner.requestDigest,
        [
          "incoming-reservation",
          "incoming-kem-reservation",
          "incoming-creation",
          "incoming-reuse-handle",
          "incoming-pause",
          "incoming-activation",
        ],
        saved.pdsId,
      );
      const current = await placement.offer(saved.pdsId, saved.pdsRevision);
      if (
        reservation.revision !== saved.pdsRevision ||
        reservation.public_target !== saved.endpoint ||
        current.url !== saved.endpoint ||
        current.stagedIncomingMigration !== saved.stagedIncomingMigration
      )
        throw new Error("PdsLifecycleIneligible");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "PdsLifecycleIneligible"
      )
        throw error;
      // Prepared under one configuration, claimed under another: a stable code
      // tells the user to prepare again rather than wait.
      const active = await placement.resolve(saved.pdsId);
      if (
        active &&
        (active.revision !== saved.pdsRevision ||
          active.url !== saved.endpoint ||
          active.stagedIncomingMigration !== saved.stagedIncomingMigration)
      )
        throw new DomainError(
          "ArrivalDestinationChanged",
          409,
          arrivalDestinationChangedMessage,
        );
      throw new DomainError(
        "PdsLifecycleIneligible",
        409,
        "The saved destination cannot accept this arrival. Keep the original offer and try again later.",
      );
    }
  };
  const read = async (
    operationId: string,
    userId: string,
  ): Promise<ArrivalAggregate> => {
    const aggregate = await arrivals.readArrivalAggregate(operationId, userId);
    if (!aggregate || aggregate.arrival.cancelledAt !== null)
      throw new DomainError("AccountNotFound", 404, "Arrival not found");
    return aggregate;
  };
  /** Continuations of a claimed arrival resume its claim. An unclaimed
   * preparation has no claim to resume. */
  const underOwner = async <T>(
    operationId: string,
    userId: string,
    work: (owner: OperationClaim, aggregate: ArrivalAggregate) => Promise<T>,
  ) => {
    const saved = (await read(operationId, userId)).arrival;
    if (saved.claimOperationId === null)
      throw new DomainError(
        "OperationNoLongerPending",
        409,
        "The arrival has no admitted handoff",
      );
    return ownership.resumePending(
      `arrival:${saved.did}`,
      saved.claimOperationId,
      arrivalClaimInput(saved),
      async () => {
        const owner = ownership.currentClaim;
        if (!owner)
          throw new DomainError(
            "OperationLeaseLost",
            409,
            "Arrival owner unavailable",
          );
        await ownership.assertActive();
        return work(owner, await read(operationId, userId));
      },
    );
  };
  /** The handoff receipt, read with the exact descriptor of this directory:
   * a receipt for another target or intent is `OperationRecoveryRequired`. */
  const readHandoffReceipt = (
    owner: OperationClaim,
    saved: ArrivalRecord,
    handoff: SignedOperation,
  ) =>
    receipts.readExternal(owner, {
      step: "incoming-handoff",
      target: client.url,
      method: incomingHandoffMethod,
      intentDigest: requestDigest({ did: saved.did, cid: handoff.cid }),
    });
  const adoptCanonicalBeforeDispatch = async (
    owner: OperationClaim,
    saved: ArrivalRecord,
    handoff: SignedOperation,
    before: HandoffObservation,
  ) => {
    if (saved.staged || !before.canonical) return undefined;
    if (await readHandoffReceipt(owner, saved, handoff)) return undefined;
    const current = await read(saved.operationId, saved.userId);
    await arrivals.recordCanonicalHandoff(owner, current.arrival.version, {
      operationId: saved.operationId,
      did: saved.did,
      cid: handoff.cid,
    });
    return { state: "published" as const, cid: handoff.cid };
  };
  const assertStagedSourceReady = async (
    saved: ArrivalRecord,
    before: HandoffObservation,
  ) => {
    if (!saved.staged || before.canonical) return;
    if (before.diverged)
      throw new DomainError(
        "IdentityConflict",
        409,
        "The prepared source identity has changed",
      );
    await checkStagedReadiness(saved);
  };
  /** Ends a claim whose handoff the directory can never accept, then throws
   * `IdentityConflict`. Otherwise the claim stays pending: the handoff is in the
   * audit log, a key of higher priority than the replacement signed it, or its
   * receipt is settled. Returns the open receipt, or null when no open receipt
   * exists (nothing sent, or already settled). */
  const releaseSuperseded = async (
    owner: OperationClaim,
    saved: ArrivalRecord,
    handoff: SignedOperation,
  ) => {
    const receipt = await readHandoffReceipt(owner, saved, handoff);
    if (receipt && !["dispatched", "recovery-approved"].includes(receipt.state))
      return null;
    if (!(await isHandoffSuperseded(client, saved.did, handoff)))
      return receipt;
    await transact(async () => {
      const current = await read(saved.operationId, saved.userId);
      await arrivals.releaseUnpublishedHandoff(owner, current.arrival.version, {
        operationId: saved.operationId,
        did: saved.did,
        cid: handoff.cid,
        target: client.url,
      });
      const reservation = await placement.read(owner);
      if (reservation) await placement.releaseUnused(owner, reservation.id);
      await ownership.checkpoint("handoff-superseded", null, false);
    });
    throw sourceIdentityChanged();
  };
  const sendHandoff = async (
    saved: ArrivalRecord,
    handoff: SignedOperation,
    current: HandoffObservation,
  ) => {
    if (current.canonical) return null;
    if (current.diverged)
      throw new DomainError(
        "OperationRecoveryRequired",
        409,
        "Canonical identity changed before handoff dispatch",
      );
    await client.sendOperation(
      saved.did,
      handoff.operation as unknown as plc.Operation,
    );
    return null;
  };
  const dispatchHandoff = async (
    owner: OperationClaim,
    saved: ArrivalRecord,
    handoff: SignedOperation,
    before: HandoffObservation,
    observe: () => Promise<HandoffObservation>,
  ) => {
    const registryReservation = saved.staged
      ? undefined
      : await placement.read(owner);
    if (!saved.staged && !registryReservation)
      throw new DomainError(
        "OperationRecoveryRequired",
        409,
        "The saved destination reservation is unavailable",
      );
    const destinationAuthorization = authorizeDestinationAttempt?.(saved);
    await ownership.dispatch(
      {
        step: saved.staged ? "incoming-cutover" : "incoming-handoff",
        target: client.url,
        method: incomingHandoffMethod,
        intent: { did: saved.did, cid: handoff.cid },
        ...(destinationAuthorization
          ? { authorizeAttempt: destinationAuthorization }
          : {}),
        ...(validateDestination
          ? { beforeFirst: () => validateDestination(saved) }
          : {}),
        ...(registryReservation
          ? {
              authorizeFirst: (
                claim: OperationClaim,
                input: import("../../database/operation-ownership.port.js").ExternalAttemptInput,
              ) =>
                placement.beginSourceHandoff(
                  claim,
                  registryReservation.id,
                  input,
                ),
            }
          : {}),
      },
      {
        send: async () =>
          sendHandoff(saved, handoff, saved.staged ? await observe() : before),
        project: () => null,
        resume: (value) => {
          if (value !== null)
            throw new DomainError(
              "OperationConflict",
              409,
              "Invalid handoff receipt",
            );
          return null;
        },
        observe: async () => replayObservation(await observe()),
      },
    );
  };
  const dispatchSaved = async (
    owner: OperationClaim,
    aggregate: ArrivalAggregate,
  ) => {
    const { saved, handoff } = savedHandoff(aggregate);
    const observe = () =>
      observeIncomingHandoff(
        client,
        saved.did,
        handoff.cid,
        saved.sourcePlcHead,
      );
    // Observed before the dispatch marker is written: a directory outage or a
    // head race here leaves no marker, so the exact request is simply retried.
    const before = await observe();
    const adopted = await adoptCanonicalBeforeDispatch(
      owner,
      saved,
      handoff,
      before,
    );
    if (adopted) return adopted;
    if (
      !saved.staged &&
      before.diverged &&
      aggregate.progress.canonicalHandoffCid === null
    ) {
      // Nothing was sent and none of it can be released: do not write a
      // dispatch receipt for a request that will not be sent.
      if (!(await releaseSuperseded(owner, saved, handoff)))
        throw new DomainError(
          "OperationRecoveryRequired",
          409,
          "Canonical identity changed before handoff dispatch",
        );
    }
    await assertStagedSourceReady(saved, before);
    await dispatchHandoff(owner, saved, handoff, before, observe);
    const observed = await observe();
    if (!observed.canonical)
      return {
        state: observed.diverged
          ? ("diverged" as const)
          : ("uncertain" as const),
        cid: handoff.cid,
      };
    const current = await read(saved.operationId, saved.userId);
    if (!saved.staged)
      await arrivals.recordCanonicalHandoff(owner, current.arrival.version, {
        operationId: saved.operationId,
        did: saved.did,
        cid: handoff.cid,
      });
    return { state: "published" as const, cid: handoff.cid };
  };
  const continueReplay = (
    input: { operationId: string; userId: string; method: IncomingMethod },
    digest: string,
  ) => {
    return underOwner(
      input.operationId,
      input.userId,
      async (owner, locked) => {
        const accepted = acceptedReplay(locked, input.method, digest);
        if (input.method === incomingCreationMethod) {
          if (provision) return provision(owner, locked);
          return {
            operationId: locked.arrival.operationId,
            did: accepted.did,
            requestDigest: accepted.requestDigest,
            generation: accepted.generation,
          };
        }
        return dispatchSaved(owner, locked);
      },
    );
  };
  const reconcileCreation = async (
    input: { operationId: string; userId: string },
    aggregate: ArrivalAggregate,
  ) => {
    const move = aggregate.signedOperations.find(
      (item) => item.kind === "destination-move",
    );
    if (
      !aggregate.arrival.staged &&
      aggregate.progress.canonicalHandoffCid === null &&
      !move
    ) {
      const result = await api.continueHandoff(input);
      if (result.state === "diverged")
        throw new DomainError(
          "OperationRecoveryRequired",
          409,
          "Canonical identity changed before handoff dispatch",
        );
      if (result.state === "uncertain")
        return { state: "pending" as const, operationId: input.operationId };
    }
    return api.continueCreation(input);
  };
  const api = {
    async admit(input: {
      operationId: string;
      userId: string;
      method: IncomingMethod;
      body: unknown;
      presentation: unknown;
      arrivalCode: string;
    }) {
      // Selection, the code check and source verification run before any
      // lease, so a code holder without authority over the DID never touches
      // the DID's claim.
      const aggregate = await read(input.operationId, input.userId);
      const saved = aggregate.arrival;
      // Before any request comparison or credential work, so a superseded,
      // garbage or expired code fails identically whether or not an admission
      // exists for the body. This read neither consumes the code nor advances
      // the saved version. An expired unclaimed preparation is deleted here.
      const current =
        typeof input.arrivalCode === "string"
          ? await arrivals.consumeArrivalCode({
              codeHash: arrivalCodeHash(input.arrivalCode),
              did: saved.did,
              method: input.method,
            })
          : null;
      if (current?.operationId !== saved.operationId)
        throw new HttpError(
          409,
          "ArrivalExpired",
          "This arrival code is no longer valid",
        );
      const recorded = aggregate.admissions.find(
        (item) => item.method === input.method,
      );
      // An accepted admission is compared under the code generation it was
      // recorded with, so exact replay survives a renewal while any other body
      // for that method conflicts.
      const parsed = parseArrivalRequest(
        recorded ? { ...saved, generation: recorded.generation } : saved,
        input.method,
        input.body,
        digestKey,
      );
      if (recorded && recorded.requestDigest !== parsed.requestDigest)
        throw new DomainError(
          "OperationConflict",
          409,
          "This request was already admitted; resume the saved arrival instead of resubmitting",
        );
      // An exact replay of an accepted admission needs no source credential:
      // after the identity moves the source key no longer verifies. It resumes
      // the saved continuation under the recorded claim instead of admitting
      // again. Every new admission is fully verified below.
      if (recorded) return continueReplay(input, parsed.requestDigest);
      const authorization = await verify({
        presentation: input.presentation,
        method: input.method,
        operationId: saved.operationId,
        requestDigest: parsed.requestDigest,
        expectedDid: saved.did,
      });
      const proof = {
        codeHash: arrivalCodeHash(input.arrivalCode),
        codeGeneration: saved.codeGeneration,
      };
      if (
        saved.staged &&
        input.method === incomingCreationMethod &&
        saved.claimOperationId === null
      ) {
        assertStagingEnabled(saved);
        const observed = await readIncomingObservation(client, saved.did);
        if (observed.sourcePlcHead !== saved.sourcePlcHead)
          throw new DomainError(
            "IdentityConflict",
            409,
            "The prepared source identity has changed",
          );
        return ownership.run(
          `arrival:${saved.did}`,
          arrivalClaimInput(saved),
          async () => {
            const owner = ownership.currentClaim;
            if (!owner)
              throw new DomainError(
                "OperationLeaseLost",
                409,
                "Arrival owner unavailable",
              );
            await transact(async () => {
              await reserveOffer(owner, saved);
              await arrivals.claimArrival(owner, saved.version, {
                operationId: saved.operationId,
                did: saved.did,
              });
              const claimed = await read(saved.operationId, saved.userId);
              await admitCreation(owner, claimed.arrival.version, {
                ownerUserId: saved.userId,
                facts: authorization.replayFacts,
                proof,
                inviteCode: parsed.inviteCode,
                recoveryKey: parsed.recoveryKey,
              });
              await ownership.checkpoint("arrival-claimed", {
                operationId: saved.operationId,
                did: saved.did,
                pdsId: saved.pdsId,
              });
            });
            return {
              state: "admitted" as const,
              operationId: saved.operationId,
            };
          },
        );
      }
      if (input.method === incomingCreationMethod) {
        // Legacy creation never takes the claim: it needs an admitted handoff.
        if (saved.claimOperationId === null)
          throw new DomainError(
            "OperationRecoveryRequired",
            409,
            "Creation requires the admitted handoff of this arrival",
          );
        return underOwner(
          input.operationId,
          input.userId,
          async (owner, locked) => {
            await transact(async () => {
              await admitCreation(owner, locked.arrival.version, {
                ownerUserId: input.userId,
                facts: authorization.replayFacts,
                proof,
                inviteCode: parsed.inviteCode,
                recoveryKey: parsed.recoveryKey,
              });
            });
            return {
              state: "admitted" as const,
              operationId: saved.operationId,
            };
          },
        );
      }
      if (saved.staged) {
        return underOwner(
          saved.operationId,
          saved.userId,
          async (owner, locked) => {
            if (!locked.arrival.signingKey || locked.progress.boundAt === null)
              throw new DomainError(
                "OperationConflict",
                409,
                "A bound, staged destination is required",
              );
            const kemKey = await installedKemKey(locked.arrival);
            const signed = await validateStagedMove({
              predecessor: saved.sourcePredecessor,
              operation: parsed.operation,
              endpoint: saved.plcEndpoint ?? saved.endpoint,
              handle: saved.handle,
              repositoryKey: locked.arrival.signingKey,
              kemKey,
              rotationKeys: destinationRotationKeys(locked.arrival),
            });
            if (
              (await readIncomingObservation(client, saved.did))
                .sourcePlcHead !== saved.sourcePlcHead
            )
              throw new DomainError(
                "IdentityConflict",
                409,
                "The prepared source identity has changed",
              );
            await checkStagedReadiness(locked.arrival);
            const repositoryKey = locked.arrival.signingKey;
            await transact(async () => {
              await arrivals.recordArrivalReplay(
                owner,
                locked.arrival.version,
                authorization.replayFacts,
                proof,
              );
              await arrivals.recordSignedOperation(
                owner,
                (await read(saved.operationId, saved.userId)).arrival.version,
                {
                  kind: "destination-move",
                  operationId: saved.operationId,
                  did: saved.did,
                  repositoryKey,
                  ...(kemKey === undefined ? {} : { kemKey }),
                  operation: { ...signed },
                  cid: String(await cidForCbor(signed)),
                },
              );
            });
            return dispatchSaved(
              owner,
              await read(saved.operationId, saved.userId),
            );
          },
        );
      }
      // Crypto and directory work finish before the claim's transaction.
      const signed = await validateIncomingHandoff({
        operation: parsed.operation,
        expectedPredecessor: saved.sourcePredecessor,
        approvedRotationKeys: saved.approvedRotationKeys,
        source: saved.source,
      });
      const cid = String(await cidForCbor(signed));
      // Read before the claim and outside any transaction: a superseded handoff
      // holds nothing, so the user can prepare again.
      const observed = await observeIncomingHandoff(
        client,
        saved.did,
        cid,
        saved.sourcePlcHead,
      );
      if (observed.diverged) throw sourceIdentityChanged();
      return ownership.run(
        `arrival:${saved.did}`,
        arrivalClaimInput(saved),
        async () => {
          const owner = ownership.currentClaim;
          if (!owner)
            throw new DomainError(
              "OperationLeaseLost",
              409,
              "Arrival owner unavailable",
            );
          // The claim, the replay binding, the signed handoff and the pending
          // checkpoint commit together: a failure leaves the DID unclaimed.
          await transact(async () => {
            const fresh = (await read(input.operationId, input.userId)).arrival;
            await reserveOffer(owner, fresh);
            await arrivals.claimArrival(owner, fresh.version, {
              operationId: saved.operationId,
              did: saved.did,
            });
            const claimed = (await read(input.operationId, input.userId))
              .arrival;
            await arrivals.recordArrivalReplay(
              owner,
              claimed.version,
              authorization.replayFacts,
              proof,
            );
            const current = (await read(input.operationId, input.userId))
              .arrival;
            await arrivals.recordSignedOperation(owner, current.version, {
              kind: "handoff",
              operationId: saved.operationId,
              did: saved.did,
              operation: signed as unknown as Record<string, unknown>,
              cid,
            });
            await ownership.checkpoint("arrival-claimed", {
              operationId: saved.operationId,
              did: saved.did,
              pdsId: saved.pdsId,
            });
          });
          return dispatchSaved(
            owner,
            await read(input.operationId, input.userId),
          );
        },
      );
    },
    /** Composition continues provisioning from accepted identity without source
     * credentials; admission-only consumers retain the saved facts. */
    continueCreation(input: { operationId: string; userId: string }) {
      return underOwner(
        input.operationId,
        input.userId,
        async (owner, aggregate) => {
          const accepted = aggregate.admissions.find(
            (item) => item.method === incomingCreationMethod,
          );
          if (
            !accepted ||
            accepted.userId !== aggregate.arrival.userId ||
            accepted.did !== aggregate.arrival.did ||
            !isRecordedAdmissionGeneration(
              accepted.generation,
              aggregate.arrival.generation,
            )
          )
            throw new DomainError(
              "AccountMismatch",
              403,
              "An accepted saved creation is required",
            );
          if (provision) return provision(owner, aggregate);
          return {
            operationId: aggregate.arrival.operationId,
            did: accepted.did,
            requestDigest: accepted.requestDigest,
            generation: accepted.generation,
          };
        },
      );
    },
    /** Trusted saved-user recovery only; deliberately no public route or new JWT. */
    continueHandoff(input: { operationId: string; userId: string }) {
      return underOwner(input.operationId, input.userId, dispatchSaved);
    },
    /** Recovery selects the continuation from durable admission, never from the
     * preparation response or a fresh source credential. */
    async reconcile(input: { operationId: string; userId: string }) {
      const { operationId, userId } = input;
      const aggregate = await read(operationId, userId);
      // An unclaimed preparation has no admitted obligation to continue.
      if (aggregate.arrival.claimOperationId === null)
        return { state: "pending" as const, operationId };
      if (
        aggregate.arrival.staged &&
        aggregate.admissions.some(
          (item) => item.method === incomingHandoffMethod,
        )
      )
        return api.continueHandoff(input);
      if (
        aggregate.admissions.some(
          (item) => item.method === incomingCreationMethod,
        )
      ) {
        return reconcileCreation(input, aggregate);
      }
      if (
        aggregate.admissions.some(
          (item) => item.method === incomingHandoffMethod,
        )
      )
        await api.continueHandoff(input);
      // Creation admission cannot be invented here.
      return { state: "pending" as const, operationId };
    },
  };
  return api;
}

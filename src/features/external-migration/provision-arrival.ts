import { cidForCbor } from "@atproto/common";
import { DomainError } from "../../accounts/errors.js";
import type { ArrivalTransactor } from "../../database/migration-journal.port.js";
import type { ArrivalRecord } from "./arrival-types.js";
import type { OperationClaim } from "../../database/operation-ownership.port.js";
import { incomingCreationMethod } from "./incoming-authorization.js";
import {
  requestDigest,
  kemKeyResult,
  signingKeyResult,
} from "../../accounts/operation-ownership.js";
import type { OperationOwnership } from "../../accounts/operation-ownership.js";
import type { OperationOwnershipStore } from "../../database/operation-ownership.port.js";
import {
  destinationRotationKeys,
  isRecordedAdmissionGeneration,
  type ArrivalAggregate,
} from "./arrival-types.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";
import * as Plc from "@did-plc/lib";
import { validateIncomingHandoff } from "../../plc/policy.js";
import { readIncomingObservation } from "../../plc/incoming-observation.js";

/** Stable recovery: the destination stays pending for the exact accepted retry or
 * an operator-reconciled attempt, never a fresh remote write. */
const pending = (message: string): never => {
  throw new DomainError("OperationRecoveryRequired", 409, message);
};

const conflict = (message: string): never => {
  throw new DomainError("OperationConflict", 409, message);
};

/** For internal composition: saved creation admission is the authority for every
 * continuation. Network work never runs inside an arrival transaction. */
/** How an observation relates to a destination effect that may have been sent:
 * applied, certainly not applied (so a resend is safe), or neither. */
type EffectState = "applied" | "unapplied" | "diverged";

type ProvisionBackend = {
  inspect(): Promise<{
    did: string;
    handle: string;
    deactivated: boolean;
  } | null>;
  create(operation?: Record<string, unknown>): Promise<unknown>;
  assertStagingEnabled(): void;
  validate?(): Promise<void>;
  authorizeAttempt?: Parameters<
    OperationOwnership["dispatch"]
  >[0]["authorizeAttempt"];
  installedSigningKey(): Promise<string>;
  installedKeys?(): Promise<{
    signingKey: string;
    kemKey: string | undefined;
  }>;
  checkAccountStatus?(): Promise<{ activated: boolean; validDid: boolean }>;
  updateHandle?(handle: string): Promise<void>;
  pause(): Promise<void>;
  reserveSigningKey(): Promise<string>;
  /** The destination's reserved KEM key; undefined when it holds none. */
  reserveKemKey(): Promise<string | undefined>;
};

const adoptedKeysResult = {
  project(value: unknown): { signingKey: string; kemKey: string | null } {
    const { signingKey } = signingKeyResult.project(value);
    const { kemKey } = kemKeyResult.project(value);
    return { signingKey, kemKey };
  },
  resume(value: unknown): { signingKey: string; kemKey: string | null } {
    return this.project(value);
  },
};

async function readRetainedDestination(
  target: ProvisionBackend,
  saved: ArrivalRecord,
): Promise<{ handle: string; signingKey: string; kemKey: string | undefined }> {
  if (!target.checkAccountStatus || !target.installedKeys)
    return pending("Retained destination inspection is unavailable");
  const observed = await target.inspect();
  if (!observed || observed.did !== saved.did)
    return pending(
      "The destination account identity differs from the saved arrival",
    );
  if (!observed.deactivated)
    return pending("The retained destination account is not deactivated");
  const status = await target.checkAccountStatus();
  if (status.activated !== false)
    return pending("The retained destination account is not deactivated");
  const keys = await target.installedKeys();
  return {
    handle: observed.handle,
    signingKey: keys.signingKey,
    kemKey: keys.kemKey,
  };
}

async function observeReusedDestination(
  client: Plc.Client,
  target: ProvisionBackend,
  saved: ArrivalRecord,
  creationHead: string,
): Promise<EffectState> {
  if (
    (await readIncomingObservation(client, saved.did)).sourcePlcHead !==
    creationHead
  )
    return "diverged";
  if (!target.checkAccountStatus || !target.installedKeys) return "diverged";
  const observed = await target.inspect();
  if (!observed || observed.did !== saved.did || !observed.deactivated)
    return "diverged";
  const [status, keys] = await Promise.all([
    target.checkAccountStatus(),
    target.installedKeys(),
  ]);
  if (
    status.activated !== false ||
    keys.signingKey !== saved.signingKey ||
    (keys.kemKey ?? undefined) !== saved.kemKey
  )
    return "diverged";
  return observed.handle === saved.handle ? "applied" : "unapplied";
}

export function createDurableArrivalProvisioning({
  arrivals,
  ownership,
  receipts,
  client,
  signer,
  backend,
  bindPending,
  placement,
  readAccount,
}: {
  arrivals: ArrivalTransactor;
  ownership: OperationOwnership;
  receipts: Pick<OperationOwnershipStore, "readExternal">;
  client: Plc.Client;
  signer: Secp256k1MigrationPlcSigner;
  backend: (saved: ArrivalRecord) => ProvisionBackend;
  bindPending: ArrivalTransactor["bindProvisionedArrival"];
  readAccount?: (
    did: string,
  ) => Promise<{ status: string; pdsId: string } | null>;
  placement: {
    read(
      owner: OperationClaim,
    ): Promise<
      | { id: string; host_id: string; revision: number; public_target: string }
      | undefined
    >;
    beginFirstDispatch(
      owner: OperationClaim,
      reservationId: string,
      input: import("../../database/operation-ownership.port.js").ExternalAttemptInput,
    ): Promise<
      | {
          kind: "dispatched";
          attempt: import("../../database/operation-ownership.port.js").ExternalAttempt;
        }
      | {
          kind: "existing";
          attempt: import("../../database/operation-ownership.port.js").ExternalAttempt;
        }
      | { kind: "refused" }
      | { kind: "prior-dispatch" }
    >;
  };
}) {
  return async (owner: OperationClaim, initial: ArrivalAggregate) => {
    let saved = initial.arrival;
    const read = async () => {
      const value = await arrivals.readArrivalAggregate(
        saved.operationId,
        saved.userId,
      );
      if (!value)
        throw new DomainError("AccountNotFound", 404, "Arrival not found");
      return value;
    };
    const accepted = initial.admissions.find(
      (item) => item.method === incomingCreationMethod,
    );
    if (
      !accepted ||
      accepted.userId !== saved.userId ||
      accepted.did !== saved.did ||
      !isRecordedAdmissionGeneration(accepted.generation, saved.generation)
    )
      throw new DomainError(
        "AccountMismatch",
        403,
        "An accepted saved creation is required",
      );
    if (initial.progress.boundAt !== null)
      return {
        state: "pending" as const,
        operationId: saved.operationId,
        version: saved.version,
      };
    const handoff = initial.signedOperations.find(
      (item) => item.kind === "handoff",
    );
    if (initial.reservation?.uncertainReason)
      return pending("The reserved key requires recovery");
    if (!saved.staged) {
      if (!handoff) return pending("The saved handoff is required");
      await validateIncomingHandoff({
        operation: handoff.operation,
        expectedPredecessor: saved.sourcePredecessor,
        approvedRotationKeys: saved.approvedRotationKeys,
        source: saved.source,
      });
      if (String(await cidForCbor(handoff.operation)) !== handoff.cid)
        return conflict("The saved handoff CID differs from its signed bytes");
    }
    const creationHead = saved.staged ? saved.sourcePlcHead : handoff!.cid;
    let move = initial.signedOperations.find(
      (item) => item.kind === "destination-move",
    );
    const directory = await readIncomingObservation(client, saved.did);
    if (
      directory.sourcePlcHead !== creationHead &&
      directory.sourcePlcHead !== move?.cid
    )
      return pending(
        "Canonical identity is neither the saved handoff nor the exact saved move",
      );
    const target = backend(saved);
    const prepareAllocation = async () => {
      if (saved.staged) target.assertStagingEnabled();
      // The key is reserved only now, under the claim, once the handoff is
      // canonical: a lost response is an operator-recoverable dispatch.
      if (move || directory.sourcePlcHead !== creationHead)
        return pending("A reserved repository key is required");
      // The durable intent precedes the remote call and is recorded once: a
      // retry of an unresolved reservation changes nothing before recovery.
      if (!initial.reservation) {
        const intent = await arrivals.recordAllocationIntent(
          owner,
          saved.version,
          {
            operationId: saved.operationId,
            did: saved.did,
            pdsId: saved.pdsId,
            endpoint: saved.endpoint,
          },
        );
        if (intent.kind === "reconciliation-required")
          return pending("The saved arrival allocation is uncertain");
      }
      const registryReservation = await placement.read(owner);
      if (
        registryReservation?.host_id !== saved.pdsId ||
        registryReservation.revision !== saved.pdsRevision ||
        registryReservation.public_target !== saved.endpoint
      )
        return pending("The saved destination reservation is unavailable");
      return registryReservation;
    };
    const recordDestinationKey = async (input: {
      signingKey: string;
      kemKey?: string;
      reusedDestination?: boolean;
    }) => {
      const result = await arrivals.recordReservationResult(
        owner,
        (await read()).arrival.version,
        {
          operationId: saved.operationId,
          did: saved.did,
          pdsId: saved.pdsId,
          endpoint: saved.endpoint,
          signingKey: input.signingKey,
          ...(input.kemKey ? { kemKey: input.kemKey } : {}),
          ...(input.reusedDestination ? { reusedDestination: true } : {}),
        },
      );
      if (result.kind === "reconciliation-required")
        return pending("The reserved key requires recovery");
      saved = (await read()).arrival;
      if (!saved.signingKey)
        return pending("The reserved repository key is not durable");
    };
    const adoptRetainedDestination = async () => {
      const registryReservation = await prepareAllocation();
      const validate = target.validate;
      const adopted = await ownership.dispatch(
        {
          step: "incoming-reservation",
          target: saved.endpoint,
          method: "com.atproto.identity.getRecommendedDidCredentials",
          intent: {
            did: saved.did,
            pdsId: saved.pdsId,
            reuseRetainedActor: true,
          },
          ...(target.authorizeAttempt
            ? { authorizeAttempt: target.authorizeAttempt }
            : {}),
          ...(validate ? { beforeFirst: () => validate() } : {}),
          authorizeFirst: (
            claim: OperationClaim,
            descriptor: import("../../database/operation-ownership.port.js").ExternalAttemptInput,
          ) =>
            placement.beginFirstDispatch(
              claim,
              registryReservation.id,
              descriptor,
            ),
        },
        {
          send: async () => {
            const retained = await readRetainedDestination(target, saved);
            return {
              signingKey: retained.signingKey,
              kemKey: retained.kemKey ?? null,
            };
          },
          project: (value) => adoptedKeysResult.project(value),
          resume: (value) => adoptedKeysResult.resume(value),
          observe: async () => ({ state: "replay-safe" as const }),
        },
      );
      await recordDestinationKey({
        signingKey: adopted.signingKey,
        ...(adopted.kemKey ? { kemKey: adopted.kemKey } : {}),
        reusedDestination: true,
      });
    };
    const reserveFreshDestination = async () => {
      const registryReservation = await prepareAllocation();
      const validate = target.validate;
      const reserved = await ownership.dispatch(
        {
          step: "incoming-reservation",
          target: saved.endpoint,
          method: "com.atproto.server.reserveSigningKey",
          intent: { did: saved.did, pdsId: saved.pdsId },
          ...(target.authorizeAttempt
            ? { authorizeAttempt: target.authorizeAttempt }
            : {}),
          ...(validate ? { beforeFirst: () => validate() } : {}),
          authorizeFirst: (
            claim: OperationClaim,
            descriptor: import("../../database/operation-ownership.port.js").ExternalAttemptInput,
          ) =>
            placement.beginFirstDispatch(
              claim,
              registryReservation.id,
              descriptor,
            ),
        },
        {
          send: async () => ({ signingKey: await target.reserveSigningKey() }),
          project: (value) => signingKeyResult.project(value),
          resume: (value) => signingKeyResult.resume(value),
          observe: async () => ({ state: "replay-safe" as const }),
        },
      );
      // A non-staged creation names the reserved KEM key in the saved move. A
      // staged account is created without a move, so its own key is read later.
      const reservedKem = saved.staged
        ? null
        : await ownership.dispatch(
            {
              step: "incoming-kem-reservation",
              target: saved.endpoint,
              method: "com.atproto.server.reserveKemKey",
              intent: { did: saved.did, pdsId: saved.pdsId },
              ...(target.authorizeAttempt
                ? { authorizeAttempt: target.authorizeAttempt }
                : {}),
            },
            {
              send: async () => ({
                kemKey: (await target.reserveKemKey()) ?? null,
              }),
              project: (value) => kemKeyResult.project(value),
              resume: (value) => kemKeyResult.resume(value),
              observe: async () => ({ state: "replay-safe" as const }),
            },
          );
      await recordDestinationKey({
        signingKey: reserved.signingKey,
        ...(reservedKem?.kemKey ? { kemKey: reservedKem.kemKey } : {}),
      });
    };
    if (!saved.signingKey) {
      const existingAccount = readAccount ? await readAccount(saved.did) : null;
      const sameHostDeparted =
        saved.staged &&
        existingAccount?.status === "departed" &&
        existingAccount.pdsId === saved.pdsId;
      const retainedActor = sameHostDeparted ? await target.inspect() : null;
      if (retainedActor) await adoptRetainedDestination();
      else await reserveFreshDestination();
    }
    const signingKey = saved.signingKey;
    if (!signingKey)
      return pending("The reserved repository key is not durable");
    const inspect = async () => {
      const account = await target.inspect();
      if (
        account &&
        (account.did !== saved.did || account.handle !== saved.handle)
      )
        return pending(
          "The destination account identity differs from the saved arrival",
        );
      return account;
    };
    let account = saved.staged?.reusedDestination ? null : await inspect();
    let effectCid = saved.staged?.creationPlcHead ?? creationHead;
    // dispatch owns isolation/drain approval. Association runs before the remote
    // send; after observed recovery the same generic acknowledged receipt settles.
    // `observe` must report "unapplied" only when the effect certainly did not
    // happen, which is what lets an operator's retry-if-safe resend it.
    const dispatch = async (
      step: "incoming-creation" | "incoming-reuse-handle" | "incoming-pause",
      method: string,
      send: () => Promise<void>,
      observe: () => Promise<EffectState>,
    ) => {
      const intent = { did: saved.did, cid: effectCid, step };
      const descriptor = {
        step,
        target: saved.endpoint,
        method,
        intentDigest: requestDigest(intent),
      };
      const associate = async () => {
        const receipt = await receipts.readExternal(owner, descriptor);
        if (!receipt)
          return pending("The generic external receipt is unavailable");
        const current = await read();
        await arrivals.associateArrivalAttempt(owner, current.arrival.version, {
          operationId: saved.operationId,
          did: saved.did,
          externalAttemptId: receipt.id,
          step,
        });
        return receipt;
      };
      await ownership.dispatch(
        {
          step,
          target: saved.endpoint,
          method,
          intent,
          ...(target.authorizeAttempt
            ? { authorizeAttempt: target.authorizeAttempt }
            : {}),
          ...(target.validate ? { beforeFirst: () => target.validate!() } : {}),
        },
        {
          send: async () => {
            await associate();
            await send();
            if ((await observe()) !== "applied")
              return pending(
                "The destination effect is not canonically observed",
              );
            return null;
          },
          project: () => null,
          resume: (value) => {
            if (value !== null)
              return conflict("Invalid saved destination receipt");
            return null;
          },
          observe: async () => {
            const state = await observe();
            return state === "applied"
              ? { state: "applied" as const, result: null }
              : { state };
          },
        },
      );
      if ((await observe()) !== "applied")
        return pending("The destination effect is not canonically observed");
      const receipt = await associate();
      // An approved retry replaces its receipt, so every association of this
      // step, including the superseded ones, settles with the applied effect.
      const associated = (await read()).attempts.filter(
        (item) => item.reason === `external:${step}`,
      );
      for (const item of [
        receipt.id,
        ...associated
          .map((attempt) => attempt.attemptId)
          .filter((id) => id !== receipt.id),
      ])
        await arrivals.settleArrivalAttempt(
          owner,
          (await read()).arrival.version,
          {
            operationId: saved.operationId,
            did: saved.did,
            externalAttemptId: item,
            step,
          },
        );
    };
    if (saved.staged?.reusedDestination) {
      const observeReuse = () =>
        observeReusedDestination(client, target, saved, creationHead);
      const retained = await readRetainedDestination(target, saved);
      if (
        retained.signingKey !== saved.signingKey ||
        retained.kemKey !== saved.kemKey
      )
        return pending(
          "The retained destination account no longer matches the adopted keys",
        );
      const unresolvedHandle = initial.attempts.some(
        (item) => item.reason === "external:incoming-reuse-handle",
      );
      if (retained.handle !== saved.handle || unresolvedHandle) {
        const updateHandle = target.updateHandle;
        if (!updateHandle)
          return pending("Retained destination handle update is unavailable");
        await dispatch(
          "incoming-reuse-handle",
          "com.atproto.admin.updateAccountHandle",
          async () => {
            const state = await observeReuse();
            if (state === "applied") return;
            if (state !== "unapplied")
              return pending(
                "The retained destination account is not ready for handle update",
              );
            await updateHandle(saved.handle);
          },
          observeReuse,
        );
      }
      if ((await observeReuse()) !== "applied")
        return pending(
          "The retained destination account is not ready for binding",
        );
    } else if (saved.staged) {
      if (!account) target.assertStagingEnabled();
      // An existing actor can only be reconciled against our earlier dispatch.
      const intent = {
        did: saved.did,
        cid: effectCid,
        step: "incoming-creation",
      };
      if (
        account &&
        !(await receipts.readExternal(owner, {
          step: "incoming-creation",
          target: saved.endpoint,
          method: incomingCreationMethod,
          intentDigest: requestDigest(intent),
        }))
      )
        return pending(
          "A destination account already exists without a creation receipt",
        );
      const observeStage = async (): Promise<EffectState> => {
        if (
          (await readIncomingObservation(client, saved.did)).sourcePlcHead !==
          creationHead
        )
          return "diverged";
        const observed = await inspect();
        if (!observed) return "unapplied";
        return observed.deactivated &&
          (await target.installedSigningKey()) === saved.signingKey
          ? "applied"
          : "diverged";
      };
      await dispatch(
        "incoming-creation",
        incomingCreationMethod,
        async () => {
          if ((await observeStage()) !== "unapplied")
            return pending(
              "Staging requires the unchanged source and an absent destination",
            );
          await target.create();
        },
        observeStage,
      );
    } else {
      if (account && directory.sourcePlcHead !== move?.cid)
        return pending(
          "Destination presence does not prove publication of the exact saved move",
        );
      if (!account && directory.sourcePlcHead === move?.cid)
        return pending(
          "The exact move is published without a backend; retain the reservation for recovery",
        );
      if (!move) {
        if (!handoff) return pending("A saved handoff is required");
        if (directory.sourcePlcHead !== creationHead)
          return pending("The canonical handoff is not current");
        await signer.signArrivalMove(
          {
            handoffOperation: handoff.operation,
            destination: {
              repositoryKey: signingKey,
              kemKey: saved.kemKey,
            },
            endpoint: saved.plcEndpoint ?? saved.endpoint,
            handle: saved.handle,
            rotationKeys: destinationRotationKeys(saved),
          },
          async (operation, _facts, cid) => {
            const current = await read();
            await arrivals.recordSignedOperation(
              owner,
              current.arrival.version,
              {
                kind: "destination-move",
                operationId: saved.operationId,
                did: saved.did,
                repositoryKey: signingKey,
                operation: operation as unknown as Record<string, unknown>,
                cid,
              },
            );
          },
        );
        move = (await read()).signedOperations.find(
          (item) => item.kind === "destination-move",
        );
      }
      if (!move) return pending("The exact signed move is not durable");
      const parsedMove = Plc.def.operation.parse(move.operation);
      if (
        String(await cidForCbor(move.operation)) !== move.cid ||
        parsedMove.prev !== creationHead ||
        parsedMove.verificationMethods.atproto !== saved.signingKey ||
        parsedMove.verificationMethods.atproto_kem !== saved.kemKey ||
        parsedMove.services.atproto_pds?.endpoint !==
          (saved.plcEndpoint ?? saved.endpoint) ||
        parsedMove.services.atproto_pds?.type !== "AtprotoPersonalDataServer" ||
        !parsedMove.alsoKnownAs.includes(`at://${saved.handle}`) ||
        JSON.stringify(parsedMove.rotationKeys) !==
          JSON.stringify(destinationRotationKeys(saved))
      )
        return conflict(
          "The saved destination move differs from the accepted arrival",
        );
      await Plc.assureValidSig([...saved.approvedRotationKeys], parsedMove);
      const savedMove = move;
      effectCid = move.cid;
      // Both independent public observations are required: actor presence alone
      // cannot establish that stock creation published our durable signed move.
      const creationApplied = async () => {
        const observed = await readIncomingObservation(client, saved.did);
        return (
          observed.sourcePlcHead === savedMove.cid && Boolean(await inspect())
        );
      };
      // An unresolved generic write must be reconciled even if its remote effect is
      // visible. Presence alone cannot bypass the operator isolation/drain gate.
      const unresolvedCreation = initial.attempts.some(
        (item) => item.reason === "external:incoming-creation",
      );
      if (
        !account ||
        unresolvedCreation ||
        initial.progress.provisionedAt === null
      ) {
        await dispatch(
          "incoming-creation",
          incomingCreationMethod,
          async () => {
            const before = await inspect();
            if (before) {
              if (!(await creationApplied()))
                return pending("The exact saved move is not canonical");
              return;
            }
            const head = await readIncomingObservation(client, saved.did);
            if (head.sourcePlcHead !== creationHead)
              return pending("Creation requires the exact canonical handoff");
            await target.create(savedMove.operation);
          },
          async () => {
            if (await creationApplied()) return "applied";
            // Only the saved handoff as head with no backend account proves that
            // creation did not take effect; anything else needs investigation.
            const head = await readIncomingObservation(client, saved.did);
            return head.sourcePlcHead === creationHead && !(await inspect())
              ? "unapplied"
              : "diverged";
          },
        );
        account = await inspect();
      }
      if (!account || !(await creationApplied()))
        return pending("Destination creation is unobserved");
      // Always visit the generic pause receipt, including a crash between its
      // dispatch marker and association. An already-paused backend sends no write.
      await dispatch(
        "incoming-pause",
        "com.atproto.admin.updateSubjectStatus",
        async () => {
          if (!(await creationApplied()))
            return pending("The exact saved move is not canonical");
          if (!(await inspect())?.deactivated) await target.pause();
        },
        async () => {
          if (!(await creationApplied())) return "diverged";
          // Pausing is idempotent: an active destination means the pause did not
          // take effect and may be sent again.
          return (await inspect())?.deactivated === true
            ? "applied"
            : "unapplied";
        },
      );
      if (!(await creationApplied()) || !(await inspect())?.deactivated)
        return pending("Destination deactivation is unobserved");
    }
    const result = await bindPending({
      owner,
      expectedVersion: (await read()).arrival.version,
      operationId: saved.operationId,
      did: saved.did,
      userId: saved.userId,
      email: saved.email,
      handle: saved.handle,
      pdsId: saved.pdsId,
      placement: { provisioned: true, deactivationObserved: true },
    });
    if (result.kind === "reconciliation-required")
      return pending("Pending binding requires recovery");
    return {
      state: "pending" as const,
      operationId: saved.operationId,
      version: result.version,
    };
  };
}

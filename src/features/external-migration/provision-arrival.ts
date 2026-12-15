import { cidForCbor } from "@atproto/common";
import { DomainError } from "../../accounts/errors.js";
import type { ArrivalTransactor } from "../../database/migration-journal.port.js";
import {
  destinationRotationKeys,
  isRecordedAdmissionGeneration,
  type ArrivalAggregate,
  type ArrivalRecord,
  type ArrivalSignedOperationRecord,
} from "./arrival-types.js";
import type {
  ExternalAttempt,
  ExternalAttemptInput,
  OperationClaim,
  OperationOwnershipStore,
} from "../../database/operation-ownership.port.js";
import { incomingCreationMethod } from "./incoming-authorization.js";
import {
  requestDigest,
  kemKeyResult,
  signingKeyResult,
} from "../../accounts/operation-ownership.js";
import type { OperationOwnership } from "../../accounts/operation-ownership.js";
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

type PlacementPort = {
  read(owner: OperationClaim): Promise<
    | {
        id: string;
        host_id: string;
        revision: number;
        public_target: string;
        state: string;
      }
    | undefined
  >;
  beginFirstDispatch(
    owner: OperationClaim,
    reservationId: string,
    input: ExternalAttemptInput,
  ): Promise<
    | { kind: "dispatched"; attempt: ExternalAttempt }
    | { kind: "existing"; attempt: ExternalAttempt }
    | { kind: "refused" }
    | { kind: "prior-dispatch" }
  >;
};

type ProvisionContext = {
  readonly arrivals: ArrivalTransactor;
  readonly ownership: OperationOwnership;
  readonly receipts: Pick<OperationOwnershipStore, "readExternal">;
  readonly client: Plc.Client;
  readonly signer: Secp256k1MigrationPlcSigner;
  readonly placement: PlacementPort;
  readonly owner: OperationClaim;
  readonly target: ProvisionBackend;
  readonly read: () => Promise<ArrivalAggregate>;
};

type DestinationStep =
  | "incoming-creation"
  | "incoming-reuse-handle"
  | "incoming-pause";

type InspectedAccount = Awaited<ReturnType<ProvisionBackend["inspect"]>>;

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
  if (observed?.did !== saved.did)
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
  if (observed?.did !== saved.did || !observed.deactivated) return "diverged";
  const [status, keys] = await Promise.all([
    target.checkAccountStatus(),
    target.installedKeys(),
  ]);
  if (
    status.activated !== false ||
    keys.signingKey !== saved.signingKey ||
    keys.kemKey !== saved.kemKey
  )
    return "diverged";
  // On stock @atproto/pds 0.6.0, admin.updateAccountHandle verifies that the
  // DID document already names the new handle. For a retained reused actor,
  // handle synchronization therefore runs after PLC cutover during activation.
  return "applied";
}

async function resolveCreationHead(
  saved: ArrivalRecord,
  handoff: ArrivalSignedOperationRecord | undefined,
): Promise<string> {
  if (saved.staged) return saved.sourcePlcHead;
  if (!handoff) return pending("The saved handoff is required");
  await validateIncomingHandoff({
    operation: handoff.operation,
    expectedPredecessor: saved.sourcePredecessor,
    approvedRotationKeys: saved.approvedRotationKeys,
    source: saved.source,
  });
  if (String(await cidForCbor(handoff.operation)) !== handoff.cid)
    return conflict("The saved handoff CID differs from its signed bytes");
  return handoff.cid;
}

async function inspectDestinationAccount(
  target: ProvisionBackend,
  saved: ArrivalRecord,
): Promise<InspectedAccount> {
  const account = await target.inspect();
  if (account && (account.did !== saved.did || account.handle !== saved.handle))
    return pending(
      "The destination account identity differs from the saved arrival",
    );
  return account;
}

async function prepareAllocation(
  ctx: ProvisionContext,
  initial: ArrivalAggregate,
  saved: ArrivalRecord,
  move: ArrivalSignedOperationRecord | undefined,
  directoryHead: string,
  creationHead: string,
) {
  if (saved.staged) ctx.target.assertStagingEnabled();
  // The key is reserved only now, under the claim, once the handoff is
  // canonical: a lost response is an operator-recoverable dispatch.
  if (move || directoryHead !== creationHead)
    return pending("A reserved repository key is required");
  // The durable intent precedes the remote call and is recorded once: a
  // retry of an unresolved reservation changes nothing before recovery.
  if (!initial.reservation) {
    const intent = await ctx.arrivals.recordAllocationIntent(
      ctx.owner,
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
  const registryReservation = await ctx.placement.read(ctx.owner);
  if (
    registryReservation?.host_id !== saved.pdsId ||
    registryReservation.revision !== saved.pdsRevision ||
    registryReservation.public_target !== saved.endpoint
  )
    return pending("The saved destination reservation is unavailable");
  return registryReservation;
}

/** This arrival's own staged creation receipt, whether or not it settled. */
function readStagedCreationReceipt(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  effectCid: string,
) {
  return ctx.receipts.readExternal(ctx.owner, {
    step: "incoming-creation",
    target: saved.endpoint,
    method: incomingCreationMethod,
    intentDigest: requestDigest({
      did: saved.did,
      cid: effectCid,
      step: "incoming-creation",
    }),
  });
}

async function recordDestinationKey(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  input: {
    signingKey: string;
    kemKey?: string;
    reusedDestination?: boolean;
  },
): Promise<ArrivalRecord> {
  const result = await ctx.arrivals.recordReservationResult(
    ctx.owner,
    (await ctx.read()).arrival.version,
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
    return pending("The saved repository key requires recovery");
  const updated = (await ctx.read()).arrival;
  if (!updated.signingKey)
    return pending("The saved repository key is not durable");
  return updated;
}

function dispatchReservation<T>(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  registryReservationId: string,
  spec: {
    method: string;
    intent: Record<string, unknown>;
    send: () => Promise<T>;
    project: (value: unknown) => T;
    resume: (value: unknown) => T;
  },
): Promise<T> {
  const validate = ctx.target.validate;
  return ctx.ownership.dispatch(
    {
      step: "incoming-reservation",
      target: saved.endpoint,
      method: spec.method,
      intent: spec.intent,
      ...(ctx.target.authorizeAttempt
        ? { authorizeAttempt: ctx.target.authorizeAttempt }
        : {}),
      ...(validate ? { beforeFirst: () => validate() } : {}),
      authorizeFirst: (
        claim: OperationClaim,
        descriptor: ExternalAttemptInput,
      ) =>
        ctx.placement.beginFirstDispatch(
          claim,
          registryReservationId,
          descriptor,
        ),
    },
    {
      send: spec.send,
      project: spec.project,
      resume: spec.resume,
      observe: () => Promise.resolve({ state: "replay-safe" as const }),
    },
  );
}

async function adoptRetainedDestination(
  ctx: ProvisionContext,
  initial: ArrivalAggregate,
  saved: ArrivalRecord,
  move: ArrivalSignedOperationRecord | undefined,
  directoryHead: string,
  creationHead: string,
): Promise<ArrivalRecord> {
  const registryReservation = await prepareAllocation(
    ctx,
    initial,
    saved,
    move,
    directoryHead,
    creationHead,
  );
  const adopted = await dispatchReservation(
    ctx,
    saved,
    registryReservation.id,
    {
      method: "com.atproto.identity.getRecommendedDidCredentials",
      intent: {
        did: saved.did,
        pdsId: saved.pdsId,
        reuseRetainedActor: true,
      },
      send: async () => {
        const retained = await readRetainedDestination(ctx.target, saved);
        return {
          signingKey: retained.signingKey,
          kemKey: retained.kemKey ?? null,
        };
      },
      project: (value) => adoptedKeysResult.project(value),
      resume: (value) => adoptedKeysResult.resume(value),
    },
  );
  return recordDestinationKey(ctx, saved, {
    signingKey: adopted.signingKey,
    ...(adopted.kemKey ? { kemKey: adopted.kemKey } : {}),
    reusedDestination: true,
  });
}

async function reserveFreshDestination(
  ctx: ProvisionContext,
  initial: ArrivalAggregate,
  saved: ArrivalRecord,
  move: ArrivalSignedOperationRecord | undefined,
  directoryHead: string,
  creationHead: string,
): Promise<ArrivalRecord> {
  const registryReservation = await prepareAllocation(
    ctx,
    initial,
    saved,
    move,
    directoryHead,
    creationHead,
  );
  const reserved = await dispatchReservation(
    ctx,
    saved,
    registryReservation.id,
    {
      method: "com.atproto.server.reserveSigningKey",
      intent: { did: saved.did, pdsId: saved.pdsId },
      send: async () => ({ signingKey: await ctx.target.reserveSigningKey() }),
      project: (value) => signingKeyResult.project(value),
      resume: (value) => signingKeyResult.resume(value),
    },
  );
  // The saved move names the reserved KEM key alongside the repository key.
  const reservedKem = await ctx.ownership.dispatch(
    {
      step: "incoming-kem-reservation",
      target: saved.endpoint,
      method: "com.atproto.server.reserveKemKey",
      intent: { did: saved.did, pdsId: saved.pdsId },
      ...(ctx.target.authorizeAttempt
        ? { authorizeAttempt: ctx.target.authorizeAttempt }
        : {}),
    },
    {
      send: async () => ({
        kemKey: (await ctx.target.reserveKemKey()) ?? null,
      }),
      project: (value) => kemKeyResult.project(value),
      resume: (value) => kemKeyResult.resume(value),
      observe: () => Promise.resolve({ state: "replay-safe" as const }),
    },
  );
  return recordDestinationKey(ctx, saved, {
    signingKey: reserved.signingKey,
    ...(reservedKem.kemKey ? { kemKey: reservedKem.kemKey } : {}),
  });
}

/** A staged return to the host the account departed from adopts the actor it
 * left there. An actor this arrival created itself is never adopted. */
async function isRetainedActorReturn(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  effectCid: string,
  readAccount?: (
    did: string,
  ) => Promise<{ status: string; pdsId: string } | null>,
): Promise<boolean> {
  if (!saved.staged || !readAccount) return false;
  const existingAccount = await readAccount(saved.did);
  if (
    existingAccount?.status !== "departed" ||
    existingAccount.pdsId !== saved.pdsId
  )
    return false;
  if (await readStagedCreationReceipt(ctx, saved, effectCid)) return false;
  return Boolean(await ctx.target.inspect());
}

/** A staged account is created without a PLC operation, so no key is reserved:
 * the destination installs its own repository key, recorded once creation is
 * observed. Until then the creation request is the arrival's first dispatch
 * and carries the placement fence. Returns the reservation to fence, or
 * undefined once creation was dispatched. */
async function prepareStagedCreation(
  ctx: ProvisionContext,
  initial: ArrivalAggregate,
  saved: ArrivalRecord,
  directoryHead: string,
  creationHead: string,
  effectCid: string,
): Promise<string | undefined> {
  if (await readStagedCreationReceipt(ctx, saved, effectCid)) return undefined;
  const registryReservation = await prepareAllocation(
    ctx,
    initial,
    saved,
    undefined,
    directoryHead,
    creationHead,
  );
  // A placement dispatched by anything but this creation (an interrupted key
  // reservation from an earlier release) needs operator reconciliation.
  if (registryReservation.state !== "reserved")
    return pending("The saved destination reservation was already dispatched");
  return registryReservation.id;
}

/** dispatch owns isolation/drain approval. Association runs before the remote
 * send; after observed recovery the same generic acknowledged receipt settles.
 * `observe` must report "unapplied" only when the effect certainly did not
 * happen, which is what lets an operator's retry-if-safe resend it. */
async function dispatchDestinationEffect(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  effectCid: string,
  step: DestinationStep,
  method: string,
  effect: {
    send: () => Promise<void>;
    observe: () => Promise<EffectState>;
    /** Set only when this effect is the arrival's first request to the host. */
    registryReservationId?: string | undefined;
  },
): Promise<void> {
  const { send, observe, registryReservationId } = effect;
  const intent = { did: saved.did, cid: effectCid, step };
  const descriptor = {
    step,
    target: saved.endpoint,
    method,
    intentDigest: requestDigest(intent),
  };
  const associate = async () => {
    const receipt = await ctx.receipts.readExternal(ctx.owner, descriptor);
    if (!receipt) return pending("The generic external receipt is unavailable");
    const current = await ctx.read();
    await ctx.arrivals.associateArrivalAttempt(
      ctx.owner,
      current.arrival.version,
      {
        operationId: saved.operationId,
        did: saved.did,
        externalAttemptId: receipt.id,
        step,
      },
    );
    return receipt;
  };
  const validate = ctx.target.validate;
  await ctx.ownership.dispatch(
    {
      step,
      target: saved.endpoint,
      method,
      intent,
      ...(ctx.target.authorizeAttempt
        ? { authorizeAttempt: ctx.target.authorizeAttempt }
        : {}),
      ...(validate ? { beforeFirst: () => validate() } : {}),
      // A fresh staged creation is the arrival's first request to the host.
      ...(registryReservationId
        ? {
            authorizeFirst: (
              claim: OperationClaim,
              descriptor: ExternalAttemptInput,
            ) =>
              ctx.placement.beginFirstDispatch(
                claim,
                registryReservationId,
                descriptor,
              ),
          }
        : {}),
    },
    {
      send: async () => {
        await associate();
        await send();
        if ((await observe()) !== "applied")
          return pending("The destination effect is not canonically observed");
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
  const associated = (await ctx.read()).attempts.filter(
    (item) => item.reason === `external:${step}`,
  );
  const attemptIds = [
    receipt.id,
    ...associated
      .map((attempt) => attempt.attemptId)
      .filter((id) => id !== receipt.id),
  ];
  const settleAttempts = async (index: number): Promise<void> => {
    const externalAttemptId = attemptIds[index];
    if (!externalAttemptId) return;
    await ctx.arrivals.settleArrivalAttempt(
      ctx.owner,
      (await ctx.read()).arrival.version,
      {
        operationId: saved.operationId,
        did: saved.did,
        externalAttemptId,
        step,
      },
    );
    await settleAttempts(index + 1);
  };
  await settleAttempts(0);
}

async function provisionReusedDestination(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  creationHead: string,
): Promise<void> {
  const observeReuse = () =>
    observeReusedDestination(ctx.client, ctx.target, saved, creationHead);
  const retained = await readRetainedDestination(ctx.target, saved);
  if (
    retained.signingKey !== saved.signingKey ||
    retained.kemKey !== saved.kemKey
  )
    return pending(
      "The retained destination account no longer matches the adopted keys",
    );
  if ((await observeReuse()) !== "applied")
    return pending("The retained destination account is not ready for binding");
}

/** Creates the deactivated staged account, then records the repository key the
 * destination installed. The key is compared with any saved one in storage,
 * which records a difference for recovery instead of accepting it. */
async function provisionStagedDestination(
  ctx: ProvisionContext,
  initial: ArrivalAggregate,
  saved: ArrivalRecord,
  creationHead: string,
  directoryHead: string,
  effectCid: string,
): Promise<ArrivalRecord> {
  const account = await inspectDestinationAccount(ctx.target, saved);
  const registryReservationId = saved.signingKey
    ? undefined
    : await prepareStagedCreation(
        ctx,
        initial,
        saved,
        directoryHead,
        creationHead,
        effectCid,
      );
  if (!account) ctx.target.assertStagingEnabled();
  // An existing actor can only be reconciled against our earlier dispatch.
  if (account && !(await readStagedCreationReceipt(ctx, saved, effectCid)))
    return pending(
      "A destination account already exists without a creation receipt",
    );
  const observeStage = async (): Promise<EffectState> => {
    if (
      (await readIncomingObservation(ctx.client, saved.did)).sourcePlcHead !==
      creationHead
    )
      return "diverged";
    const observed = await inspectDestinationAccount(ctx.target, saved);
    if (!observed) return "unapplied";
    return observed.deactivated &&
      (await readStagedCreationReceipt(ctx, saved, effectCid))
      ? "applied"
      : "diverged";
  };
  await dispatchDestinationEffect(
    ctx,
    saved,
    effectCid,
    "incoming-creation",
    incomingCreationMethod,
    {
      send: async () => {
        if ((await observeStage()) !== "unapplied")
          return pending(
            "Staging requires the unchanged source and an absent destination",
          );
        await ctx.target.create();
      },
      observe: observeStage,
      registryReservationId,
    },
  );
  return recordDestinationKey(ctx, saved, {
    signingKey: await ctx.target.installedSigningKey(),
  });
}

async function ensureSignedLegacyMove(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  signingKey: string,
  handoff: ArrivalSignedOperationRecord | undefined,
  existingMove: ArrivalSignedOperationRecord | undefined,
  creationHead: string,
  directoryHead: string,
): Promise<ArrivalSignedOperationRecord> {
  let move = existingMove;
  if (!move) {
    if (!handoff) return pending("A saved handoff is required");
    if (directoryHead !== creationHead)
      return pending("The canonical handoff is not current");
    await ctx.signer.signArrivalMove(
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
        const current = await ctx.read();
        await ctx.arrivals.recordSignedOperation(
          ctx.owner,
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
    move = (await ctx.read()).signedOperations.find(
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
  return move;
}

async function isLegacyCreationApplied(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  moveCid: string,
): Promise<boolean> {
  // Both independent public observations are required: actor presence alone
  // cannot establish that stock creation published our durable signed move.
  const observed = await readIncomingObservation(ctx.client, saved.did);
  return (
    observed.sourcePlcHead === moveCid &&
    Boolean(await inspectDestinationAccount(ctx.target, saved))
  );
}

async function dispatchLegacyCreation(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  savedMove: ArrivalSignedOperationRecord,
  creationHead: string,
): Promise<void> {
  await dispatchDestinationEffect(
    ctx,
    saved,
    savedMove.cid,
    "incoming-creation",
    incomingCreationMethod,
    {
      send: async () => {
        const before = await inspectDestinationAccount(ctx.target, saved);
        if (before) {
          if (!(await isLegacyCreationApplied(ctx, saved, savedMove.cid)))
            return pending("The exact saved move is not canonical");
          return;
        }
        const head = await readIncomingObservation(ctx.client, saved.did);
        if (head.sourcePlcHead !== creationHead)
          return pending("Creation requires the exact canonical handoff");
        await ctx.target.create(savedMove.operation);
      },
      observe: async () => {
        if (await isLegacyCreationApplied(ctx, saved, savedMove.cid))
          return "applied";
        // Only the saved handoff as head with no backend account proves that
        // creation did not take effect; anything else needs investigation.
        const head = await readIncomingObservation(ctx.client, saved.did);
        return head.sourcePlcHead === creationHead &&
          !(await inspectDestinationAccount(ctx.target, saved))
          ? "unapplied"
          : "diverged";
      },
    },
  );
}

async function dispatchLegacyPause(
  ctx: ProvisionContext,
  saved: ArrivalRecord,
  moveCid: string,
): Promise<void> {
  // Always visit the generic pause receipt, including a crash between its
  // dispatch marker and association. An already-paused backend sends no write.
  await dispatchDestinationEffect(
    ctx,
    saved,
    moveCid,
    "incoming-pause",
    "com.atproto.admin.updateSubjectStatus",
    {
      send: async () => {
        if (!(await isLegacyCreationApplied(ctx, saved, moveCid)))
          return pending("The exact saved move is not canonical");
        if (!(await inspectDestinationAccount(ctx.target, saved))?.deactivated)
          await ctx.target.pause();
      },
      observe: async () => {
        if (!(await isLegacyCreationApplied(ctx, saved, moveCid)))
          return "diverged";
        // Pausing is idempotent: an active destination means the pause did not
        // take effect and may be sent again.
        return (await inspectDestinationAccount(ctx.target, saved))
          ?.deactivated === true
          ? "applied"
          : "unapplied";
      },
    },
  );
}

type LegacyProvisionInput = {
  initial: ArrivalAggregate;
  saved: ArrivalRecord;
  signingKey: string;
  initialAccount: InspectedAccount;
  handoff: ArrivalSignedOperationRecord | undefined;
  existingMove: ArrivalSignedOperationRecord | undefined;
  creationHead: string;
  directoryHead: string;
};

async function provisionLegacyDestination(
  ctx: ProvisionContext,
  {
    initial,
    saved,
    signingKey,
    initialAccount,
    handoff,
    existingMove,
    creationHead,
    directoryHead,
  }: LegacyProvisionInput,
): Promise<void> {
  if (initialAccount && directoryHead !== existingMove?.cid)
    return pending(
      "Destination presence does not prove publication of the exact saved move",
    );
  if (!initialAccount && directoryHead === existingMove?.cid)
    return pending(
      "The exact move is published without a backend; retain the reservation for recovery",
    );
  const savedMove = await ensureSignedLegacyMove(
    ctx,
    saved,
    signingKey,
    handoff,
    existingMove,
    creationHead,
    directoryHead,
  );
  // An unresolved generic write must be reconciled even if its remote effect is
  // visible. Presence alone cannot bypass the operator isolation/drain gate.
  const unresolvedCreation = initial.attempts.some(
    (item) => item.reason === "external:incoming-creation",
  );
  let account = initialAccount;
  if (
    !account ||
    unresolvedCreation ||
    initial.progress.provisionedAt === null
  ) {
    await dispatchLegacyCreation(ctx, saved, savedMove, creationHead);
    account = await inspectDestinationAccount(ctx.target, saved);
  }
  if (!account || !(await isLegacyCreationApplied(ctx, saved, savedMove.cid)))
    return pending("Destination creation is unobserved");
  await dispatchLegacyPause(ctx, saved, savedMove.cid);
  if (
    !(await isLegacyCreationApplied(ctx, saved, savedMove.cid)) ||
    !(await inspectDestinationAccount(ctx.target, saved))?.deactivated
  )
    return pending("Destination deactivation is unobserved");
}

function assertAdmittedCreation(initial: ArrivalAggregate): void {
  const saved = initial.arrival;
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
}

type ProvisioningDeps = {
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
  placement: PlacementPort;
};

async function runArrivalProvisioning(
  deps: ProvisioningDeps,
  owner: OperationClaim,
  initial: ArrivalAggregate,
) {
  let saved = initial.arrival;
  assertAdmittedCreation(initial);
  if (initial.progress.boundAt !== null)
    return {
      state: "pending" as const,
      operationId: saved.operationId,
      version: saved.version,
    };
  if (initial.reservation?.uncertainReason)
    return pending("The reserved key requires recovery");
  const handoff = initial.signedOperations.find(
    (item) => item.kind === "handoff",
  );
  const creationHead = await resolveCreationHead(saved, handoff);
  const move = initial.signedOperations.find(
    (item) => item.kind === "destination-move",
  );
  const directory = await readIncomingObservation(deps.client, saved.did);
  if (
    directory.sourcePlcHead !== creationHead &&
    directory.sourcePlcHead !== move?.cid
  )
    return pending(
      "Canonical identity is neither the saved handoff nor the exact saved move",
    );
  const read = async () => {
    const value = await deps.arrivals.readArrivalAggregate(
      saved.operationId,
      saved.userId,
    );
    if (!value)
      throw new DomainError("AccountNotFound", 404, "Arrival not found");
    return value;
  };
  const ctx: ProvisionContext = {
    arrivals: deps.arrivals,
    ownership: deps.ownership,
    receipts: deps.receipts,
    client: deps.client,
    signer: deps.signer,
    placement: deps.placement,
    owner,
    target: deps.backend(saved),
    read,
  };
  const effectCid = saved.staged?.creationPlcHead ?? creationHead;
  if (
    !saved.signingKey &&
    (await isRetainedActorReturn(ctx, saved, effectCid, deps.readAccount))
  )
    saved = await adoptRetainedDestination(
      ctx,
      initial,
      saved,
      move,
      directory.sourcePlcHead,
      creationHead,
    );
  if (saved.staged?.reusedDestination)
    await provisionReusedDestination(ctx, saved, creationHead);
  else if (saved.staged)
    saved = await provisionStagedDestination(
      ctx,
      initial,
      saved,
      creationHead,
      directory.sourcePlcHead,
      effectCid,
    );
  else {
    if (!saved.signingKey)
      saved = await reserveFreshDestination(
        ctx,
        initial,
        saved,
        move,
        directory.sourcePlcHead,
        creationHead,
      );
    const signingKey = saved.signingKey;
    if (!signingKey)
      return pending("The reserved repository key is not durable");
    await provisionLegacyDestination(ctx, {
      initial,
      saved,
      signingKey,
      initialAccount: await inspectDestinationAccount(ctx.target, saved),
      handoff,
      existingMove: move,
      creationHead,
      directoryHead: directory.sourcePlcHead,
    });
  }
  const result = await deps.bindPending({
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
}

/** For internal composition: saved creation admission is the authority for every
 * continuation. Network work never runs inside an arrival transaction. */
export function createDurableArrivalProvisioning(deps: ProvisioningDeps) {
  return (owner: OperationClaim, initial: ArrivalAggregate) =>
    runArrivalProvisioning(deps, owner, initial);
}

import { createHash } from "node:crypto";
import type * as plc from "@did-plc/lib";
import { DomainError } from "../../accounts/errors.js";
import {
  requestDigest,
  type OperationOwnership,
} from "../../accounts/operation-ownership.js";
import type {
  BrowserAuthentication,
  BrowserRequest,
} from "../../authentication/port.js";
import type { AccountTransactor } from "../../database/accounts.port.js";
import type { ArrivalTransactor } from "../../database/migration-journal.port.js";
import type {
  OperationClaim,
  OperationOwnershipStore,
} from "../../database/operation-ownership.port.js";
import { HttpError } from "../../http/http-error.mjs";
import { PlcError } from "../../plc/errors.js";
import { readIncomingObservation } from "../../plc/incoming-observation.js";
import { assertActivationReady } from "./activation-checks.js";
import {
  createArrivalOwner,
  parseArrivalInput,
  recoveryRequired,
  versionConflict,
} from "./arrival-owner.js";
import {
  assertBoundPending,
  type AuthorizedArrivalAccess,
} from "./arrival-credentials.js";
import type { ArrivalAggregate } from "./arrival-types.js";
import { createFreshArrivalProof } from "./fresh-proof.js";

export interface ActivatedArrival {
  readonly state: "active";
  readonly operationId: string;
  readonly version: number;
}

const activationStep = "incoming-activation";
const activationMethod = "com.atproto.admin.updateSubjectStatus";

/** Who asked. Intent alone never authorizes: both kinds are re-derived from
 * saved state under the arrival's live ownership before anything is dispatched. */
type Intent =
  | {
      readonly kind: "saved-user";
      readonly userId: string;
      readonly operationId: string;
      readonly expectedVersion: number;
    }
  | {
      readonly kind: "credential";
      readonly access: AuthorizedArrivalAccess;
      readonly receiptHash: string;
      readonly expectedVersion: number | undefined;
    };

/** Only this operation's own journaled activation may remain unresolved. */
function hasUnresolvedForeignAttempt(aggregate: ArrivalAggregate): boolean {
  return Boolean(
    aggregate.reservation?.uncertainReason ||
    aggregate.attempts.some(
      (attempt) =>
        attempt.reason.startsWith("external:") &&
        attempt.reason !== `external:${activationStep}`,
    ),
  );
}

/** Observation failures are stable refusals, never raw transport errors. */
async function observeBackend<T>(
  read: () => Promise<T>,
  failure: () => DomainError,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw failure();
  }
}

/** The one guarded activation for every pending-arrival consumer. */
export function createArrivalActivation({
  arrivals,
  ownership,
  receipts,
  transact,
  plcClient,
  accounts,
  placement,
  backend,
  authorizeAccess,
  identifyConfirmation,
  assertCredentialLive,
  revokeFamilies,
  authentication,
  checkCsrf,
  loadBrowser,
  rateLimit,
  onArrivalActivated,
}: {
  arrivals: ArrivalTransactor;
  ownership: OperationOwnership;
  receipts: Pick<OperationOwnershipStore, "readExternal">;
  transact: <T>(work: () => Promise<T>) => Promise<T>;
  plcClient: plc.Client;
  accounts: Pick<AccountTransactor, "getByDid" | "getVerifiedBinding">;
  placement: (
    pdsId: string,
    revision: number,
  ) => { url: string } | undefined | Promise<{ url: string } | undefined>;
  backend: (saved: ArrivalAggregate["arrival"]) => {
    inspect(): Promise<{
      did: string;
      handle: string;
      deactivated: boolean;
    } | null>;
    activate(): Promise<void>;
    updateHandle?: (handle: string) => Promise<void>;
    authorizeAttempt?: Parameters<
      OperationOwnership["dispatch"]
    >[0]["authorizeAttempt"];
    checkStagedReadiness(afterCutover: boolean): Promise<void>;
    /** The destination's own `#atproto_kem` key; undefined when it holds none. */
    installedKemKey(): Promise<string | undefined>;
  };
  authorizeAccess: (bearer: unknown) => Promise<AuthorizedArrivalAccess>;
  identifyConfirmation: (bearer: unknown) => Promise<AuthorizedArrivalAccess>;
  assertCredentialLive: (familyId: string) => Promise<void>;
  revokeFamilies: (familyIds: readonly string[]) => Promise<void>;
  authentication: BrowserAuthentication;
  checkCsrf: (request: BrowserRequest, browser: unknown) => void;
  loadBrowser: (request: BrowserRequest) => Promise<unknown>;
  rateLimit: (subject: string) => Promise<void>;
  onArrivalActivated?: (did: string, pdsId: string) => Promise<unknown>;
}) {
  const owner = createArrivalOwner({ arrivals, ownership });
  const requireFreshProof = createFreshArrivalProof({
    authentication,
    checkCsrf,
    loadBrowser,
    rateLimit,
  });
  const finished = (aggregate: ArrivalAggregate): ActivatedArrival => ({
    state: "active",
    operationId: aggregate.arrival.operationId,
    version: aggregate.arrival.version,
  });
  const inactive = () =>
    new HttpError(
      409,
      "ArrivalExpired",
      "This arrival is no longer actionable",
    );

  /** A finished arrival's committed result is only the answer to a lost final
   * response while the local account is still active. Afterwards (for example the
   * user deactivated it) the family is an ordinary session and the request is not
   * an arrival's, so the ordinary route must handle it. */
  const assertStillActive = async (did: string) => {
    if ((await accounts.getByDid(did))?.status !== "active") throw inactive();
  };

  const assertCompletionIntent = async (
    aggregate: ArrivalAggregate,
    intent: Intent,
  ) => {
    if (
      aggregate.arrival.staged &&
      intent.kind === "credential" &&
      (await arrivals.readActivationReceipt(aggregate.arrival.operationId)) !==
        intent.receiptHash
    )
      throw new HttpError(
        400,
        "ExpiredToken",
        "Session expired or was revoked",
      );
    await assertStillActive(aggregate.arrival.did);
  };

  /** Re-prove credential authorization after acquiring the arrival fence. */
  const assertFencedCredential = async (
    intent: Intent,
    operationId: string,
  ): Promise<void> => {
    if (intent.kind !== "credential") return;
    // Recovery may have replaced the family since the initial verification.
    const tracked = await arrivals.readArrivalFamily(intent.access.familyId);
    if (
      !tracked ||
      tracked.operationId !== operationId ||
      tracked.revokedAt !== null
    )
      throw new HttpError(
        400,
        "ExpiredToken",
        "Session expired or was revoked",
      );
    // Logout revokes the session family without touching arrival tracking rows.
    await assertCredentialLive(intent.access.familyId);
  };

  const readCanonicalIdentity = async (did: string) => {
    try {
      return await readIncomingObservation(plcClient, did);
    } catch (error) {
      if (error instanceof PlcError)
        throw new DomainError(
          "IdentityConflict",
          409,
          "The canonical identity history is not valid",
        );
      throw new DomainError(
        "AccountUnavailable",
        502,
        "The canonical identity cannot be observed",
      );
    }
  };

  const recordPublishedMove = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    signingKey: string,
    kemKey: string | undefined,
  ) => {
    // Standard clients may publish through the PDS. Record only a canonical
    // source-signed operation extending the exact prepared predecessor. Storage
    // verifies the signature, full ordered custody and all replacement facts.
    const current = await readCanonicalIdentity(saved.did);
    if (current.sourcePlcHead === saved.sourcePlcHead)
      throw new DomainError(
        "IdentityConflict",
        409,
        "The source still hosts this DID",
      );
    await arrivals.recordSignedOperation(claim, saved.version, {
      kind: "destination-move",
      operationId: saved.operationId,
      did: saved.did,
      repositoryKey: signingKey,
      ...(kemKey === undefined ? {} : { kemKey }),
      operation: { ...current.sourcePredecessor },
      cid: current.sourcePlcHead,
    });
    return (
      await owner.read(saved.operationId, saved.userId)
    ).signedOperations.find((item) => item.kind === "destination-move");
  };

  const unobserved = () =>
    new DomainError(
      "AccountUnavailable",
      502,
      "The destination account cannot be observed",
    );

  const assertCutoverAcknowledged = async (
    claim: OperationClaim,
    initial: ArrivalAggregate,
    saved: ArrivalAggregate["arrival"],
    moveCid: string,
  ) => {
    if (
      !saved.staged ||
      !initial.admissions.some(
        (item) => item.method === "com.atproto.identity.submitPlcOperation",
      )
    )
      return;
    const receipt = await receipts.readExternal(claim, {
      step: "incoming-cutover",
      target: plcClient.url,
      method: "com.atproto.identity.submitPlcOperation",
      intentDigest: requestDigest({ did: saved.did, cid: moveCid }),
    });
    if (receipt?.state !== "acknowledged")
      throw recoveryRequired("Resume the saved presentation before activation");
  };

  const checkActivationPreconditions = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    move: { readonly cid: string },
    target: ReturnType<typeof backend>,
    descriptor: {
      readonly step: string;
      readonly target: string;
      readonly method: string;
      readonly intentDigest: string;
    },
  ) => {
    const [
      directory,
      account,
      binding,
      observed,
      journaled,
      destinationKemKey,
    ] = await Promise.all([
      readCanonicalIdentity(saved.did),
      accounts.getByDid(saved.did),
      accounts.getVerifiedBinding(saved.did),
      observeBackend(() => target.inspect(), unobserved),
      receipts.readExternal(claim, descriptor),
      saved.staged
        ? observeBackend(() => target.installedKemKey(), unobserved)
        : Promise.resolve(saved.kemKey),
    ]);
    if (
      saved.staged?.reusedDestination &&
      (destinationKemKey ?? null) !== (saved.kemKey ?? null)
    )
      throw new DomainError(
        "IdentityConflict",
        409,
        "The destination KEM key differs from the adopted key",
      );
    let backendObserved = observed;
    if (
      saved.staged?.reusedDestination &&
      backendObserved?.did === saved.did &&
      backendObserved.handle !== saved.handle &&
      directory.sourcePlcHead === move.cid &&
      directory.source.alsoKnownAs.includes(`at://${saved.handle}`) &&
      target.updateHandle
    ) {
      // Stock @atproto/pds 0.6.0 requires the DID document to name the handle
      // before admin.updateAccountHandle succeeds, so synchronize a reused
      // actor's changed handle only after the canonical PLC cutover is observed.
      const updateHandle = target.updateHandle;
      await observeBackend(() => updateHandle(saved.handle), unobserved);
      backendObserved = await observeBackend(
        () => target.inspect(),
        unobserved,
      );
    }
    assertActivationReady({
      arrival: saved,
      move,
      directory,
      account,
      binding,
      configuredEndpoint: (await placement(saved.pdsId, saved.pdsRevision))
        ?.url,
      backend: backendObserved,
      activationJournaled: journaled !== null,
      expectedKemKey: destinationKemKey ?? null,
    });
    if (saved.staged)
      await observeBackend(() => target.checkStagedReadiness(true), unobserved);
    return backendObserved;
  };

  const settleEarlierActivationAttempts = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    receiptId: string,
    version: number,
  ) => {
    // An approved safe retry replaced earlier receipts; each was observed
    // unapplied or replay-safe, so its association retires with the new one.
    let settledVersion = version;
    const attempts = (await owner.read(saved.operationId, saved.userId))
      .attempts;
    for (const earlier of attempts) {
      if (
        earlier.reason !== `external:${activationStep}` ||
        earlier.attemptId === receiptId
      )
        continue;
      const outcome = await arrivals.settleArrivalAttempt(
        claim,
        settledVersion,
        {
          operationId: saved.operationId,
          did: saved.did,
          externalAttemptId: earlier.attemptId,
          step: activationStep,
        },
      );
      if (outcome.kind === "reconciliation-required")
        throw recoveryRequired("Activation settlement requires recovery");
      settledVersion = outcome.version;
    }
    return settledVersion;
  };

  const revokeStagedFamilies = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    version: number,
  ) => {
    if (!saved.staged) return version;
    const families = await arrivals.readArrivalFamilies(saved.operationId);
    await revokeFamilies(
      families
        .filter((family) => family.revokedAt === null)
        .map((family) => family.familyId),
    );
    const revoked = await arrivals.revokeArrivalCredentialFamilies({
      owner: claim,
      operationId: saved.operationId,
      expectedVersion: version,
    });
    if (revoked.kind === "reconciliation-required")
      throw recoveryRequired(
        "Migration credential revocation requires recovery",
      );
    return revoked.version;
  };

  const settleAndCompleteActivation = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    intent: Intent,
    receiptId: string,
  ) => {
    await transact(async () => {
      const current = await owner.read(saved.operationId, saved.userId);
      const settled = await arrivals.settleArrivalAttempt(
        claim,
        current.arrival.version,
        {
          operationId: saved.operationId,
          did: saved.did,
          externalAttemptId: receiptId,
          step: activationStep,
        },
      );
      if (settled.kind === "reconciliation-required")
        throw recoveryRequired("Activation settlement requires recovery");
      const afterEarlier = await settleEarlierActivationAttempts(
        claim,
        saved,
        receiptId,
        settled.version,
      );
      const settledVersion = await revokeStagedFamilies(
        claim,
        saved,
        afterEarlier,
      );
      const completed = await arrivals.completeArrivalActivation({
        owner: claim,
        operationId: saved.operationId,
        expectedVersion: settledVersion,
        did: saved.did,
        userId: saved.userId,
        ...(saved.staged && intent.kind === "credential"
          ? { receiptHash: intent.receiptHash }
          : {}),
        activation: {
          backendActiveObserved: true,
          method: activationMethod,
          observedAt: Date.now(),
        },
      });
      if (completed.kind === "reconciliation-required")
        throw recoveryRequired("Activation completion requires recovery");
      await ownership.checkpoint("complete", null);
      await onArrivalActivated?.(saved.did, saved.pdsId);
    });
  };

  const associateActivationAttempt = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    descriptor: {
      readonly step: string;
      readonly target: string;
      readonly method: string;
      readonly intentDigest: string;
    },
  ) => {
    const receipt = await receipts.readExternal(claim, descriptor);
    if (!receipt)
      throw recoveryRequired("The generic external receipt is unavailable");
    const current = await owner.read(saved.operationId, saved.userId);
    await arrivals.associateArrivalAttempt(claim, current.arrival.version, {
      operationId: saved.operationId,
      did: saved.did,
      externalAttemptId: receipt.id,
      step: activationStep,
    });
    return receipt;
  };

  const isDestinationActive = async (
    target: ReturnType<typeof backend>,
    saved: ArrivalAggregate["arrival"],
  ) => {
    const observed = await observeBackend(() => target.inspect(), unobserved);
    return (
      observed !== null &&
      observed.did === saved.did &&
      observed.handle === saved.handle &&
      !observed.deactivated
    );
  };

  const dispatchDestinationActivation = async (
    claim: OperationClaim,
    saved: ArrivalAggregate["arrival"],
    target: ReturnType<typeof backend>,
    intentFacts: { cid: string; did: string; step: string },
    descriptor: {
      readonly step: string;
      readonly target: string;
      readonly method: string;
      readonly intentDigest: string;
    },
  ) => {
    await ownership.dispatch(
      {
        step: activationStep,
        target: saved.endpoint,
        method: activationMethod,
        intent: intentFacts,
        ...(target.authorizeAttempt
          ? { authorizeAttempt: target.authorizeAttempt }
          : {}),
      },
      {
        send: async () => {
          await associateActivationAttempt(claim, saved, descriptor);
          // A fresh attempt starts from a paused backend. One that became active
          // through another actor is not completed by status match: the receipt
          // stays unresolved for operator recovery.
          if (
            !(await observeBackend(() => target.inspect(), unobserved))
              ?.deactivated
          )
            throw recoveryRequired(
              "The destination changed state before activation was sent",
            );
          await observeBackend(() => target.activate(), unobserved);
          if (!(await isDestinationActive(target, saved)))
            throw recoveryRequired(
              "The destination activation is not observed",
            );
          return null;
        },
        project: () => null,
        resume: (value) => {
          if (value !== null)
            throw new DomainError(
              "OperationConflict",
              409,
              "Invalid saved activation receipt",
            );
          return null;
        },
        observe: async () =>
          (await isDestinationActive(target, saved))
            ? { state: "applied" as const, result: null }
            : { state: "unapplied" as const },
      },
    );
  };

  const run = async (
    claim: OperationClaim,
    initial: ArrivalAggregate,
    intent: Intent,
  ): Promise<ActivatedArrival> => {
    const saved = initial.arrival;
    if (initial.progress.completedAt !== null) {
      // A lost response retries into the committed result; nothing is dispatched.
      await assertCompletionIntent(initial, intent);
      await ownership.checkpoint("complete", null);
      return finished(initial);
    }
    assertBoundPending(initial);
    if (
      intent.expectedVersion !== undefined &&
      saved.version !== intent.expectedVersion
    )
      throw versionConflict();
    await assertFencedCredential(intent, saved.operationId);
    if (hasUnresolvedForeignAttempt(initial))
      throw recoveryRequired(
        "An unresolved external attempt must be recovered before activation",
      );
    // A host removed or moved since placement is the documented conflict, and
    // is decided before any backend client is built for it.
    if (
      (await placement(saved.pdsId, saved.pdsRevision))?.url !== saved.endpoint
    )
      throw new DomainError(
        "OperationConflict",
        409,
        "Arrival placement changed",
      );
    const target = backend(saved);
    let move = initial.signedOperations.find(
      (item) => item.kind === "destination-move",
    );
    if (saved.staged && !move && saved.signingKey)
      move = await recordPublishedMove(
        claim,
        saved,
        saved.signingKey,
        await target.installedKemKey(),
      );
    if (!move)
      throw recoveryRequired("The saved destination move is not durable");
    await assertCutoverAcknowledged(claim, initial, saved, move.cid);
    const intentFacts = { cid: move.cid, did: saved.did, step: activationStep };
    const descriptor = {
      step: activationStep,
      target: saved.endpoint,
      method: activationMethod,
      intentDigest: requestDigest(intentFacts),
    };
    // Every precondition is checked before the activation attempt is journaled,
    // so a refusal leaves no marker and sends nothing to the backend.
    await checkActivationPreconditions(claim, saved, move, target, descriptor);
    await dispatchDestinationActivation(
      claim,
      saved,
      target,
      intentFacts,
      descriptor,
    );
    // Status match alone never completes: the journaled attempt, canonical
    // identity and active backend must all hold when authority is completed.
    await checkActivationPreconditions(claim, saved, move, target, descriptor);
    if (!(await isDestinationActive(target, saved)))
      throw recoveryRequired("The destination activation is not observed");
    const receipt = await associateActivationAttempt(claim, saved, descriptor);
    await settleAndCompleteActivation(claim, saved, intent, receipt.id);
    return finished(await owner.read(saved.operationId, saved.userId));
  };

  const activate = async (intent: Intent): Promise<ActivatedArrival> => {
    const userId =
      intent.kind === "saved-user" ? intent.userId : intent.access.userId;
    const operationId =
      intent.kind === "saved-user"
        ? intent.operationId
        : intent.access.operationId;
    const initial = await owner.read(operationId, userId);
    // Both kinds of intent were just proved against this very arrival (the
    // credential's own unrevoked tracked family), so a finished arrival returns
    // its committed result with no backend write and no journal change.
    if (initial.progress.completedAt !== null) {
      await assertCompletionIntent(initial, intent);
      return finished(initial);
    }
    if (initial.arrival.cancelledAt !== null) throw inactive();
    try {
      return await owner.resume(initial.arrival, (claim, current) =>
        run(claim, current, intent),
      );
    } catch (error) {
      if (
        error instanceof DomainError &&
        error.code === "OperationNoLongerPending"
      ) {
        // Another request completed activation and released the claim first.
        const current = await owner.read(operationId, userId);
        if (current.progress.completedAt !== null) {
          await assertCompletionIntent(current, intent);
          return finished(current);
        }
      }
      throw error;
    }
  };

  return {
    /** Saved verified user, with origin/CSRF and a fresh destination email code. */
    async activateArrivalAsUser(
      request: BrowserRequest,
      otp: string,
      input: unknown,
    ): Promise<ActivatedArrival> {
      let parsed: { operationId: string; expectedVersion: number } | undefined;
      const principal = await requireFreshProof(
        request,
        otp,
        "incoming-activate",
        () => {
          parsed = parseArrivalInput(input);
        },
      );
      return activate({
        kind: "saved-user",
        userId: principal.userId,
        operationId: parsed!.operationId,
        expectedVersion: parsed!.expectedVersion,
      });
    },
    /** An authorized client: a live tracked access credential for this arrival. */
    async activateArrivalWithCredential(
      bearer: unknown,
    ): Promise<ActivatedArrival> {
      let access: AuthorizedArrivalAccess;
      try {
        access = await authorizeAccess(bearer);
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        // A completion receipt is confirmation-only and cannot enter the pending path.
        let confirmed: AuthorizedArrivalAccess;
        try {
          confirmed = await identifyConfirmation(bearer);
        } catch (confirmationError) {
          if (confirmationError instanceof HttpError) throw error;
          throw confirmationError;
        }
        const current = await owner.read(
          confirmed.operationId,
          confirmed.userId,
        );
        if (current.progress.completedAt === null) throw error;
        await assertStillActive(current.arrival.did);
        return finished(current);
      }
      if (typeof bearer !== "string") throw inactive();
      return activate({
        kind: "credential",
        access,
        receiptHash: createHash("sha256").update(bearer).digest("hex"),
        expectedVersion: undefined,
      });
    },
  };
}

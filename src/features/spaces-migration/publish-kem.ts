import { randomUUID } from "node:crypto";
import { cidForCbor } from "@atproto/common";
import {
  def as plcDef,
  normalizeOp,
  PlcClientError,
  type Client,
  type Operation,
} from "@did-plc/lib";
import type { createOperationOwnership } from "../../accounts/operation-ownership.js";
import { isTakenDown } from "../../accounts/takedown.js";
import type { AccountRow } from "../../accounts/types.js";
import type { AuthorityDatabase } from "../../database/connection.js";
import type { CustodyInventoryTransactor } from "../../database/custody.port.js";
import type { createPdsPlacement } from "../../database/drizzle/pds-placement.js";
import { HttpError } from "../../http/http-error.mjs";
import { authorizeRegistryAttempt } from "../../pds/registry-policy.mjs";
import type { snapshotPdsRegistryVerifier } from "../../pds/registry-targets.mjs";
import {
  SpacesMigrationPdsError,
  type SpacesMigrationClient,
  type SpacesMigrationPdsTarget,
} from "../../pds/spaces-migration-client.js";
import { matchesManagedPlcEndpoint } from "../../plc/departure-key-policy.js";
import { PlcError } from "../../plc/errors.js";
import { registryPlcEndpoint } from "../../plc/policy.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";

export type KemDispatchStep = "publish-kem-key" | "publish-kem-key:1";

export type SpacesKemOperation = {
  id: string;
  kind: "spaces-kem-publish";
  did: string;
  kemKey: string;
  phase: "plc-pending" | "pds-pending" | "complete" | "superseded";
  at: Date;
  authorityOperationId?: string;
  dispatchStep?: KemDispatchStep;
  plcOp?: Operation;
  plcOpCid?: string;
};

type SignedKemOperation = SpacesKemOperation & {
  plcOp: Operation;
  plcOpCid: string;
};

export type PublishKemOutcome =
  | {
      readonly status: "published";
      readonly kemKey: string;
      readonly alreadyPublished: boolean;
      readonly plcOpCid: string | null;
    }
  | { readonly status: "parked"; readonly reason: "deactivated" | "taken-down" }
  | {
      readonly status: "excluded";
      readonly reason: "not-hosted" | "pds-not-found" | "pds-unsupported";
    }
  | {
      readonly status: "unpublishable";
      readonly reason:
        "did-web" | "tombstoned" | "signing-key-not-held" | "wrong-host";
    }
  | {
      readonly status: "deferred";
      readonly reason:
        | "authority-not-delegated"
        | "migration-pending"
        | "operation-busy"
        | "kem-not-visible-yet";
    };

export type PublishKemDeps = {
  db: AuthorityDatabase;
  custody: CustodyInventoryTransactor;
  config: { plcUrl: string };
  get(did: string): Promise<AccountRow | null>;
  pdsFor(row: AccountRow): Promise<SpacesMigrationPdsTarget>;
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  journal(operation: SpacesKemOperation): Promise<void>;
  serialized<T>(
    did: string,
    perform: () => Promise<T>,
    intent: { kind: string; request: unknown },
  ): Promise<T>;
  assertNoMigration(did: string): Promise<void>;
  plcClient: Client;
  observeCustody?(did: string): Promise<unknown>;
  plcSigner: Secp256k1MigrationPlcSigner;
  ownership: ReturnType<typeof createOperationOwnership>;
  spacesMigrationClient: SpacesMigrationClient;
};

const KIND = "spaces-kem-publish" as const;
const COMPLETE_METHOD = "internal.pds.completeSpacesMigration";

const dispatchStepFor = (attemptIndex: number): KemDispatchStep =>
  attemptIndex === 0 ? "publish-kem-key" : "publish-kem-key:1";

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;

function errorCode(error: unknown): string | undefined {
  const rec = asRecord(error);
  if (!rec) return undefined;
  if (typeof rec.error === "string") return rec.error;
  return typeof rec.code === "string" ? rec.code : undefined;
}

function isPreconditionFailed(error: unknown): boolean {
  return error instanceof PlcClientError
    ? error.status === 412
    : asRecord(error)?.status === 412;
}

function checkAccountEligibility(
  row: AccountRow | null,
): PublishKemOutcome | null {
  if (!row || ["provisioning", "deleted", "departed"].includes(row.status))
    return { status: "excluded", reason: "not-hosted" };
  if (row.status === "deactivated")
    return { status: "parked", reason: "deactivated" };
  if (isTakenDown(row)) return { status: "parked", reason: "taken-down" };
  return null;
}

type OutcomeOr<T> =
  { readonly kind: "outcome"; readonly outcome: PublishKemOutcome } | T;

const out = (outcome: PublishKemOutcome) => ({
  kind: "outcome" as const,
  outcome,
});

type HeadCheck = OutcomeOr<
  { readonly kind: "already-published" } | { readonly kind: "publish" }
>;

function inspectPlcHead(
  head: unknown,
  hotKey: string,
  signingKey: string,
  expectedPdsEndpoint: string,
  kemKey: string,
): HeadCheck {
  if (asRecord(head)?.type === "plc_tombstone")
    return out({ status: "unpublishable", reason: "tombstoned" });
  const parsed = plcDef.compatibleOp.safeParse(head);
  if (!parsed.success)
    throw new PlcError(
      "InvalidPlcOperation",
      "The current identity operation is invalid",
    );
  const normalized = normalizeOp(parsed.data);
  if (!normalized.rotationKeys.includes(hotKey))
    return out({ status: "deferred", reason: "authority-not-delegated" });
  if (normalized.verificationMethods.atproto !== signingKey)
    return out({ status: "unpublishable", reason: "signing-key-not-held" });
  if (
    !matchesManagedPlcEndpoint(
      normalized.services.atproto_pds?.endpoint,
      expectedPdsEndpoint,
    )
  )
    return out({ status: "unpublishable", reason: "wrong-host" });
  return normalized.verificationMethods.atproto_kem === kemKey
    ? { kind: "already-published" }
    : { kind: "publish" };
}

function pendingPlcOp(
  existingOp: SpacesKemOperation | null,
  currentOperationId: string | undefined,
  kemKey: string,
): SignedKemOperation | null {
  if (
    !existingOp ||
    currentOperationId === undefined ||
    existingOp.authorityOperationId !== currentOperationId ||
    existingOp.phase !== "plc-pending" ||
    existingOp.plcOp === undefined ||
    existingOp.plcOpCid === undefined ||
    existingOp.kemKey !== kemKey
  )
    return null;
  return existingOp as SignedKemOperation;
}

type PublishContext = {
  did: string;
  row: AccountRow;
  pds: SpacesMigrationPdsTarget;
  expectedPdsEndpoint: string;
  kemKey: string;
  signingKey: string;
};

/** Publishes a hosted account's `#atproto_kem` key to PLC and completes PDS
 * Spaces migration for one DID through a guarded, crash-safe operation. */
export function createKemPublisher(deps: PublishKemDeps) {
  const opId = (did: string) => `${KIND}:${did}`;

  const completeOnPds = async (
    pds: SpacesMigrationPdsTarget,
    op: SpacesKemOperation,
    alreadyPublished: boolean,
  ): Promise<PublishKemOutcome> => {
    const result = await deps.ownership.dispatch(
      {
        step: COMPLETE_METHOD,
        target: pds.url ?? pds.internalUrl,
        method: COMPLETE_METHOD,
        intent: { did: op.did, kemKey: op.kemKey },
        authorizeAttempt: authorizeRegistryAttempt(
          deps.db,
          deps.placement,
          deps.registryVerifier,
          pds,
        ),
      },
      {
        send: async () => {
          try {
            await deps.spacesMigrationClient.completeSpacesMigration(
              pds,
              op.did,
            );
            return { completed: true };
          } catch (error: unknown) {
            if (
              error instanceof SpacesMigrationPdsError &&
              error.reason === "kem-key-not-published"
            )
              return { completed: false };
            throw error;
          }
        },
        project: (value) => value,
        resume: (persisted) => ({
          completed: asRecord(persisted)?.completed === true,
        }),
        observe: () => Promise.resolve({ state: "replay-safe" as const }),
      },
    );
    if (!result.completed)
      return { status: "deferred", reason: "kem-not-visible-yet" };
    await deps.db.transact(async () => {
      await deps.journal({ ...op, phase: "complete" });
    });
    return {
      status: "published",
      kemKey: op.kemKey,
      alreadyPublished,
      plcOpCid: alreadyPublished ? null : (op.plcOpCid ?? null),
    };
  };

  const signAndJournal = async (
    ctx: PublishContext,
    head: unknown,
    attemptIndex: number,
  ): Promise<SignedKemOperation> => {
    const { did, row, kemKey, signingKey, expectedPdsEndpoint } = ctx;
    let saved: SignedKemOperation | undefined;
    await deps.plcSigner.signKemPublication(
      head,
      { kemKey, expectedSigningKey: signingKey, expectedPdsEndpoint },
      async (signed, facts, cid) => {
        await deps.db.transact(async () => {
          const fresh = await deps.get(did);
          if (
            !fresh ||
            fresh.status !== "active" ||
            isTakenDown(fresh) ||
            fresh.pdsId !== row.pdsId
          )
            throw new HttpError(
              409,
              "AccountUnavailable",
              "Account eligibility changed during KEM publication",
            );
          await deps.assertNoMigration(did);
          await deps.custody.recordSigned({
            id: randomUUID(),
            did,
            cid,
            operation: facts,
            kind: "signed",
            operationId: deps.ownership.currentClaim!.operationId,
            provenance: "entryway-authorized",
            at: new Date().toISOString(),
          });
          const nextOp: SignedKemOperation = {
            id: opId(did),
            kind: KIND,
            did,
            kemKey,
            dispatchStep: dispatchStepFor(attemptIndex),
            plcOp: structuredClone(signed),
            plcOpCid: cid,
            phase: "plc-pending",
            at: new Date(),
          };
          await deps.journal(nextOp);
          await deps.ownership.checkpoint("kem-signed", { did, kemKey, cid });
          saved = nextOp;
        });
      },
    );
    return saved!;
  };

  const dispatchPlc = async (
    op: SignedKemOperation,
    attemptIndex: number,
  ): Promise<"published" | "stale-predecessor"> => {
    const step = dispatchStepFor(attemptIndex);
    const result = await deps.ownership.dispatch(
      {
        step,
        target: deps.config.plcUrl,
        method: "plc.sendOperation",
        intent: { did: op.did, operation: op.plcOp },
      },
      {
        send: async () => {
          try {
            await deps.plcClient.sendOperation(op.did, op.plcOp);
            return { outcome: "published" as const };
          } catch (error: unknown) {
            if (isPreconditionFailed(error))
              return { outcome: "stale-predecessor" as const };
            throw error;
          }
        },
        project: (value) => value,
        resume: (persisted) => ({
          outcome:
            asRecord(persisted)?.outcome === "stale-predecessor"
              ? ("stale-predecessor" as const)
              : ("published" as const),
        }),
        observe: async () => {
          const currentCid = String(
            await cidForCbor(await deps.plcClient.getLastOp(op.did)),
          );
          if (currentCid === op.plcOpCid)
            return {
              state: "applied" as const,
              result: { outcome: "published" as const },
            };
          if (currentCid === op.plcOp.prev)
            return { state: "unapplied" as const };
          return { state: "diverged" as const };
        },
      },
    );
    return result.outcome;
  };

  const finalizeAfterPlc = async (
    pds: SpacesMigrationPdsTarget,
    op: SpacesKemOperation,
  ): Promise<PublishKemOutcome> => {
    let refreshPending = false;
    try {
      await deps.observeCustody?.(op.did);
    } catch (error: unknown) {
      if (errorCode(error) !== "CustodyEvidenceUnavailable") throw error;
      refreshPending = true;
    }
    const pendingOp: SpacesKemOperation = { ...op, phase: "pds-pending" };
    await deps.db.transact(async () => {
      await deps.journal(pendingOp);
      if (refreshPending)
        await deps.db.set("custody:refresh-pending", op.did, {
          operationId: deps.ownership.currentClaim!.operationId,
          error: "CustodyEvidenceUnavailable",
        });
    });
    return completeOnPds(pds, pendingOp, false);
  };

  const checkHead = (head: unknown, ctx: PublishContext) =>
    inspectPlcHead(
      head,
      deps.plcSigner.publicKey(),
      ctx.signingKey,
      ctx.expectedPdsEndpoint,
      ctx.kemKey,
    );

  const completeAlreadyPublished = async (
    pds: SpacesMigrationPdsTarget,
    did: string,
    kemKey: string,
    existingOp?: SpacesKemOperation | null,
  ): Promise<PublishKemOutcome> => {
    const cur = deps.ownership.currentClaim?.operationId;
    const base =
      cur &&
      existingOp?.authorityOperationId === cur &&
      existingOp.phase !== "complete"
        ? existingOp
        : { id: opId(did), kind: KIND, did, at: new Date() };
    const pdsOp: SpacesKemOperation = { ...base, kemKey, phase: "pds-pending" };
    await deps.db.transact(async () => {
      await deps.journal(pdsOp);
    });
    return completeOnPds(pds, pdsOp, true);
  };

  const checkPreconditions = async (did: string) => {
    if (!did.startsWith("did:plc:"))
      return out({ status: "unpublishable", reason: "did-web" });
    try {
      await deps.assertNoMigration(did);
    } catch (error: unknown) {
      if (errorCode(error) === "MigrationPending")
        return out({ status: "deferred", reason: "migration-pending" });
      throw error;
    }
    const row = await deps.get(did);
    const ineligible = checkAccountEligibility(row);
    return ineligible ? out(ineligible) : { kind: "ready" as const, row: row! };
  };

  const prepareOnPds = async (pds: SpacesMigrationPdsTarget, did: string) => {
    try {
      const prepared = await deps.spacesMigrationClient.prepareSpacesMigration(
        pds,
        did,
      );
      return { kind: "prepared" as const, ...prepared };
    } catch (error: unknown) {
      const reason =
        error instanceof SpacesMigrationPdsError ? error.reason : undefined;
      if (reason === "not-found")
        return out({ status: "excluded", reason: "pds-not-found" });
      if (reason === "unsupported")
        return out({ status: "excluded", reason: "pds-unsupported" });
      throw error;
    }
  };

  const prepareAttemptOp = async (
    ctx: PublishContext,
    attemptIndex: number,
    initialHead: unknown,
    pendingOp: SignedKemOperation | null,
  ) => {
    if (pendingOp) return { kind: "op" as const, op: pendingOp };
    await deps.observeCustody?.(ctx.did);
    const head =
      attemptIndex === 0
        ? initialHead
        : await deps.plcClient.getLastOp(ctx.did);
    const check = checkHead(head, ctx);
    if (check.kind === "outcome") return check;
    if (check.kind === "already-published")
      return out(await completeAlreadyPublished(ctx.pds, ctx.did, ctx.kemKey));
    return {
      kind: "op" as const,
      op: await signAndJournal(ctx, head, attemptIndex),
    };
  };

  const publishToPlc = async (
    ctx: PublishContext,
    initialHead: unknown,
    pendingOp: SignedKemOperation | null,
  ): Promise<PublishKemOutcome> => {
    const startIndex = pendingOp?.dispatchStep === "publish-kem-key:1" ? 1 : 0;
    for (let attemptIndex = startIndex; attemptIndex <= 1; attemptIndex++) {
      const prepared = await prepareAttemptOp(
        ctx,
        attemptIndex,
        initialHead,
        attemptIndex === startIndex ? pendingOp : null,
      );
      if (prepared.kind === "outcome") return prepared.outcome;
      const outcome = await dispatchPlc(prepared.op, attemptIndex);
      if (outcome === "published")
        return finalizeAfterPlc(ctx.pds, prepared.op);
      await deps.db.transact(async () => {
        await deps.journal({ ...prepared.op, phase: "superseded" });
        await deps.ownership.checkpoint("superseded", null, false);
      });
    }
    throw new HttpError(
      409,
      "IdentityChanged",
      "The identity head changed during KEM publication",
    );
  };

  const runForDid = async (did: string): Promise<PublishKemOutcome> => {
    const pre = await checkPreconditions(did);
    if (pre.kind === "outcome") return pre.outcome;
    const pds = await deps.pdsFor(pre.row);
    const expectedPdsEndpoint = registryPlcEndpoint(
      pds.url,
      pds.stagedIncomingMigration === true,
    );
    const prepared = await prepareOnPds(pds, did);
    if (prepared.kind === "outcome") return prepared.outcome;
    const ctx: PublishContext = {
      did,
      row: pre.row,
      pds,
      expectedPdsEndpoint,
      kemKey: prepared.kemKey,
      signingKey: prepared.signingKey,
    };
    const existingOp = (await deps.db.get(
      "operations",
      opId(did),
    )) as SpacesKemOperation | null;
    const pendingOp = pendingPlcOp(
      existingOp,
      deps.ownership.currentClaim?.operationId,
      ctx.kemKey,
    );
    const initialHead = await deps.plcClient.getLastOp(did);
    const initialCheck = checkHead(initialHead, ctx);
    if (initialCheck.kind === "outcome") return initialCheck.outcome;
    if (initialCheck.kind === "already-published" && !pendingOp)
      return completeAlreadyPublished(pds, did, ctx.kemKey, existingOp);
    return publishToPlc(ctx, initialHead, pendingOp);
  };

  return async function publishKem(did: string): Promise<PublishKemOutcome> {
    try {
      return await deps.serialized(did, () => runForDid(did), {
        kind: KIND,
        request: {},
      });
    } catch (error: unknown) {
      const code = errorCode(error);
      if (
        code === "OperationConflict" ||
        code === "OperationPending" ||
        code === "AuthorityBusy"
      )
        return { status: "deferred", reason: "operation-busy" };
      throw error;
    }
  };
}

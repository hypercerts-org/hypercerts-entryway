import { randomUUID } from "node:crypto";
import { cidForCbor } from "@atproto/common";
import {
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
import { registryPlcEndpoint } from "../../plc/policy.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";

export type SpacesKemOperation = {
  id: string;
  kind: "spaces-kem-publish";
  did: string;
  kemKey: string;
  phase: "plc-pending" | "pds-pending" | "complete";
  at: Date;
  plcOp?: Operation;
  plcOpCid?: string;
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

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("error" in error && typeof error.error === "string") return error.error;
  if ("code" in error && typeof error.code === "string") return error.code;
  return undefined;
}

function isPreconditionFailed(error: unknown): boolean {
  if (error instanceof PlcClientError) return error.status === 412;
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 412
  );
}

function checkAccountEligibility(
  row: AccountRow | null,
): PublishKemOutcome | null {
  if (
    !row ||
    row.status === "provisioning" ||
    row.status === "deleted" ||
    row.status === "departed"
  )
    return { status: "excluded", reason: "not-hosted" };
  if (row.status === "deactivated")
    return { status: "parked", reason: "deactivated" };
  if (isTakenDown(row)) return { status: "parked", reason: "taken-down" };
  return null;
}

type HeadCheck =
  | { readonly kind: "outcome"; readonly outcome: PublishKemOutcome }
  | { readonly kind: "already-published" }
  | { readonly kind: "publish" };

function inspectPlcHead(
  head: unknown,
  hotKey: string,
  signingKey: string,
  expectedPdsEndpoint: string,
  kemKey: string,
): HeadCheck {
  if (
    typeof head === "object" &&
    head !== null &&
    "type" in head &&
    (head as { type?: unknown }).type === "plc_tombstone"
  )
    return {
      kind: "outcome",
      outcome: { status: "unpublishable", reason: "tombstoned" },
    };
  const normalized = normalizeOp(head as Operation);
  if (!normalized.rotationKeys.includes(hotKey))
    return {
      kind: "outcome",
      outcome: { status: "deferred", reason: "authority-not-delegated" },
    };
  if (normalized.verificationMethods.atproto !== signingKey)
    return {
      kind: "outcome",
      outcome: { status: "unpublishable", reason: "signing-key-not-held" },
    };
  if (
    !matchesManagedPlcEndpoint(
      normalized.services.atproto_pds?.endpoint,
      expectedPdsEndpoint,
    )
  )
    return {
      kind: "outcome",
      outcome: { status: "unpublishable", reason: "wrong-host" },
    };
  if (normalized.verificationMethods.atproto_kem === kemKey)
    return { kind: "already-published" };
  return { kind: "publish" };
}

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
          completed:
            typeof persisted === "object" &&
            persisted !== null &&
            (persisted as { completed?: unknown }).completed === true,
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
    did: string,
    row: AccountRow,
    head: unknown,
    kemKey: string,
    signingKey: string,
    expectedPdsEndpoint: string,
  ): Promise<SpacesKemOperation & { plcOp: Operation; plcOpCid: string }> => {
    let saved:
      (SpacesKemOperation & { plcOp: Operation; plcOpCid: string }) | undefined;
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
          const nextOp: SpacesKemOperation & {
            plcOp: Operation;
            plcOpCid: string;
          } = {
            id: opId(did),
            kind: KIND,
            did,
            kemKey,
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
    op: SpacesKemOperation & { plcOp: Operation; plcOpCid: string },
    attemptIndex: number,
  ): Promise<"published" | "stale-predecessor"> => {
    const step =
      attemptIndex === 0
        ? "publish-kem-key"
        : `publish-kem-key:${attemptIndex}`;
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
            typeof persisted === "object" &&
            persisted !== null &&
            (persisted as { outcome?: unknown }).outcome === "stale-predecessor"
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

  const completeAlreadyPublished = async (
    pds: SpacesMigrationPdsTarget,
    did: string,
    kemKey: string,
    existingOp?: SpacesKemOperation | null,
  ): Promise<PublishKemOutcome> => {
    const pdsOp: SpacesKemOperation =
      existingOp && existingOp.phase !== "complete"
        ? { ...existingOp, kemKey, phase: "pds-pending" }
        : {
            id: opId(did),
            kind: KIND,
            did,
            kemKey,
            phase: "pds-pending",
            at: new Date(),
          };
    await deps.db.transact(async () => {
      await deps.journal(pdsOp);
    });
    return completeOnPds(pds, pdsOp, true);
  };

  const runForDid = async (did: string): Promise<PublishKemOutcome> => {
    if (!did.startsWith("did:plc:"))
      return { status: "unpublishable", reason: "did-web" };
    try {
      await deps.assertNoMigration(did);
    } catch (error: unknown) {
      if (errorCode(error) === "MigrationPending")
        return { status: "deferred", reason: "migration-pending" };
      throw error;
    }
    const row = await deps.get(did);
    const ineligible = checkAccountEligibility(row);
    if (ineligible) return ineligible;
    const activeRow = row!;
    const pds = await deps.pdsFor(activeRow);
    const expectedPdsEndpoint = registryPlcEndpoint(
      pds.url,
      pds.stagedIncomingMigration === true,
    );
    let prepared: { kemKey: string; signingKey: string };
    try {
      prepared = await deps.spacesMigrationClient.prepareSpacesMigration(
        pds,
        did,
      );
    } catch (error: unknown) {
      if (error instanceof SpacesMigrationPdsError) {
        if (error.reason === "not-found")
          return { status: "excluded", reason: "pds-not-found" };
        if (error.reason === "unsupported")
          return { status: "excluded", reason: "pds-unsupported" };
      }
      throw error;
    }
    const { kemKey, signingKey } = prepared;
    const existingOp = (await deps.db.get(
      "operations",
      opId(did),
    )) as SpacesKemOperation | null;
    const hasPendingPlc =
      existingOp?.phase === "plc-pending" &&
      existingOp.plcOp !== undefined &&
      existingOp.plcOpCid !== undefined &&
      existingOp.kemKey === kemKey;
    const initialHead = await deps.plcClient.getLastOp(did);
    const initialCheck = inspectPlcHead(
      initialHead,
      deps.plcSigner.publicKey(),
      signingKey,
      expectedPdsEndpoint,
      kemKey,
    );
    if (initialCheck.kind === "outcome") return initialCheck.outcome;
    if (initialCheck.kind === "already-published" && !hasPendingPlc)
      return completeAlreadyPublished(pds, did, kemKey, existingOp);
    for (let attemptIndex = 0; attemptIndex <= 1; attemptIndex++) {
      let op: SpacesKemOperation & { plcOp: Operation; plcOpCid: string };
      if (attemptIndex === 0 && hasPendingPlc) {
        op = existingOp as SpacesKemOperation & {
          plcOp: Operation;
          plcOpCid: string;
        };
      } else {
        await deps.observeCustody?.(did);
        const head =
          attemptIndex === 0
            ? initialHead
            : await deps.plcClient.getLastOp(did);
        const check = inspectPlcHead(
          head,
          deps.plcSigner.publicKey(),
          signingKey,
          expectedPdsEndpoint,
          kemKey,
        );
        if (check.kind === "outcome") return check.outcome;
        if (check.kind === "already-published")
          return completeAlreadyPublished(pds, did, kemKey);
        op = await signAndJournal(
          did,
          activeRow,
          head,
          kemKey,
          signingKey,
          expectedPdsEndpoint,
        );
      }
      const outcome = await dispatchPlc(op, attemptIndex);
      if (outcome === "published") return finalizeAfterPlc(pds, op);
      if (attemptIndex === 1)
        throw new HttpError(
          409,
          "IdentityChanged",
          "The identity head changed during KEM publication",
        );
    }
    throw new HttpError(
      409,
      "IdentityChanged",
      "The identity head changed during KEM publication",
    );
  };

  return async function publishKem(did: string): Promise<PublishKemOutcome> {
    try {
      return await deps.serialized(did, () => runForDid(did), {
        kind: KIND,
        request: {},
      });
    } catch (error: unknown) {
      const code = errorCode(error);
      if (code === "OperationConflict" || code === "AuthorityBusy")
        return { status: "deferred", reason: "operation-busy" };
      throw error;
    }
  };
}

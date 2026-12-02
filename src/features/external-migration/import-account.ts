import {
  noExternalResult,
  requestDigest,
  type OperationOwnership,
} from "../../accounts/operation-ownership.js";
import * as plc from "@did-plc/lib";
import { DomainError } from "../../accounts/errors.js";
import { advance, commandFor, requireSameOwner } from "./state-machine.js";
import { createHash } from "node:crypto";
import { publicKeyAlgorithm } from "../../plc/custody.js";
import { registryPlcEndpoint } from "../../plc/policy.js";
import { MigrationError } from "./errors.js";
import type {
  DestinationPrincipalPort,
  ExternalMigrationPlacement,
  MigrationWorkflowReader,
  MigrationWorkflowTransactor,
  SnapshotReader,
  SnapshotTransactor,
  MigrationStartTransactor,
} from "../../database/migration-journal.port.js";
import type {
  MigrationPhase,
  MigrationWorkflow,
  PublicAuthorityEvidence,
} from "./types.js";
import type { Secp256k1MigrationPlcSigner } from "../../plc/signing.js";
import type { PdsMigrationClient } from "../../pds/migration-client.js";
// The only current caller is the synthetic managed migration harness. These
// concrete fixture types disappear from emitted JavaScript; no fixture endpoint
// or private source authority is promoted into production composition. A real
// provider implementation remains a separate product acceptance requirement.
import type { SourceFixtureClient } from "../../../tests/fixtures/source-client.js";
import type { BoundFixtureSourceHandoffSigner } from "../../../tests/fixtures/source-handoff.js";
import type { CustodyInventoryTransactor } from "../../database/custody.port.js";
import type { PublicKeyInventoryItem } from "../../plc/types.js";

export class FixtureCheckpointPause extends Error {
  public constructor(public readonly phase: MigrationPhase) {
    super(`Paused after ${phase}`);
  }
}
export interface StartExternalMigration {
  readonly workflowId: string;
  readonly did: string;
  readonly ownerUserId: string;
  readonly ownerSessionId: string;
  readonly sourceEmail: string;
  readonly handle: string;
  readonly sourcePdsUrl: string;
  readonly targetPdsId: string;
  readonly targetPdsUrl: string;
  readonly authority: PublicAuthorityEvidence;
}
const moved: readonly MigrationPhase[] = [
  "target-created",
  "repo-imported",
  "blobs-imported",
  "target-ready",
  "account-bound",
  "complete",
];

export class ExternalMigrationService {
  public constructor(
    private readonly d: {
      readonly ownership: OperationOwnership;
      readonly placement?: ExternalMigrationPlacement;
      readonly transact: <T>(operation: () => Promise<T>) => Promise<T>;
      readonly workflows: MigrationWorkflowReader & MigrationWorkflowTransactor;
      readonly start: MigrationStartTransactor;
      readonly snapshots: SnapshotReader & SnapshotTransactor;
      readonly accounts: DestinationPrincipalPort;
      readonly source: SourceFixtureClient;
      readonly target: PdsMigrationClient;
      readonly sourceHandoffSigner: BoundFixtureSourceHandoffSigner;
      readonly plcRotationSigner: Secp256k1MigrationPlcSigner;
      readonly audit: (input: {
        workflowId: string;
        event: string;
        phase: string;
      }) => void;
      readonly custody: CustodyInventoryTransactor;
      readonly oauthIssuerKey: PublicKeyInventoryItem;
      readonly checkpointObserver?: (
        workflow: MigrationWorkflow,
      ) => Promise<void>;
    },
  ) {}
  public async start(
    input: StartExternalMigration,
  ): Promise<MigrationWorkflow> {
    const owner = await this.d.accounts.getVerifiedOwner({
      userId: input.ownerUserId,
      sessionId: input.ownerSessionId,
    });
    if (!owner)
      throw new MigrationError(
        "OwnerBindingChanged",
        "A recent verified destination session is required",
      );
    if (await this.d.workflows.getByDid(input.did))
      throw new MigrationError(
        "ManualRecoveryRequired",
        "A migration workflow already exists for this DID",
      );
    const head = await this.d.source.observePlcHead(input.did);
    if (head !== input.authority.sourcePlcHead)
      throw new MigrationError(
        "UnexpectedPlcHead",
        "Source PLC head differs from public evidence",
      );
    const now = new Date().toISOString();
    let workflow: MigrationWorkflow = {
      id: input.workflowId,
      did: input.did,
      ownerUserId: owner.userId,
      ownerEmail: owner.email.toLowerCase(),
      ownerSessionReference: input.ownerSessionId,
      handle: input.handle,
      sourcePdsUrl: input.sourcePdsUrl,
      targetPdsId: input.targetPdsId,
      targetPdsUrl: input.targetPdsUrl,
      authority: input.authority,
      phase: "owner-confirmed",
      expectedPlcHead: head,
      version: 0,
      createdAt: now,
      updatedAt: now,
    };
    await this.d.ownership.run(workflow.did, this.intent(workflow), () =>
      this.d.transact(async () => {
        workflow = {
          ...workflow,
          authorityOperationId: this.d.ownership.currentClaim!.operationId,
        };
        if (this.d.placement) {
          const saved = await this.d.placement
            .reserve(
              this.d.ownership.currentClaim!,
              "external-migration",
              requestDigest(this.intent(workflow).request),
              ["external-target-key"],
              workflow.targetPdsId,
            )
            .catch((error: unknown) => {
              if (
                error instanceof Error &&
                error.message === "PdsLifecycleIneligible"
              )
                throw new DomainError(
                  "PdsLifecycleIneligible",
                  409,
                  "The requested migration destination is unavailable",
                );
              throw error;
            });
          if (saved.public_target !== workflow.targetPdsUrl)
            throw new DomainError(
              "InvalidAccount",
              400,
              "Migration placement changed",
            );
          workflow = { ...workflow, targetPdsRevision: saved.revision };
        }
        const reservation = {
          workflowId: workflow.id,
          did: workflow.did,
          userId: owner.userId,
          sessionId: input.ownerSessionId,
          targetPdsId: workflow.targetPdsId,
          targetPdsUrl: workflow.targetPdsUrl,
          handle: workflow.handle,
          ...(workflow.targetPdsRevision !== undefined
            ? { targetPdsRevision: workflow.targetPdsRevision }
            : {}),
        };
        await this.d.start.createReservedWorkflow({ reservation, workflow });
        await this.d.ownership.checkpoint(workflow.phase, {
          workflowId: workflow.id,
        });
      }),
    );
    this.audit(workflow, "created");
    return workflow;
  }
  public async resume(
    workflowId: string,
    actor: { userId: string; sessionId: string },
  ): Promise<MigrationWorkflow> {
    const workflow = await this.d.workflows.getById(workflowId);
    if (!workflow)
      throw new MigrationError(
        "ManualRecoveryRequired",
        "Migration workflow is missing",
      );
    requireSameOwner(workflow, actor.userId);
    const owner = await this.d.accounts.getVerifiedOwner(actor);
    if (
      !owner ||
      owner.userId !== workflow.ownerUserId ||
      owner.email.toLowerCase() !== workflow.ownerEmail
    )
      throw new MigrationError(
        "OwnerBindingChanged",
        "Recent verified destination ownership changed",
      );
    if (workflow.phase === "complete" && workflow.authorityOperationId) {
      if (!(await this.d.workflows.verifyCompletion(workflow)))
        throw new DomainError(
          "InvalidAccount",
          400,
          "Migration completion evidence changed",
        );
      return workflow;
    }
    const execute = async () => {
      const current = await this.d.workflows.getById(workflowId);
      if (!current)
        throw new MigrationError(
          "ManualRecoveryRequired",
          "Migration workflow is missing",
        );
      await this.requirePlacement(current);
      await this.requireOwner(current, actor.sessionId);
      return this.execute(current, owner.email, actor.sessionId);
    };
    if (workflow.authorityOperationId)
      return this.d.ownership.resumePending(
        workflow.did,
        workflow.authorityOperationId,
        this.intent(workflow),
        execute,
      );
    if (this.d.placement)
      throw new DomainError(
        "InvalidAccount",
        400,
        "Migration operation is missing",
      );
    return this.d.ownership.run(workflow.did, this.intent(workflow), execute);
  }
  private intent(w: MigrationWorkflow) {
    return {
      kind: "external-migration",
      request: { workflowId: w.id, targetPdsUrl: w.targetPdsUrl },
    };
  }
  private async transition(
    before: MigrationWorkflow,
    after: MigrationWorkflow,
    id: string,
  ): Promise<void> {
    await this.d.transact(async () => {
      if (id === "publish-source-handoff" || id === "create-inactive-target") {
        const operation =
          id === "publish-source-handoff"
            ? after.handoffOperation
            : after.moveOperation;
        const cid =
          id === "publish-source-handoff"
            ? after.handoffOperationCid
            : after.moveOperationCid;
        if (!operation || !cid)
          throw new MigrationError(
            "InvalidCustodyInventory",
            "Confirmed fixture operation is missing",
          );
        const { sig: _signature, ...facts } =
          plc.def.operation.parse(operation);
        // Fixture confirmation is explicit provenance, not directory observation
        // or independent public migration qualification.
        await this.d.custody.recordSigned({
          id: `${after.id}:${id}`,
          did: after.did,
          cid,
          operation: facts,
          kind: "observed",
          operationId: this.d.ownership.currentClaim!.operationId,
          provenance: "synthetic-fixture",
          at: after.updatedAt,
        });
      }
      await this.d.workflows.transition(before, after, id);
      await this.d.ownership.checkpoint(after.phase, { workflowId: after.id });
    });
    this.audit(after, id);
    await this.d.checkpointObserver?.(after);
  }
  private async execute(
    initial: MigrationWorkflow,
    email: string,
    currentSessionId: string,
  ): Promise<MigrationWorkflow> {
    let w = initial;
    try {
      await this.assertHead(w);
      while (w.phase !== "complete") {
        if (moved.includes(w.phase)) await this.ensureInventory(w);
        switch (commandFor(w).kind) {
          case "freeze-source":
            await this.d.ownership.dispatch(
              {
                step: "freeze-external-source",
                target: w.sourcePdsUrl,
                method: "freeze-source",
                intent: { did: w.did },
              },
              {
                ...noExternalResult,
                send: () => this.d.source.freezeSource(w.did),
                observe: async () => {
                  const status = await this.d.source.status();
                  if (status.did !== w.did || status.head !== w.expectedPlcHead)
                    return { state: "diverged" };
                  return status.frozen
                    ? { state: "applied", result: undefined }
                    : { state: "unapplied" };
                },
              },
            );
            {
              const n = advance(w, "source-frozen");
              await this.transition(w, n, "freeze-source");
              w = n;
            }
            break;
          case "capture-snapshot":
            {
              const m = await this.d.source.captureSnapshot(w.did, w.id);
              await this.d.snapshots.save(w.id, m);
              const n = advance(w, "snapshot-ready", {
                snapshotDigest: m.carDigest,
              });
              await this.transition(w, n, "capture-snapshot");
              w = n;
            }
            break;
          case "obtain-source-handoff":
            {
              const s = await this.d.sourceHandoffSigner.signBoundHandoff({
                workflowId: w.id,
                did: w.did,
                expectedPreviousCid: w.expectedPlcHead ?? "",
                rotationAuthorityKey: w.authority.rotationAuthorityKey,
                targetPdsUrl: w.targetPdsUrl,
              });
              const n = advance(w, "handoff-journaled", {
                handoffOperation: s.operation,
                handoffOperationCid: s.cid,
              });
              await this.transition(w, n, "journal-source-handoff");
              w = n;
            }
            break;
          case "publish-source-handoff":
            {
              await this.requireOwner(w, currentSessionId);
              await this.snapshot(w);
              await this.d.target.verifySnapshotPayload(w.id);
              const handoffCid = w.handoffOperationCid;
              if (!handoffCid)
                throw new MigrationError(
                  "ManualRecoveryRequired",
                  "Journaled source handoff is missing its CID",
                );
              await this.d.ownership.dispatch(
                {
                  step: "publish-source-handoff",
                  target: w.sourcePdsUrl,
                  method: "publish-plc-operation",
                  intent: {
                    did: w.did,
                    cid: handoffCid,
                    previous: w.expectedPlcHead,
                  },
                },
                {
                  ...noExternalResult,
                  send: async () => {
                    await this.d.source.publishPlcOperation({
                      did: w.did,
                      operation: w.handoffOperation,
                      cid: handoffCid,
                      expectedPreviousCid: w.expectedPlcHead ?? "",
                    });
                  },
                  observe: async () => {
                    const head = await this.d.source.observePlcHead(w.did);
                    return head === handoffCid
                      ? { state: "applied", result: undefined }
                      : {
                          state:
                            head === w.expectedPlcHead
                              ? "unapplied"
                              : "diverged",
                        };
                  },
                },
              );
              const n = advance(w, "authority-handed-off", {
                expectedPlcHead: handoffCid,
              });
              await this.transition(w, n, "publish-source-handoff");
              w = n;
            }
            break;
          case "sign-entryway-move":
            {
              await this.assertHead(w);
              const k = await this.d.target.reserveTargetRepositoryKey(
                w.did,
                this.d.placement
                  ? async (claim, descriptor) => {
                      const saved = await this.requirePlacement(w);
                      return this.d.placement!.beginFirstDispatch(
                        claim,
                        saved!.id,
                        descriptor,
                      );
                    }
                  : undefined,
              );
              // A registry destination publishes the PLC form of its reserved
              // revision (the bare origin for a stock host), as registration,
              // arrivals and managed moves do; the stored URL stays canonical.
              const reserved = await this.requirePlacement(w);
              const revision =
                reserved &&
                (await this.d.placement!.resolve(
                  reserved.host_id,
                  reserved.revision,
                ));
              if (reserved && revision?.url !== w.targetPdsUrl)
                throw new DomainError(
                  "InvalidAccount",
                  400,
                  "Migration placement changed",
                );
              const s = await this.d.plcRotationSigner.signMigrationMove(
                {
                  workflowId: w.id,
                  did: w.did,
                  handoffOperation: w.handoffOperation,
                  targetPdsUrl: revision
                    ? registryPlcEndpoint(
                        revision.url,
                        revision.stagedIncomingMigration,
                      )
                    : w.targetPdsUrl,
                  targetRepositoryKey: k,
                  handle: w.handle,
                },
                async (operation, facts, cid) => {
                  await this.d.transact(async () => {
                    await this.requireOwner(w, currentSessionId);
                    await this.d.custody.recordSigned({
                      id: crypto.randomUUID(),
                      did: w.did,
                      cid,
                      operation: facts,
                      kind: "signed",
                      operationId: this.d.ownership.currentClaim!.operationId,
                      provenance: "synthetic-fixture",
                      at: new Date().toISOString(),
                    });
                    const next = advance(w, "move-journaled", {
                      moveOperation: operation,
                      moveOperationCid: cid,
                      targetRepositoryKey: k,
                    });
                    await this.d.workflows.transition(
                      w,
                      next,
                      "journal-entryway-move",
                    );
                    await this.d.ownership.checkpoint(next.phase, {
                      workflowId: w.id,
                    });
                  });
                },
              );
              const n = advance(w, "move-journaled", {
                moveOperation: s.operation,
                moveOperationCid: s.cid,
                targetRepositoryKey: k,
              });
              // The signed operation and custody event already committed together.
              this.audit(n, "journal-entryway-move");
              await this.d.checkpointObserver?.(n);
              w = n;
            }
            break;
          case "create-inactive-target":
            await this.requireOwner(w, currentSessionId);
            await this.snapshot(w);
            await this.d.target.verifySnapshotPayload(w.id);
            await this.assertHead(w);
            await this.d.target.createInactiveTarget({
              did: w.did,
              handle: w.handle,
              operation: w.moveOperation,
            });
            {
              const n = advance(w, "target-created");
              await this.transition(w, n, "create-inactive-target");
              w = n;
            }
            break;
          case "import-repository":
            await this.snapshot(w);
            await this.d.target.importRepository({
              did: w.did,
              workflowId: w.id,
              expectedPlcHead: w.moveOperationCid ?? "",
              expectedRepositoryKey: w.targetRepositoryKey ?? "",
            });
            {
              const n = advance(w, "repo-imported");
              await this.transition(w, n, "import-repository");
              w = n;
            }
            break;
          case "import-blobs":
            await this.snapshot(w);
            await this.d.target.importBlobs({
              did: w.did,
              workflowId: w.id,
              expectedPlcHead: w.moveOperationCid ?? "",
            });
            {
              const n = advance(w, "blobs-imported");
              await this.transition(w, n, "import-blobs");
              w = n;
            }
            break;
          case "verify-target":
            {
              const m = await this.snapshot(w);
              await this.d.target.verifyInactiveTarget({
                did: w.did,
                manifest: m,
                workflowId: w.id,
                expectedPlcHead: w.moveOperationCid ?? "",
                expectedRepositoryKey: w.targetRepositoryKey ?? "",
              });
              const n = advance(w, "target-ready");
              await this.transition(w, n, "verify-target");
              w = n;
            }
            break;
          case "complete-binding":
            await this.requireOwner(w, currentSessionId);
            await this.assertHead(w);
            {
              const n = advance(w, "account-bound");
              await this.d.transact(async () => {
                await this.d.accounts.finalizeImportedAccount({
                  workflowId: w.id,
                  did: w.did,
                  userId: w.ownerUserId,
                  email,
                  handle: w.handle,
                  pdsId: w.targetPdsId,
                  pdsUrl: w.targetPdsUrl,
                  ...(w.targetPdsRevision !== undefined
                    ? { pdsRevision: w.targetPdsRevision }
                    : {}),
                });
                await this.d.workflows.transition(
                  w,
                  n,
                  "finalize-account-binding",
                );
                await this.d.ownership.checkpoint(n.phase, {
                  workflowId: n.id,
                });
              });
              this.audit(n, "finalize-account-binding");
              await this.d.checkpointObserver?.(n);
              w = n;
            }
            break;
          case "activate-target":
            await this.requireOwner(w, currentSessionId);
            await this.assertHead(w);
            await this.d.target.activateTarget(w.did, w.moveOperationCid ?? "");
            {
              const n = advance(w, "complete");
              await this.d.transact(async () => {
                await this.d.accounts.activateImportedAccount({
                  workflowId: w.id,
                  did: w.did,
                  userId: w.ownerUserId,
                });
                await this.d.workflows.transition(w, n, "activate-target");
                await this.d.ownership.checkpoint(
                  "complete",
                  { workflowId: n.id },
                  false,
                );
              });
              this.audit(n, "activate-target");
              await this.d.checkpointObserver?.(n);
              w = n;
            }
            break;
          case "manual-recovery":
            return w;
        }
      }
      return w;
    } catch (error: unknown) {
      if (
        error instanceof FixtureCheckpointPause ||
        error instanceof DomainError
      )
        throw error;
      // A transport error after a durable dispatch is uncertain even when its
      // stable code is a migration error. Keep the saved command reachable so
      // verified operator recovery can invoke its operation-specific observer.
      if (await this.d.ownership.pendingExternal(w.did)) {
        await this.d.workflows.markRetryable({
          ...w,
          stableErrorCode: "RetryPending",
        });
        throw new DomainError(
          "OperationRecoveryRequired",
          409,
          "An external migration request is pending. Contact the operator for verified recovery, then retry the saved migration.",
        );
      }
      if (!(error instanceof MigrationError)) {
        await this.d.workflows.markRetryable({
          ...w,
          stableErrorCode: "RetryPending",
        });
        this.audit(w, "retry-pending");
        throw error;
      }
      const blocked: MigrationWorkflow = {
        ...w,
        phase: "manual-recovery-required",
        stableErrorCode: error.code,
        version: w.version + 1,
        updatedAt: new Date().toISOString(),
      };
      await this.d.workflows.markManualRecovery(blocked);
      this.audit(blocked, "manual-recovery-required");
      throw error;
    }
  }
  private async requirePlacement(w: MigrationWorkflow) {
    if (
      w.authorityOperationId !== undefined &&
      w.authorityOperationId !== this.d.ownership.currentClaim!.operationId
    )
      throw new DomainError(
        "InvalidAccount",
        400,
        "Migration operation changed",
      );
    if (!this.d.placement) {
      if (w.targetPdsRevision !== undefined)
        throw new DomainError(
          "InvalidAccount",
          400,
          "Migration placement unavailable",
        );
      return undefined;
    }
    const saved = await this.d.placement.read(this.d.ownership.currentClaim!);
    if (
      w.authorityOperationId !== this.d.ownership.currentClaim!.operationId ||
      !saved ||
      saved.purpose !== "external-migration" ||
      saved.host_id !== w.targetPdsId ||
      saved.public_target !== w.targetPdsUrl ||
      saved.revision !== w.targetPdsRevision ||
      saved.intent !== requestDigest(this.intent(w).request) ||
      !["reserved", "dispatched"].includes(saved.state)
    )
      throw new DomainError(
        "InvalidAccount",
        400,
        "Migration placement changed",
      );
    return saved;
  }
  private async assertHead(w: MigrationWorkflow): Promise<void> {
    const observed = await this.d.source.observePlcHead(w.did);
    const accepted =
      w.phase === "handoff-journaled" || w.phase === "move-journaled"
        ? [w.expectedPlcHead, w.handoffOperationCid, w.moveOperationCid]
        : moved.includes(w.phase)
          ? [w.moveOperationCid]
          : [w.expectedPlcHead];
    if (!accepted.includes(observed))
      throw new MigrationError(
        "UnexpectedPlcHead",
        "Observed PLC head differs from recorded workflow intent",
      );
  }
  private async requireOwner(
    w: MigrationWorkflow,
    sessionId: string,
  ): Promise<void> {
    const owner = await this.d.accounts.getVerifiedOwner({
      userId: w.ownerUserId,
      sessionId,
    });
    if (
      !owner ||
      owner.userId !== w.ownerUserId ||
      owner.email.toLowerCase() !== w.ownerEmail
    )
      throw new MigrationError(
        "OwnerBindingChanged",
        "Verified owner session is no longer current",
      );
  }
  private async snapshot(w: MigrationWorkflow) {
    const m = await this.d.snapshots.getManifest(w.id);
    if (!m)
      throw new MigrationError(
        "MissingSnapshot",
        "Durable migration snapshot is missing",
      );
    if (m.carDigest !== w.snapshotDigest)
      throw new MigrationError(
        "SnapshotDigestMismatch",
        "Snapshot digest no longer matches the workflow",
      );
    return m;
  }
  private audit(w: MigrationWorkflow, event: string): void {
    this.d.audit({ workflowId: w.id, event, phase: w.phase });
  }
  private async ensureInventory(workflow: MigrationWorkflow): Promise<void> {
    if (!workflow.targetRepositoryKey)
      throw new MigrationError(
        "InvalidCustodyInventory",
        "Target repository key is missing",
      );
    const publicKey = (
      keyReference: string,
      purpose: "source-recovery" | "entryway-plc" | "pds-repository",
      custodian: "user" | "entryway" | "pds",
    ): PublicKeyInventoryItem => ({
      keyReference,
      purpose,
      custodian,
      algorithm: publicKeyAlgorithm(keyReference),
      fingerprint: `sha256:${createHash("sha256").update(keyReference).digest("hex")}`,
      lifecycle: "active",
      provenance: "synthetic-fixture",
    });
    await this.d.custody.save({
      did: workflow.did,
      keys: [
        publicKey(
          workflow.authority.sourceRecoveryKey,
          "source-recovery",
          "user",
        ),
        publicKey(
          workflow.authority.rotationAuthorityKey,
          "entryway-plc",
          "entryway",
        ),
        publicKey(workflow.targetRepositoryKey, "pds-repository", "pds"),
        this.d.oauthIssuerKey,
      ],
    });
  }
}

import { randomUUID } from "node:crypto";
import { registryProtectedResource } from "../../pds/registry-resource.js";
import { registryPlcEndpoint } from "../../plc/policy.js";
import { PlcError } from "../../plc/errors.js";
import { DomainError } from "../../accounts/errors.js";
import { and, eq, or } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type { PdsHostRevision } from "../pds-registry.port.js";
import type { PdsRegistryKeyring } from "../pds-registry-crypto.js";
import {
  pdsRegistryManifest,
  type PdsRegistryPublicTrust,
} from "../pds-registry-manifest.js";
import { hasPdsPolicyEvidence } from "./pds-registry-enrollment.js";
import { createPdsRegistry } from "./pds-registry.js";
import { createPdsHealthStore } from "./pds-health.js";
import { createPdsLifecycle } from "./pds-lifecycle.js";
import { createOperationOwnershipStore } from "./operation-ownership.js";
import type {
  ExternalAttemptInput,
  OperationClaim,
} from "../operation-ownership.port.js";

export const managedMigrationTargetSteps = ["managed-migration:v1"] as const;
const managedMigrationExact = new Set([
  "target-freeze",
  "target-activate",
  "import-repository",
  "resign-imported-root",
]);
type Reservation = StoredRow<"pds_placement_reservations">;
function targetStep(steps: string[], step: string): boolean {
  if (steps.length === 1 && steps[0] === managedMigrationTargetSteps[0])
    return (
      managedMigrationExact.has(step) ||
      /^(?:reserve-target-key|reserve-target-kem-key|create-target|import-blob):[^:]+$/.test(
        step,
      )
    );
  return steps.includes(step);
}

/** The saved reservation must be the exact tuple the dispatch names, with a
 * compatible dispatch input; any other shape is a placement conflict. */
function firstDispatchRequest(
  saved: Reservation | undefined,
  reservationId: string,
  input: ExternalAttemptInput,
) {
  if (
    saved?.id !== reservationId ||
    (saved.target !== input.target && saved.public_target !== input.target)
  )
    throw new Error("PdsPlacementConflict");
  if (saved.state === "released")
    throw new DomainError(
      "OperationNoLongerPending",
      409,
      "The saved destination reservation was released",
    );
  const targetSteps: unknown = JSON.parse(saved.target_steps);
  if (
    !Array.isArray(targetSteps) ||
    !targetSteps.every((step) => typeof step === "string") ||
    !targetStep(targetSteps, input.step)
  )
    throw new Error("PdsPlacementConflict");
  const dispatchInput = JSON.stringify([
    input.step,
    input.target,
    input.method,
    input.intentDigest,
  ]);
  if (
    saved.state !== "reserved" &&
    saved.dispatch_input !== null &&
    saved.dispatch_input !== dispatchInput
  )
    throw new Error("PdsPlacementConflict");
  return { reservation: saved, targetSteps, dispatchInput };
}

function plcEndpointOf(revision: PdsHostRevision): string | null {
  try {
    return registryPlcEndpoint(
      revision.publicUrl,
      revision.stagedIncomingMigration,
    );
  } catch (error) {
    // A non-origin URL cannot appear in a PLC document.
    if (error instanceof PlcError && error.code === "InvalidPlcOperation")
      return null;
    throw error;
  }
}

/** Internal placement authority. Every operation below uses the same physical
 * transaction and authority lock as lifecycle and operation ownership. */
export function createPdsPlacement(
  db: DatabaseExecutor,
  publicTrust: () => PdsRegistryPublicTrust,
  verifierPolicy: (revision: PdsHostRevision) => string | undefined,
  keyring?: PdsRegistryKeyring,
) {
  const registry = createPdsRegistry(db, keyring, publicTrust);
  const lifecycle = createPdsLifecycle(
    db,
    registry,
    createPdsHealthStore(db),
    publicTrust,
    verifierPolicy,
  );
  const reservations = db.tables.pds_placement_reservations;
  const ownership = createOperationOwnershipStore(db);
  async function find(operationId: string) {
    return (
      await db.read("pds_placement_reservations", {
        where: eq(reservations.operation_id, operationId),
        limit: 1,
      })
    )[0];
  }
  async function hasPriorTarget(
    reservation: NonNullable<Awaited<ReturnType<typeof find>>>,
    steps: string[],
  ) {
    const external = db.tables.external_operation_attempts;
    const attempts = await db.read("external_operation_attempts", {
      where: and(
        eq(external.operation_id, reservation.operation_id),
        or(
          eq(external.target, reservation.target),
          eq(external.target, reservation.public_target),
        ),
      ),
    });
    return attempts.some((attempt) => targetStep(steps, attempt.step));
  }
  async function markRefused(
    reservation: NonNullable<Awaited<ReturnType<typeof find>>>,
    dispatchInput?: string,
  ) {
    await db.update(
      "pds_placement_reservations",
      {
        state: "refused",
        ...(dispatchInput ? { dispatch_input: dispatchInput } : {}),
      },
      eq(reservations.id, reservation.id),
    );
    await db.update(
      "authority_operations",
      {
        pending: true,
        phase: "placement-refused",
        last_error_code: "PdsLifecycleIneligible",
        updated_at: await db.databaseTime(),
      },
      eq(db.tables.authority_operations.id, reservation.operation_id),
    );
  }
  async function firstAttempt(claim: OperationClaim, reservation: Reservation) {
    if (!reservation.first_attempt_id) throw new Error("PdsPlacementConflict");
    const attempt = await ownership.readExternalById(
      claim,
      reservation.first_attempt_id,
    );
    if (!attempt) throw new Error("PdsPlacementConflict");
    return attempt;
  }
  /** The reserved revision is still the host's eligible active revision. */
  async function hostAdmissible(reservation: Reservation): Promise<boolean> {
    try {
      const host = (await lifecycle.candidates(reservation.host_id))[0];
      return host?.activeRevision === reservation.revision;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== "PdsLifecycleIneligible"
      )
        throw error;
      return false;
    }
  }
  return {
    async select() {
      return (await lifecycle.candidates())[0]?.hostId;
    },
    async choices() {
      return db.transact(async () => {
        const hosts = await lifecycle.candidates();
        const choices = [];
        for (const host of hosts) {
          if (host.activeRevision === null) continue;
          const revision = await registry.readHostRevision(
            host.hostId,
            host.activeRevision,
          );
          if (revision)
            choices.push({ id: revision.hostId, url: revision.publicUrl });
        }
        return choices;
      });
    },
    async offer(hostId?: string, expectedRevision?: number) {
      return db.transact(async () => {
        const host = (await lifecycle.candidates(hostId))[0];
        if (
          typeof host?.activeRevision !== "number" ||
          (expectedRevision !== undefined &&
            host.activeRevision !== expectedRevision)
        )
          throw new Error("PdsLifecycleIneligible");
        const revision = await registry.readHostRevision(
          host.hostId,
          host.activeRevision,
        );
        if (!revision) throw new Error("PdsLifecycleIneligible");
        return {
          id: revision.hostId,
          url: revision.publicUrl,
          revision: revision.revision,
          stagedIncomingMigration: revision.stagedIncomingMigration,
        };
      });
    },
    async resolve(hostId: string, revision?: number) {
      if (
        revision !== undefined &&
        (!Number.isSafeInteger(revision) || revision < 1)
      )
        return undefined;
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        const version = revision ?? host?.activeRevision;
        if (!version) return undefined;
        const saved = await registry.readHostRevision(hostId, version);
        return saved
          ? {
              id: saved.hostId,
              did: saved.serviceDid,
              url: saved.publicUrl,
              internalUrl: saved.internalUrl,
              revision: saved.revision,
              stagedIncomingMigration: saved.stagedIncomingMigration,
            }
          : undefined;
      });
    },
    async resolveAssociated(hostId: string, version: number) {
      if (!Number.isSafeInteger(version) || version < 1) return undefined;
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        const revision = await registry.readHostRevision(hostId, version);
        const [event] = await db.read("pds_host_enrollment_events", {
          where: and(
            eq(db.tables.pds_host_enrollment_events.host_id, hostId),
            eq(db.tables.pds_host_enrollment_events.revision, version),
            or(
              eq(db.tables.pds_host_enrollment_events.kind, "associate"),
              eq(db.tables.pds_host_enrollment_events.kind, "promote"),
            ),
          ),
        });
        if (host?.association !== "associated" || !revision || !event)
          return undefined;
        return {
          id: revision.hostId,
          did: revision.serviceDid,
          url: revision.publicUrl,
          internalUrl: revision.internalUrl,
          revision: revision.revision,
        };
      });
    },
    async resolveLiveAssociated(hostId: string, version: number) {
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        if (!host || host.lifecycle === "retired") return undefined;
        return this.resolveAssociated(hostId, version);
      });
    },
    /**
     * Settled account facts follow the host: a row saved under any evidenced
     * revision of a live associated host resolves to the host's active
     * revision. Saved work never uses this; it stays pinned (resolveMigration,
     * resolveAuthenticated).
     */
    async resolveCurrent(hostId: string, savedRevision: number) {
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          host.activeRevision === null ||
          !Number.isSafeInteger(savedRevision) ||
          savedRevision < 1 ||
          savedRevision > host.activeRevision
        )
          return undefined;
        const [saved] = await db.read("pds_host_enrollment_events", {
          where: and(
            eq(db.tables.pds_host_enrollment_events.host_id, hostId),
            eq(db.tables.pds_host_enrollment_events.revision, savedRevision),
            or(
              eq(db.tables.pds_host_enrollment_events.kind, "associate"),
              eq(db.tables.pds_host_enrollment_events.kind, "promote"),
            ),
          ),
          limit: 1,
        });
        if (!saved) return undefined;
        return this.resolveAssociated(hostId, host.activeRevision);
      });
    },
    /** resolveCurrent plus the full pinned authorization of the active revision. */
    async resolveAuthenticatedCurrent(
      hostId: string,
      savedRevision: number,
      actualPolicy: (revision: PdsHostRevision) => string | undefined,
    ) {
      return db.transact(async () => {
        const current = await this.resolveCurrent(hostId, savedRevision);
        if (!current) return undefined;
        return this.resolveAuthenticated(
          hostId,
          current.revision,
          actualPolicy,
        );
      });
    },
    /** The serving revision of each live associated host. */
    async associatedResources() {
      return db.transact(async () => {
        const result: {
          id: string;
          did: string;
          url: string;
          internalUrl: string;
          revision: number;
          protectedResource: string;
          /** Null when the host's URL cannot appear in a PLC document. */
          plcEndpoint: string | null;
        }[] = [];
        for (const host of await registry.listHosts()) {
          if (
            host.association !== "associated" ||
            host.lifecycle === "retired" ||
            host.activeRevision === null
          )
            continue;
          const resource = await this.resolveAssociated(
            host.hostId,
            host.activeRevision,
          );
          if (!resource) continue;
          const revision = await registry.readHostRevision(
            host.hostId,
            host.activeRevision,
          );
          if (!revision) throw new Error("PdsHostRevisionConflict");
          result.push({
            ...resource,
            protectedResource: registryProtectedResource(
              revision.publicUrl,
              revision.stagedIncomingMigration,
            ),
            plcEndpoint: plcEndpointOf(revision),
          });
        }
        return result;
      });
    },
    async verifyCallback(
      hostId: string,
      version: number,
      publicUrl: string,
      token: string,
    ) {
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          host.activeRevision !== version
        )
          return false;
        const saved = await this.resolveLiveAssociated(hostId, version);
        if (saved?.url !== publicUrl) return false;
        return registry.verifyInbound(hostId, version, token);
      });
    },
    async resolveAuthenticated(
      hostId: string,
      version: number,
      actualPolicy: (revision: PdsHostRevision) => string | undefined,
    ) {
      if (
        typeof actualPolicy !== "function" ||
        !Number.isSafeInteger(version) ||
        version < 1
      )
        return undefined;
      return db.transact(async () => {
        const host = await registry.readHost(hostId);
        const revision = await registry.readHostRevision(hostId, version);
        const [policy] = await db.read("pds_host_verifier_policies", {
          where: eq(db.tables.pds_host_verifier_policies.host_id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          !revision ||
          !policy ||
          policy.revision !== version ||
          policy.fingerprint !== verifierPolicy(revision) ||
          policy.fingerprint !== actualPolicy(revision)
        )
          return undefined;
        const manifest = await registry.readManifest(hostId, version);
        const expected = pdsRegistryManifest(revision, publicTrust());
        if (
          !manifest ||
          manifest.fingerprint !== expected.fingerprint ||
          JSON.stringify(manifest.manifest) !==
            JSON.stringify(expected.manifest) ||
          !(await hasPdsPolicyEvidence(
            db,
            hostId,
            version,
            manifest.fingerprint,
            policy,
          ))
        )
          return undefined;
        return {
          id: revision.hostId,
          did: revision.serviceDid,
          url: revision.publicUrl,
          internalUrl: revision.internalUrl,
          revision: revision.revision,
        };
      });
    },
    async eligible(hostId: string, revision: number) {
      try {
        const [host] = await lifecycle.candidates(hostId);
        return host?.activeRevision === revision;
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "PdsLifecycleIneligible"
        )
          return false;
        throw error;
      }
    },
    async resolveMigration(hostId: string, revision: number) {
      if (!Number.isSafeInteger(revision) || revision < 1) return undefined;
      return db.transact(async () => {
        const saved = await registry.readHostRevision(hostId, revision);
        if (!saved) return undefined;
        const adminPassword = await registry.readOutbound(hostId, revision);
        return {
          id: saved.hostId,
          url: saved.publicUrl,
          internalUrl: saved.internalUrl,
          did: saved.serviceDid,
          stagedIncomingMigration: saved.stagedIncomingMigration,
          adminPassword,
        };
      });
    },
    async read(claim: OperationClaim) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        return find(claim.operationId);
      });
    },
    async reserve(
      claim: OperationClaim,
      purpose: string,
      intent: string,
      targetSteps: readonly string[],
      requestedHostId?: string,
    ) {
      if (
        !purpose ||
        purpose.length > 128 ||
        !/^[a-f0-9]{64}$/.test(intent) ||
        !targetSteps.length ||
        targetSteps.some((step) => !step || step.length > 128) ||
        new Set(targetSteps).size !== targetSteps.length ||
        (purpose === "managed-migration" &&
          (targetSteps.length !== 1 ||
            targetSteps[0] !== managedMigrationTargetSteps[0])) ||
        (purpose !== "managed-migration" &&
          targetSteps.includes(managedMigrationTargetSteps[0])) ||
        (requestedHostId !== undefined && !requestedHostId)
      )
        throw new Error("InvalidPdsPlacementRequest");
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const steps = JSON.stringify(
          [...targetSteps].sort((a, b) => Number(a > b) - Number(a < b)),
        );
        const existing = await find(claim.operationId);
        if (existing) {
          if (
            existing.purpose !== purpose ||
            existing.intent !== intent ||
            existing.target_steps !== steps ||
            existing.requested_host_id !== (requestedHostId ?? null)
          )
            throw new Error("PdsPlacementConflict");
          return existing;
        }
        const host = (await lifecycle.candidates(requestedHostId))[0];
        if (typeof host?.activeRevision !== "number")
          throw new Error("PdsLifecycleIneligible");
        const revision = await registry.readHostRevision(
          host.hostId,
          host.activeRevision,
        );
        if (!revision) throw new Error("PdsPlacementConflict");
        const reservation = {
          id: randomUUID(),
          operation_id: claim.operationId,
          purpose,
          intent,
          requested_host_id: requestedHostId ?? null,
          host_id: host.hostId,
          revision: host.activeRevision,
          target: revision.internalUrl,
          public_target: revision.publicUrl,
          target_steps: steps,
          state: "reserved",
          created_at: await db.databaseTime(),
        };
        await db.insert("pds_placement_reservations", reservation);
        return reservation;
      });
    },
    async finishUnusedUnboundKey(claim: OperationClaim) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const [operation] = await db.read("authority_operations", {
          where: eq(db.tables.authority_operations.id, claim.operationId),
        });
        const saved = await find(claim.operationId);
        const attempts = await db.read("external_operation_attempts", {
          where: eq(
            db.tables.external_operation_attempts.operation_id,
            claim.operationId,
          ),
          limit: 1,
        });
        if (
          operation?.kind !== "unbound-key" ||
          attempts.length ||
          (saved &&
            (saved.purpose !== "unbound-key" ||
              !["reserved", "refused", "released"].includes(saved.state)))
        )
          throw new Error("PdsPlacementConflict");
        if (saved && saved.state !== "released")
          await db.update(
            "pds_placement_reservations",
            { state: "released" },
            eq(reservations.id, saved.id),
          );
        await db.update(
          "authority_operations",
          {
            pending: false,
            phase: "unbound-key-unused",
            updated_at: await db.databaseTime(),
          },
          eq(db.tables.authority_operations.id, claim.operationId),
        );
      });
    },
    async releaseUnused(claim: OperationClaim, reservationId: string) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const saved = await find(claim.operationId);
        if (saved?.id !== reservationId)
          throw new Error("PdsPlacementConflict");
        if (saved.state === "released") return "already-released" as const;
        if (!["reserved", "refused"].includes(saved.state))
          throw new Error("PdsPlacementConflict");
        const attempts = db.tables.external_operation_attempts;
        const recorded = await db.read("external_operation_attempts", {
          where: eq(attempts.operation_id, claim.operationId),
        });
        const revisions = await db.read("pds_host_revisions", {
          where: eq(db.tables.pds_host_revisions.host_id, saved.host_id),
        });
        const canonical = (value: string) => {
          try {
            return new URL(value).href;
          } catch {
            return value;
          }
        };
        const aliases = new Set(
          [
            saved.target,
            saved.public_target,
            ...revisions.flatMap((revision) => [
              revision.public_url,
              revision.internal_url,
            ]),
          ].map(canonical),
        );
        const unrelatedSource = (step: string, method: string) =>
          (saved.purpose === "incoming-arrival" &&
            step === "incoming-handoff" &&
            method === "com.atproto.identity.submitPlcOperation") ||
          (saved.purpose === "managed-migration" &&
            ["source-freeze", "source-retain"].includes(step) &&
            method === "com.atproto.admin.updateSubjectStatus");
        if (
          recorded.some(
            (attempt) =>
              attempt.state !== "acknowledged" ||
              aliases.has(canonical(attempt.target)) ||
              !unrelatedSource(attempt.step, attempt.method),
          )
        )
          throw new Error("PdsPlacementConflict");
        await db.update(
          "pds_placement_reservations",
          { state: "released" },
          eq(reservations.id, reservationId),
        );
        return "released" as const;
      });
    },
    /** Ends a registration a refusal stopped before anything was sent: the
     * reservation, once refused, is released by the unused-reservation rule
     * and the operation stops being pending. Its admission stays until the
     * owner's own release completes the operation and retires the admission,
     * as for every operation; until then a later request for the same email
     * can find and take it over. The caller removes what it saved for the
     * signup, in the same transaction. Without a reservation id, the
     * operation must hold no reservation. */
    async settleRefused(claim: OperationClaim, reservationId?: string) {
      await db.transact(async () => {
        await db.assertOperationFence(claim);
        if (reservationId === undefined) {
          if (await find(claim.operationId))
            throw new Error("PdsPlacementConflict");
        } else await this.releaseUnused(claim, reservationId);
        await db.update(
          "authority_operations",
          {
            pending: false,
            phase: "placement-refused",
            updated_at: await db.databaseTime(),
          },
          eq(db.tables.authority_operations.id, claim.operationId),
        );
      });
    },
    /** Releases the reservation of a managed move that has not started. Every
     * attempt recorded for the operation must be a settled `probe-target` read
     * of the reservation's own target: anything else may have left an
     * obligation on a PDS, and is a placement conflict that changes nothing. */
    async releaseUnstarted(claim: OperationClaim, reservationId: string) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const saved = await find(claim.operationId);
        if (
          saved?.id !== reservationId ||
          saved.purpose !== "managed-migration"
        )
          throw new Error("PdsPlacementConflict");
        if (saved.state === "released") return "already-released" as const;
        if (!["reserved", "refused"].includes(saved.state))
          throw new Error("PdsPlacementConflict");
        const attempts = db.tables.external_operation_attempts;
        const recorded = await db.read("external_operation_attempts", {
          where: eq(attempts.operation_id, claim.operationId),
        });
        if (
          recorded.some(
            (attempt) =>
              attempt.step !== "probe-target" ||
              attempt.method !== "com.atproto.admin.getAccountInfo" ||
              !["acknowledged", "rejected"].includes(attempt.state) ||
              (attempt.target !== saved.target &&
                attempt.target !== saved.public_target),
          )
        )
          throw new Error("PdsPlacementConflict");
        await db.update(
          "pds_placement_reservations",
          { state: "released" },
          eq(reservations.id, reservationId),
        );
        return "released" as const;
      });
    },
    async preflight(claim: OperationClaim, reservationId: string) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const reservation = await find(claim.operationId);
        if (reservation?.id !== reservationId)
          throw new Error("PdsPlacementConflict");
        if (reservation.state === "refused") return "refused" as const;
        if (reservation.state === "released") return "released" as const;
        if (reservation.state !== "reserved") return "prior-dispatch" as const;
        const steps: unknown = JSON.parse(reservation.target_steps);
        if (
          !Array.isArray(steps) ||
          !steps.every((step) => typeof step === "string")
        )
          throw new Error("PdsPlacementConflict");
        if (await hasPriorTarget(reservation, steps))
          return "prior-dispatch" as const;
        if (reservation.purpose === "managed-migration") {
          const external = db.tables.external_operation_attempts;
          const reads = await db.read("external_operation_attempts", {
            where: and(
              eq(external.operation_id, claim.operationId),
              eq(external.step, "probe-target"),
            ),
          });
          if (reads.some((attempt) => attempt.state === "recovery-approved"))
            return "read-recovery" as const;
          if (
            reads.some(
              (attempt) =>
                attempt.state !== "acknowledged" &&
                attempt.state !== "rejected",
            )
          )
            return "prior-dispatch" as const;
        }
        try {
          const [host] = await lifecycle.candidates(reservation.host_id);
          if (host?.activeRevision === reservation.revision)
            return "eligible" as const;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            error.message !== "PdsLifecycleIneligible"
          )
            throw error;
        }
        await markRefused(reservation);
        return "refused" as const;
      });
    },
    async beginSourceHandoff(
      claim: OperationClaim,
      reservationId: string,
      input: ExternalAttemptInput,
    ) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const saved = await find(claim.operationId);
        if (
          saved?.id !== reservationId ||
          saved.purpose !== "incoming-arrival" ||
          input.step !== "incoming-handoff" ||
          input.method !== "com.atproto.identity.submitPlcOperation"
        )
          throw new Error("PdsPlacementConflict");
        const disposition = await this.preflight(claim, reservationId);
        if (disposition === "refused") return { kind: "refused" as const };
        if (disposition === "released")
          throw new DomainError(
            "OperationNoLongerPending",
            409,
            "The saved destination reservation was released",
          );
        if (disposition !== "eligible")
          return { kind: "prior-dispatch" as const };
        const attempt = await ownership.beginExternal(claim, input);
        return { kind: "dispatched" as const, attempt };
      });
    },
    async beginTargetRead(
      claim: OperationClaim,
      reservationId: string,
      input: ExternalAttemptInput,
    ) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const saved = await find(claim.operationId);
        if (
          saved?.id !== reservationId ||
          saved.purpose !== "managed-migration" ||
          input.step !== "probe-target" ||
          input.method !== "com.atproto.admin.getAccountInfo" ||
          (input.target !== saved.target &&
            input.target !== saved.public_target)
        )
          throw new Error("PdsPlacementConflict");
        const disposition = await this.preflight(claim, reservationId);
        if (disposition === "refused") return { kind: "refused" as const };
        if (disposition === "released")
          throw new DomainError(
            "OperationNoLongerPending",
            409,
            "The saved destination reservation was released",
          );
        if (disposition !== "eligible")
          return { kind: "prior-dispatch" as const };
        const attempt = await ownership.beginExternal(claim, input);
        return { kind: "dispatched" as const, attempt };
      });
    },
    async beginFirstDispatch(
      claim: OperationClaim,
      reservationId: string,
      input: ExternalAttemptInput,
    ) {
      return db.transact(async () => {
        await db.assertOperationFence(claim);
        const saved = await find(claim.operationId);
        const { reservation, targetSteps, dispatchInput } =
          firstDispatchRequest(saved, reservationId, input);
        if (reservation.state === "refused")
          return { kind: "refused" as const };
        if (reservation.state === "dispatched")
          return {
            kind: "existing" as const,
            attempt: await firstAttempt(claim, reservation),
          };
        if (reservation.state !== "reserved")
          throw new Error("PdsPlacementConflict");
        if (await hasPriorTarget(reservation, targetSteps))
          return { kind: "prior-dispatch" as const };

        const admissible = await hostAdmissible(reservation);
        if (!admissible) {
          await markRefused(reservation, dispatchInput);
          return { kind: "refused" as const };
        }
        const attempt = await ownership.beginExternal(claim, input);
        await db.update(
          "pds_placement_reservations",
          {
            state: "dispatched",
            dispatch_input: dispatchInput,
            first_attempt_id: attempt.id,
          },
          eq(reservations.id, reservation.id),
        );
        return { kind: "dispatched" as const, attempt };
      });
    },
  };
}

/** Account writers must use the exact tuple reserved by their current operation.
 * Reservation creation may validate before dispatch; account insertion may not. */
export function placementClaimVerifier(
  placement: Pick<ReturnType<typeof createPdsPlacement>, "read">,
  ownership: { readonly currentClaim: OperationClaim | null },
) {
  return async (
    row: { pdsId: string; pdsUrl?: string; pdsRevision?: number },
    state: "reserved" | "dispatched" = "dispatched",
  ) => {
    const claim = ownership.currentClaim;
    if (!claim) return false;
    const saved = await placement.read(claim);
    return Boolean(
      saved?.state === state &&
      saved.host_id === row.pdsId &&
      saved.public_target === row.pdsUrl &&
      saved.revision === row.pdsRevision,
    );
  };
}

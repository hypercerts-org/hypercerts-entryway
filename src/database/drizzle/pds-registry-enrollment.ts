import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type {
  PdsCredentialRegistryStore,
  PdsHost,
  PdsRegistryStore,
} from "../pds-registry.port.js";
import type {
  PdsOutboundCheckStore,
  PdsOutboundReceipt,
} from "../pds-registry-checks.port.js";
import { equalSecret } from "../../secret-equality.js";
import {
  assertFreshPdsEnrollment,
  assertNoUnfinishedImport,
  assertNoUnfinishedModeWork,
  sameHostInboundDigest,
  unfinishedModeWork,
} from "./pds-registry-enrollment-guard.js";

function receiptSnapshot(receipt: PdsOutboundReceipt) {
  const {
    revision,
    direction,
    receiptId,
    generation,
    manifestFingerprint,
    verifierVersion,
    verifierPolicyFingerprint,
    verifierPolicyGeneration,
    observedAt,
    completedAt,
    expiresAt,
    expired,
    publicDidOk,
    internalDidOk,
    publicMetadataOk,
    internalMetadataOk,
    adminAttempted,
    adminOk,
    reason,
  } = receipt;
  return {
    revision,
    direction,
    receiptId,
    generation,
    manifestFingerprint,
    verifierVersion,
    verifierPolicyFingerprint,
    verifierPolicyGeneration,
    observedAt,
    completedAt,
    expiresAt,
    expired,
    publicDidOk,
    internalDidOk,
    publicMetadataOk,
    internalMetadataOk,
    adminAttempted,
    adminOk,
    reason,
  };
}
/** Shared live trust check for placement and outbound authentication. */
export async function hasPdsPolicyEvidence(
  db: DatabaseExecutor,
  hostId: string,
  revision: number,
  manifestFingerprint: string,
  policy: { generation: number; fingerprint: string },
): Promise<boolean> {
  const events = db.tables.pds_host_enrollment_events;
  const evidence = await db.read("pds_host_enrollment_events", {
    where: and(
      eq(events.host_id, hostId),
      eq(events.revision, revision),
      eq(events.policy_generation, policy.generation),
      or(
        eq(events.kind, "associate"),
        eq(events.kind, "promote"),
        eq(events.kind, "reauthorize"),
      ),
    ),
    limit: 2,
  });
  const [event] = evidence;
  if (
    evidence.length !== 1 ||
    event?.manifest_fingerprint !== manifestFingerprint
  )
    return false;
  try {
    const parsed: unknown = JSON.parse(event.receipt_snapshot);
    if (!parsed || typeof parsed !== "object") return false;
    const receipt = parsed as Record<string, unknown>;
    return (
      receipt.receiptId === event.receipt_id &&
      receipt.direction === "entryway-to-pds" &&
      receipt.verifierVersion === 1 &&
      receipt.generation === event.generation &&
      receipt.revision === revision &&
      receipt.manifestFingerprint === manifestFingerprint &&
      receipt.verifierPolicyGeneration === policy.generation &&
      receipt.verifierPolicyFingerprint === policy.fingerprint &&
      receipt.reason === "ok" &&
      receipt.publicDidOk === true &&
      receipt.internalDidOk === true &&
      receipt.publicMetadataOk === true &&
      receipt.internalMetadataOk === true &&
      receipt.adminAttempted === true &&
      receipt.adminOk === true
    );
  } catch {
    return false;
  }
}

type BaseAttestInput = {
  revision: number;
  receiptId: string;
  idempotencyKey: string;
  manifestApplied: true;
  callbackCredentialApplied: true;
  restartedBeforeCheck: true;
};
type EmptyStockAttestInput = BaseAttestInput & {
  onboardingMode?: "empty-stock";
  emptyStock: true;
};
type ExistingStockAttestInput = BaseAttestInput & {
  onboardingMode: "existing-stock";
  emptyStock?: false;
  exportDigest: string;
  expectedAccountCount: number;
  trustUnconfirmedEmails?: boolean;
};
export type AttestInput = EmptyStockAttestInput | ExistingStockAttestInput;
/** What an attestation confirms about the host's stock; saved in its result. */
type AttestationFields =
  | { onboardingMode: "empty-stock" }
  | {
      onboardingMode: "existing-stock";
      exportDigest: string;
      expectedAccountCount: number;
      trustUnconfirmedEmails: boolean;
    };
type ValidatedAttest = { request: string; fields: AttestationFields };
/**
 * The existing-stock fields of a request or of a saved result. A request may
 * omit `trustUnconfirmedEmails`; a saved result always carries it.
 */
function existingStockFields(
  raw: Record<string, unknown>,
  trustOptional: boolean,
): Extract<AttestationFields, { onboardingMode: "existing-stock" }> {
  if (
    typeof raw.exportDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(raw.exportDigest) ||
    typeof raw.expectedAccountCount !== "number" ||
    !Number.isSafeInteger(raw.expectedAccountCount) ||
    raw.expectedAccountCount < 1 ||
    (raw.trustUnconfirmedEmails === undefined
      ? !trustOptional
      : typeof raw.trustUnconfirmedEmails !== "boolean")
  )
    throw new Error("PdsEnrollmentConflict");
  return {
    onboardingMode: "existing-stock",
    exportDigest: raw.exportDigest,
    expectedAccountCount: raw.expectedAccountCount,
    trustUnconfirmedEmails: raw.trustUnconfirmedEmails === true,
  };
}
function validateEmptyStockAttest(
  raw: Record<string, unknown>,
  revision: number,
  receiptId: string,
): ValidatedAttest {
  if (
    raw.emptyStock !== true ||
    raw.exportDigest !== undefined ||
    raw.expectedAccountCount !== undefined ||
    raw.trustUnconfirmedEmails !== undefined
  )
    throw new Error("PdsEnrollmentConflict");
  return {
    request: JSON.stringify([revision, receiptId, true, true, true, true]),
    fields: { onboardingMode: "empty-stock" },
  };
}
function validateExistingStockAttest(
  raw: Record<string, unknown>,
  revision: number,
  receiptId: string,
): ValidatedAttest {
  if (raw.emptyStock !== undefined && raw.emptyStock !== false)
    throw new Error("PdsEnrollmentConflict");
  const fields = existingStockFields(raw, true);
  return {
    request: JSON.stringify([
      revision,
      receiptId,
      "existing-stock",
      fields.exportDigest,
      fields.expectedAccountCount,
      fields.trustUnconfirmedEmails,
      true,
      true,
      true,
    ]),
    fields,
  };
}
function validateAndCanonicalizeAttest(input: AttestInput): ValidatedAttest {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("PdsEnrollmentConflict");
  const raw = input as Record<string, unknown>;
  if (
    raw.manifestApplied !== true ||
    raw.callbackCredentialApplied !== true ||
    raw.restartedBeforeCheck !== true
  )
    throw new Error("PdsEnrollmentConflict");
  if (raw.onboardingMode === undefined || raw.onboardingMode === "empty-stock")
    return validateEmptyStockAttest(raw, input.revision, input.receiptId);
  if (raw.onboardingMode === "existing-stock")
    return validateExistingStockAttest(raw, input.revision, input.receiptId);
  throw new Error("PdsEnrollmentConflict");
}
function parseAttestationResult(raw: string): AttestationFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("PdsEnrollmentConflict");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("PdsEnrollmentConflict");
  const record = parsed as Record<string, unknown>;
  if (
    record.onboardingMode === undefined ||
    record.onboardingMode === "empty-stock"
  )
    return { onboardingMode: "empty-stock" };
  if (record.onboardingMode === "existing-stock")
    return existingStockFields(record, false);
  throw new Error("PdsEnrollmentConflict");
}
/**
 * A saved lifecycle result as it is replayed. Results saved before onboarding
 * modes existed carry neither field; every such host was an empty-stock one.
 */
export function replaySavedHost(result: string): PdsHost {
  return {
    onboardingMode: "empty-stock",
    importState: "none",
    ...JSON.parse(result),
  } as PdsHost;
}
type AssociateInput = {
  revision: number;
  attestationId: string;
  idempotencyKey: string;
};
type PromoteInput = {
  revision: number;
  receiptId: string;
  idempotencyKey: string;
  configurationApplied: true;
  restartedBeforeCheck: true;
  /** Present, and true, exactly when the candidate changes the staged
   * incoming migration capability. */
  modeDeclared?: true;
};
type ReauthorizeInput = {
  revision: number;
  policyGeneration: number;
  receiptId: string;
  idempotencyKey: string;
};
export function createPdsEnrollment(
  db: DatabaseExecutor,
  registry: PdsCredentialRegistryStore & Pick<PdsRegistryStore, "readHost">,
  checks: PdsOutboundCheckStore,
) {
  const hosts = db.tables.pds_hosts,
    events = db.tables.pds_host_enrollment_events;
  async function replay(
    hostId: string,
    kind: string,
    key: string,
    request: string,
  ) {
    const [row] = await db.read("pds_host_enrollment_events", {
      where: and(
        eq(events.host_id, hostId),
        eq(events.kind, kind),
        eq(events.idempotency_key, key),
      ),
    });
    if (!row) return undefined;
    if (row.request !== request) throw new Error("PdsEnrollmentConflict");
    const saved = JSON.parse(row.result) as Record<string, unknown>;
    // Attestation and association results saved before onboarding modes
    // existed name neither; the host was an empty-stock one.
    if (kind === "attest") return { onboardingMode: "empty-stock", ...saved };
    if (kind === "associate")
      return { onboardingMode: "empty-stock", importState: "none", ...saved };
    return saved;
  }
  /** What a successor revision changes against the revision it would replace. */
  async function revisionChanges(
    hostId: string,
    from: number,
    to: number,
  ): Promise<string[]> {
    const [before, after] = [
      await registry.readManifest(hostId, from),
      await registry.readManifest(hostId, to),
    ];
    if (!before || !after) throw new Error("PdsEnrollmentConflict");
    const credentialRows = db.tables.pds_host_credentials;
    const digestOf = async (version: number) => {
      const [row] = await db.read("pds_host_credentials", {
        where: and(
          eq(credentialRows.host_id, hostId),
          eq(credentialRows.revision, version),
        ),
      });
      if (!row) throw new Error("PdsEnrollmentConflict");
      return row.inbound_digest;
    };
    return [
      ...(before.manifest.stagedIncomingMigration !==
      after.manifest.stagedIncomingMigration
        ? ["mode"]
        : []),
      ...(!equalSecret(
        await registry.readOutbound(hostId, to),
        await registry.readOutbound(hostId, from),
      )
        ? ["outbound"]
        : []),
      ...((await digestOf(to)) !== (await digestOf(from)) ? ["inbound"] : []),
      ...(before.manifest.trust.jwtPublicKeyHex !==
        after.manifest.trust.jwtPublicKeyHex ||
      before.manifest.trust.plcRotationKeyDid !==
        after.manifest.trust.plcRotationKeyDid
        ? ["trust"]
        : []),
    ];
  }
  async function currentReceipt(
    hostId: string,
    revision: number,
    receiptId: string,
    options: { allowStaged?: boolean } = {},
  ) {
    const manifest = await registry.readManifest(hostId, revision);
    if (
      !manifest ||
      (manifest.manifest.stagedIncomingMigration && !options.allowStaged)
    )
      throw new Error("PdsEnrollmentConflict");
    const receipt = (await checks.status(hostId)).last;
    const now = await db.databaseTime();
    if (
      receipt?.direction !== "entryway-to-pds" ||
      receipt.verifierVersion !== 1 ||
      receipt.receiptId !== receiptId ||
      receipt.revision !== revision ||
      receipt.expired ||
      receipt.expiresAt <= now ||
      receipt.manifestFingerprint !== manifest.fingerprint ||
      receipt.reason !== "ok" ||
      !receipt.publicDidOk ||
      !receipt.internalDidOk ||
      !receipt.publicMetadataOk ||
      !receipt.internalMetadataOk ||
      !receipt.adminAttempted ||
      !receipt.adminOk
    )
      throw new Error("PdsEnrollmentConflict");
    return { manifest, receipt, now };
  }
  async function current(hostId: string, revision: number, receiptId: string) {
    const [host] = await db.read("pds_hosts", { where: eq(hosts.id, hostId) });
    if (
      host?.association !== "unassociated" ||
      host.active_revision !== null ||
      host.revision !== revision ||
      host.staged_revision !== revision
    )
      throw new Error("PdsEnrollmentConflict");
    const { manifest, receipt, now } = await currentReceipt(
      hostId,
      revision,
      receiptId,
    );
    const revisionValue = manifest.manifest;
    await assertFreshPdsEnrollment(db, {
      hostId,
      revision,
      serviceDid: revisionValue.serviceDid,
      publicUrl: revisionValue.publicUrl,
      internalUrl: revisionValue.internalUrl,
      stagedIncomingMigration: revisionValue.stagedIncomingMigration,
      order: revisionValue.order,
    });
    return { receipt, now };
  }
  return {
    async status(hostId: string) {
      return db.transact(async () => {
        const rows = await db.read("pds_host_enrollment_events", {
          where: and(eq(events.host_id, hostId), eq(events.kind, "attest")),
        });
        rows.sort((left, right) => right.created_at - left.created_at);
        const attestation = rows[0];
        if (!attestation) return null;
        const receipt = (await checks.status(hostId)).last;
        const now = await db.databaseTime();
        const associations = await db.read("pds_host_enrollment_events", {
          where: and(eq(events.host_id, hostId), eq(events.kind, "associate")),
        });
        associations.sort((left, right) => right.created_at - left.created_at);
        const association = associations[0];
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        const consumed = await db.read("pds_host_enrollment_events", {
          where: and(
            eq(events.attestation_id, attestation.id),
            eq(events.kind, "associate"),
          ),
        });
        const parsedAttestation = parseAttestationResult(attestation.result);
        return {
          attestationId: attestation.id,
          revision: attestation.revision,
          receiptId: attestation.receipt_id,
          onboardingMode: parsedAttestation.onboardingMode,
          confirmed:
            parsedAttestation.onboardingMode === "existing-stock"
              ? "existing-stock-configuration"
              : "empty-stock-configuration",
          ...(parsedAttestation.onboardingMode === "existing-stock"
            ? {
                exportDigest: parsedAttestation.exportDigest,
                expectedAccountCount: parsedAttestation.expectedAccountCount,
                trustUnconfirmedEmails:
                  parsedAttestation.trustUnconfirmedEmails,
              }
            : {}),
          associationReceipt: association
            ? JSON.parse(association.receipt_snapshot)
            : null,
          createdAt: attestation.created_at,
          expiresAt: attestation.expires_at,
          usable: Boolean(
            host?.association === "unassociated" &&
            !consumed.length &&
            receipt &&
            !receipt.expired &&
            receipt.receiptId === attestation.receipt_id &&
            receipt.generation === attestation.generation &&
            receipt.verifierPolicyGeneration ===
              attestation.policy_generation &&
            receipt.manifestFingerprint === attestation.manifest_fingerprint &&
            attestation.expires_at > now,
          ),
        };
      });
    },
    /**
     * Read-only operator view: the pending candidate and what it changes, plus
     * the unfinished saved work a mode change would strand. Operators check it
     * before promoting. Only an unfinished import (`unfinished.import`)
     * refuses a credential-only promotion; the other counts refuse mode
     * changes alone.
     */
    async successor(hostId: string) {
      return db.transact(async () => {
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        const candidate =
          host?.association === "associated" &&
          host.active_revision !== null &&
          host.staged_revision !== null &&
          host.staged_revision > host.active_revision
            ? {
                revision: host.staged_revision,
                changes: await revisionChanges(
                  hostId,
                  host.active_revision,
                  host.staged_revision,
                ),
              }
            : null;
        return {
          candidate,
          unfinished: await unfinishedModeWork(db, hostId),
        };
      });
    },
    async attest(hostId: string, input: AttestInput) {
      const { request, fields } = validateAndCanonicalizeAttest(input);
      return db.transact(async () => {
        const previous = await replay(
          hostId,
          "attest",
          input.idempotencyKey,
          request,
        );
        if (previous) return previous;
        const { receipt, now } = await current(
          hostId,
          input.revision,
          input.receiptId,
        );
        const id = randomUUID();
        const result = {
          attestationId: id,
          hostId,
          revision: input.revision,
          receiptId: input.receiptId,
          expiresAt: receipt.expiresAt,
          association: "unassociated",
          inbound: "unproven",
          ...fields,
        };
        await db.insert("pds_host_enrollment_events", {
          id,
          host_id: hostId,
          revision: input.revision,
          kind: "attest",
          principal_class: "global-admin",
          idempotency_key: input.idempotencyKey,
          request,
          receipt_id: input.receiptId,
          attestation_id: id,
          generation: receipt.generation,
          policy_generation: receipt.verifierPolicyGeneration,
          manifest_fingerprint: receipt.manifestFingerprint,
          receipt_snapshot: JSON.stringify(receiptSnapshot(receipt)),
          expires_at: receipt.expiresAt,
          created_at: now,
          result: JSON.stringify(result),
        });
        return result;
      });
    },
    async reauthorize(hostId: string, input: ReauthorizeInput) {
      const { revision, policyGeneration, receiptId, idempotencyKey } = input;
      const request = JSON.stringify([revision, policyGeneration, receiptId]);
      return db.transact(async () => {
        const previous = await replay(
          hostId,
          "reauthorize",
          idempotencyKey,
          request,
        );
        if (previous) return previous;
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          host.active_revision !== revision ||
          host.staged_revision !== revision
        )
          throw new Error("PdsEnrollmentConflict");
        // Settled hosts only; the active revision's manifest may be staged
        // after a mode change.
        const { manifest, receipt, now } = await currentReceipt(
          hostId,
          revision,
          receiptId,
          { allowStaged: true },
        );
        const scope = and(
          eq(events.host_id, hostId),
          eq(events.revision, revision),
        )!;
        const [association] = await db.read("pds_host_enrollment_events", {
          where: and(
            scope,
            or(eq(events.kind, "associate"), eq(events.kind, "promote")),
          ),
        });
        if (
          !association ||
          association.manifest_fingerprint !== manifest.fingerprint ||
          receipt.verifierPolicyGeneration !== policyGeneration ||
          association.policy_generation >= policyGeneration
        )
          throw new Error("PdsEnrollmentConflict");
        const [existing] = await db.read("pds_host_enrollment_events", {
          where: and(
            scope,
            eq(events.kind, "reauthorize"),
            eq(events.policy_generation, policyGeneration),
          ),
        });
        if (existing) throw new Error("PdsEnrollmentConflict");
        const result = { hostId, revision, policyGeneration, receiptId };
        await db.insert("pds_host_enrollment_events", {
          id: randomUUID(),
          host_id: hostId,
          revision,
          kind: "reauthorize",
          principal_class: "global-admin",
          idempotency_key: idempotencyKey,
          request,
          receipt_id: receiptId,
          attestation_id: association.attestation_id,
          generation: receipt.generation,
          policy_generation: policyGeneration,
          manifest_fingerprint: manifest.fingerprint,
          receipt_snapshot: JSON.stringify(receiptSnapshot(receipt)),
          expires_at: receipt.expiresAt,
          created_at: now,
          result: JSON.stringify(result),
        });
        return result;
      });
    },
    /**
     * Makes the staged candidate the serving revision. The operator declares
     * the configuration applied (and, for a mode change, the capability); no
     * request reaches the PDS. Lifecycle is untouched and no health carries
     * forward, so the host is placed again after fresh samples under the new
     * revision. Saved work stays pinned to the revision it started under.
     */
    async promote(hostId: string, input: PromoteInput) {
      const { revision, receiptId, idempotencyKey } = input;
      const request = JSON.stringify([
        revision,
        receiptId,
        input.configurationApplied,
        input.restartedBeforeCheck,
        input.modeDeclared ?? null,
      ]);
      return db.transact(async () => {
        const previous = await replay(
          hostId,
          "promote",
          idempotencyKey,
          request,
        );
        if (previous) return previous;
        if (
          input.configurationApplied !== true ||
          input.restartedBeforeCheck !== true ||
          (input.modeDeclared !== undefined && input.modeDeclared !== true)
        )
          throw new Error("PdsEnrollmentConflict");
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.lifecycle === "retired" ||
          host.active_revision === null ||
          host.staged_revision !== revision ||
          host.active_revision >= revision
        )
          throw new Error("PdsEnrollmentConflict");
        const previousRevision = host.active_revision;
        const { receipt, now } = await currentReceipt(
          hostId,
          revision,
          receiptId,
          { allowStaged: true },
        );
        const [policy] = await db.read("pds_host_verifier_policies", {
          where: eq(db.tables.pds_host_verifier_policies.host_id, hostId),
        });
        if (
          !policy ||
          policy.revision !== previousRevision ||
          receipt.verifierPolicyGeneration !== policy.generation ||
          receipt.verifierPolicyFingerprint !== policy.fingerprint
        )
          throw new Error("PdsEnrollmentConflict");
        const credentialRows = db.tables.pds_host_credentials;
        const credentialsFor = async (version: number) => {
          const [row] = await db.read("pds_host_credentials", {
            where: and(
              eq(credentialRows.host_id, hostId),
              eq(credentialRows.revision, version),
            ),
          });
          if (!row) throw new Error("PdsEnrollmentConflict");
          return row;
        };
        // A token revoked on any revision of this host stays revoked: refuse a
        // candidate that would serve it again (for example one staged before a
        // revocation of the active revision).
        const candidateCredential = await credentialsFor(revision);
        if (candidateCredential.inbound_revoked_at === null) {
          const sameToken = await db.read("pds_host_credentials", {
            where: sameHostInboundDigest(
              db,
              hostId,
              candidateCredential.inbound_digest,
            ),
          });
          if (sameToken.some((row) => row.inbound_revoked_at !== null))
            throw new Error("PdsInboundCredentialConflict");
        }
        const changes = await revisionChanges(
          hostId,
          previousRevision,
          revision,
        );
        if (!changes.length) throw new Error("PdsEnrollmentConflict");
        if ((input.modeDeclared === true) !== changes.includes("mode"))
          throw new Error("PdsModeDeclarationMismatch");
        // Authoritative: claims, reservations or an import may have committed
        // since staging. An unfinished import blocks every successor, because
        // its session is pinned to the revision being replaced.
        if (changes.includes("mode"))
          await assertNoUnfinishedModeWork(db, hostId);
        else await assertNoUnfinishedImport(db, hostId);
        const promoted = await db.update(
          "pds_hosts",
          { active_revision: revision },
          and(
            eq(hosts.id, hostId),
            eq(hosts.active_revision, previousRevision),
            eq(hosts.staged_revision, revision),
          )!,
        );
        if (promoted !== 1) throw new Error("PdsEnrollmentConflict");
        const moved = await db.update(
          "pds_host_verifier_policies",
          { revision },
          and(
            eq(db.tables.pds_host_verifier_policies.host_id, hostId),
            eq(db.tables.pds_host_verifier_policies.revision, previousRevision),
          )!,
        );
        if (moved !== 1) throw new Error("PdsEnrollmentConflict");
        const id = randomUUID();
        const result = {
          hostId,
          revision,
          previousRevision,
          changes,
          lifecycle: host.lifecycle,
        };
        await db.insert("pds_host_enrollment_events", {
          id,
          host_id: hostId,
          revision,
          kind: "promote",
          principal_class: "global-admin",
          idempotency_key: idempotencyKey,
          request,
          receipt_id: receipt.receiptId,
          attestation_id: id,
          generation: receipt.generation,
          policy_generation: receipt.verifierPolicyGeneration,
          manifest_fingerprint: receipt.manifestFingerprint,
          receipt_snapshot: JSON.stringify(receiptSnapshot(receipt)),
          expires_at: receipt.expiresAt,
          created_at: now,
          result: JSON.stringify(result),
        });
        return result;
      });
    },
    async associate(hostId: string, input: AssociateInput) {
      const request = JSON.stringify([input.revision, input.attestationId]);
      return db.transact(async () => {
        const previous = await replay(
          hostId,
          "associate",
          input.idempotencyKey,
          request,
        );
        if (previous) return previous;
        const [attestation] = await db.read("pds_host_enrollment_events", {
          where: and(
            eq(events.id, input.attestationId),
            eq(events.kind, "attest"),
            eq(events.host_id, hostId),
          ),
        });
        if (attestation?.revision !== input.revision)
          throw new Error("PdsEnrollmentConflict");
        const prior = await db.read("pds_host_enrollment_events", {
          where: and(
            eq(events.attestation_id, input.attestationId),
            eq(events.kind, "associate"),
          ),
        });
        if (prior.length) throw new Error("PdsEnrollmentConflict");
        const { receipt, now } = await current(
          hostId,
          input.revision,
          attestation.receipt_id,
        );
        if (
          attestation.expires_at <= now ||
          attestation.generation !== receipt.generation ||
          attestation.policy_generation !== receipt.verifierPolicyGeneration ||
          attestation.manifest_fingerprint !== receipt.manifestFingerprint
        )
          throw new Error("PdsEnrollmentConflict");
        const parsedAttestation = parseAttestationResult(attestation.result);
        const onboardingMode = parsedAttestation.onboardingMode;
        const importState =
          onboardingMode === "existing-stock" ? "pending" : "none";
        const changed = await db.update(
          "pds_hosts",
          {
            association: "associated",
            active_revision: input.revision,
            onboarding_mode: onboardingMode,
            import_state: importState,
          },
          and(
            eq(hosts.id, hostId),
            eq(hosts.revision, input.revision),
            eq(hosts.association, "unassociated"),
          )!,
        );
        if (changed !== 1) throw new Error("PdsEnrollmentConflict");
        const result = {
          hostId,
          revision: input.revision,
          attestationId: input.attestationId,
          association: "associated",
          lifecycle: "disabled",
          inbound: "unproven",
          onboardingMode,
          importState,
        };
        await db.insert("pds_host_enrollment_events", {
          id: randomUUID(),
          host_id: hostId,
          revision: input.revision,
          kind: "associate",
          principal_class: "global-admin",
          idempotency_key: input.idempotencyKey,
          request,
          receipt_id: receipt.receiptId,
          attestation_id: input.attestationId,
          generation: receipt.generation,
          policy_generation: receipt.verifierPolicyGeneration,
          manifest_fingerprint: receipt.manifestFingerprint,
          receipt_snapshot: JSON.stringify(receiptSnapshot(receipt)),
          expires_at: receipt.expiresAt,
          created_at: now,
          result: JSON.stringify(result),
        });
        return result;
      });
    },
    /**
     * Abandons the pending candidate so the host's active revision is the one
     * enrolled and checked again. The candidate's rows stay; promotion requires
     * it to be the staged revision, so it can never become active.
     */
    async withdraw(
      hostId: string,
      input: { revision: number; commandKey: string },
    ): Promise<PdsHost> {
      const { revision, commandKey } = input;
      if (
        !Number.isSafeInteger(revision) ||
        revision < 2 ||
        typeof commandKey !== "string" ||
        !commandKey ||
        commandKey.length > 128
      )
        throw new Error("InvalidPdsEnrollmentRequest");
      const request = JSON.stringify(["withdraw", revision]);
      const journal = db.tables.pds_host_lifecycle_events;
      return db.transact(async () => {
        const [prior] = await db.read("pds_host_lifecycle_events", {
          where: and(
            eq(journal.host_id, hostId),
            eq(journal.command_key, commandKey),
          ),
        });
        if (prior) {
          if (prior.request !== request)
            throw new Error("PdsLifecycleConflict");
          return replaySavedHost(prior.result);
        }
        const [host] = await db.read("pds_hosts", {
          where: eq(hosts.id, hostId),
        });
        if (
          host?.association !== "associated" ||
          host.active_revision === null ||
          host.staged_revision !== revision ||
          revision <= host.active_revision
        )
          throw new Error("PdsEnrollmentConflict");
        const changed = await db.update(
          "pds_hosts",
          { staged_revision: host.active_revision },
          and(
            eq(hosts.id, hostId),
            eq(hosts.staged_revision, revision),
            eq(hosts.active_revision, host.active_revision),
          )!,
        );
        if (changed !== 1) throw new Error("PdsEnrollmentConflict");
        // Receipts and attempts belonged to the candidate.
        await db.update(
          "pds_host_checks",
          {
            attempt_id: null,
            attempt_revision: null,
            expires_at: null,
            last_revision: null,
            last_receipt_id: null,
          },
          eq(db.tables.pds_host_checks.host_id, hostId),
        );
        const result = await registry.readHost(hostId);
        await db.insert("pds_host_lifecycle_events", {
          id: randomUUID(),
          host_id: hostId,
          command_key: commandKey,
          request,
          result: JSON.stringify(result),
          created_at: await db.databaseTime(),
        });
        return result as PdsHost;
      });
    },
  };
}

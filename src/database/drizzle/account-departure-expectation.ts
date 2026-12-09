import { createHash } from "node:crypto";
import { and, asc, eq, ne } from "drizzle-orm";
import { DomainError } from "../../accounts/errors.js";
import { requestDigest } from "../../accounts/operation-ownership.js";
import { canonicalJson } from "../../plc/canonical.js";
import { publicRotationKey, registryPlcEndpoint } from "../../plc/policy.js";
import type { CustodyInventory } from "../../plc/types.js";
import type { AuthorityDatabase } from "../connection.js";
import type { StoredRow } from "../executor.js";
import type { OperationClaim } from "../operation-ownership.port.js";
import type {
  DepartureDependencies,
  ReadonlyDepartureExpectation,
} from "./account-departure.js";
import { createCustodyInventoryStorage } from "./migration-custody.js";

export class UnqualifiedDeparture extends DomainError {
  constructor() {
    super(
      "OperationNoLongerEligible",
      409,
      "Departure evidence did not qualify",
    );
  }
}

export function requireQualification(condition: unknown): asserts condition {
  if (!condition) throw new UnqualifiedDeparture();
}

export function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseAccountPayload(row: StoredRow<"accounts">) {
  let payload;
  try {
    payload = recordValue(JSON.parse(row.data));
  } catch {
    // Do not surface the persisted payload in a JSON parser error.
  }
  if (!payload)
    throw new DomainError("SchemaConflict", 500, "Invalid account payload");
  return payload;
}

export const departureIntent = (did: string) => ({
  kind: "account-departure",
  request: { did },
});

/** A lease alone is not DID admission and cannot prove an operation is read-only. */
export async function assertDepartureAdmission(
  db: AuthorityDatabase,
  did: string,
  claim: OperationClaim,
) {
  const intent = departureIntent(did);
  if (
    claim.resource !== did ||
    claim.kind !== intent.kind ||
    claim.requestDigest !== requestDigest(intent.request) ||
    claim.resumed ||
    claim.attempt !== 1
  )
    throw new DomainError(
      "OperationScopeMismatch",
      409,
      "Departure requires a fresh read-only DID admission",
    );
  await db.assertOperationFence(claim);
  const t = db.tables;
  const admissions = await db.read("operation_admissions", {
    where: eq(t.operation_admissions.operation_id, claim.operationId),
  });
  const [operation] = await db.read("authority_operations", {
    where: eq(t.authority_operations.id, claim.operationId),
  });
  if (
    admissions.length !== 1 ||
    admissions[0]?.resource !== did ||
    operation?.kind !== claim.kind ||
    operation.request_digest !== claim.requestDigest ||
    operation.attempt_count !== claim.attempt ||
    operation.phase !== "admitted" ||
    operation.pending ||
    operation.lease_expires_at === null ||
    (
      await db.read("external_operation_attempts", {
        where: eq(
          t.external_operation_attempts.operation_id,
          claim.operationId,
        ),
        limit: 1,
      })
    ).length
  )
    throw new DomainError(
      "OperationScopeMismatch",
      409,
      "Departure admission changed or acquired another obligation",
    );
  return operation.lease_expires_at;
}

async function assertNoTransfer(db: AuthorityDatabase, did: string) {
  const t = db.tables;
  requireQualification(
    !(
      await db.read("active_did_transfers", {
        where: eq(t.active_did_transfers.did, did),
        limit: 1,
      })
    ).length &&
      !(
        await db.read("arrivals", {
          where: eq(t.arrivals.did_root, did),
          limit: 1,
        })
      ).length &&
      !(
        await db.read("migration_reservations", {
          where: and(
            eq(t.migration_reservations.did, did),
            ne(t.migration_reservations.state, "complete"),
          ),
          limit: 1,
        })
      ).length &&
      !(
        await db.read("migration_workflow", {
          where: eq(t.migration_workflow.active_did, did),
          limit: 1,
        })
      ).length,
  );
}

function addValidatedRotationKey(target: Set<string>, key: unknown): void {
  try {
    target.add(publicRotationKey(key));
  } catch {
    throw new UnqualifiedDeparture();
  }
}

function addPayloadManagedGenesisKeys(
  target: Set<string>,
  payload: Record<string, unknown>,
): void {
  if (!Array.isArray(payload.genesisRotationKeys)) return;
  const keys = payload.genesisRotationKeys.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  // Entryway genesis places [offline, hot] last, after any optional user key.
  for (const key of keys.slice(-2)) target.add(key);
  const userKey =
    typeof payload.recoveryKey === "string" && payload.recoveryKey.length > 0
      ? payload.recoveryKey
      : null;
  for (const key of keys) {
    if (key !== userKey) target.add(key);
  }
}

function addInventoryManagedKeys(
  target: Set<string>,
  inventory: CustodyInventory | null,
): void {
  if (!inventory) return;
  for (const item of inventory.keys) {
    if (
      item.purpose === "entryway-plc" ||
      item.purpose === "operator-offline" ||
      item.custodian === "entryway" ||
      item.custodian === "operator"
    ) {
      target.add(item.keyReference);
    }
  }
}

function collectManagedRotationKeys(
  configured: readonly string[] | undefined,
  payload: Record<string, unknown>,
  inventory: CustodyInventory | null,
): string[] {
  const managed = new Set<string>();
  for (const key of configured ?? []) addValidatedRotationKey(managed, key);
  addPayloadManagedGenesisKeys(managed, payload);
  addInventoryManagedKeys(managed, inventory);
  return [...managed].sort();
}

export async function departureFacts(
  {
    db,
    placement,
    directoryUrl,
    registryVerifier,
    managedRotationKeys,
  }: DepartureDependencies,
  row: StoredRow<"accounts">,
): Promise<
  Omit<ReadonlyDepartureExpectation, "claim" | "capturedAtMs" | "notAfterMs">
> {
  const {
    did,
    status,
    hosting_generation: hostingGeneration,
    pds_id: hostId,
  } = row;
  requireQualification(
    Number.isSafeInteger(hostingGeneration) &&
      hostingGeneration >= 1 &&
      (status === "active" || status === "deactivated"),
  );
  await assertNoTransfer(db, did);
  const payload = parseAccountPayload(row);
  const savedRevision = payload.pdsRevision;
  requireQualification(
    typeof savedRevision === "number" &&
      Number.isSafeInteger(savedRevision) &&
      savedRevision >= 1,
  );
  const t = db.tables;
  const effective = await placement.resolveAuthenticatedCurrent(
    hostId,
    savedRevision,
    (revision) => registryVerifier?.policyFor(revision),
  );
  requireQualification(effective);
  const [host] = await db.read("pds_hosts", {
    where: eq(t.pds_hosts.id, hostId),
  });
  const [saved] = await db.read("pds_host_revisions", {
    where: and(
      eq(t.pds_host_revisions.host_id, hostId),
      eq(t.pds_host_revisions.revision, savedRevision),
    ),
  });
  const [revision] = await db.read("pds_host_revisions", {
    where: and(
      eq(t.pds_host_revisions.host_id, hostId),
      eq(t.pds_host_revisions.revision, effective.revision),
    ),
  });
  const [policy] = await db.read("pds_host_verifier_policies", {
    where: eq(t.pds_host_verifier_policies.host_id, hostId),
  });
  requireQualification(
    host?.association === "associated" &&
      host.lifecycle !== "retired" &&
      host.active_revision === effective.revision &&
      saved &&
      revision &&
      policy?.revision === effective.revision &&
      payload.pdsUrl === saved.public_url &&
      effective.id === hostId &&
      effective.did === revision.service_did &&
      effective.url === revision.public_url &&
      effective.internalUrl === revision.internal_url,
  );
  const [binding] = await db.read("account_bindings", {
    where: eq(t.account_bindings.did, did),
  });
  const handleClaims = await db.read("handle_claims", {
    where: eq(t.handle_claims.did, did),
    orderBy: [asc(t.handle_claims.handle)],
  });
  const emailClaims = await db.read("email_claims", {
    where: eq(t.email_claims.did, did),
    orderBy: [asc(t.email_claims.email)],
  });
  const proofVersion = (await db.get("security:versions", did)) ?? 0;
  const oauthApprovalGeneration =
    (await db.get("oauth:grant-generations", did)) ?? null;
  const password = await db.get("legacy:passwords", did);
  const legacyPasswordRevision =
    password == null ? null : recordValue(password)?.revision;
  requireQualification(
    typeof proofVersion === "number" &&
      Number.isSafeInteger(proofVersion) &&
      proofVersion >= 0 &&
      (oauthApprovalGeneration === null ||
        typeof oauthApprovalGeneration === "string") &&
      (legacyPasswordRevision === null ||
        typeof legacyPasswordRevision === "string"),
  );
  const inventory = await createCustodyInventoryStorage(db).getByDid(did);
  const managedKeys = collectManagedRotationKeys(
    managedRotationKeys,
    payload,
    inventory,
  );
  return {
    did,
    hostingGeneration,
    status,
    managedRotationKeys: managedKeys,
    accountComparison: {
      hostId,
      handle: row.handle,
      email: row.email,
      payloadDigest: createHash("sha256").update(row.data).digest("hex"),
    },
    claimsDigest: createHash("sha256")
      .update(canonicalJson([handleClaims, emailClaims]))
      .digest("hex"),
    bindingUserId: binding?.user_id ?? null,
    proofVersion,
    oauthApprovalGeneration,
    legacyPasswordRevision,
    source: {
      hostId,
      savedRevision,
      effectiveRevision: effective.revision,
      serviceDid: effective.did,
      publicUrl: effective.url,
      internalUrl: effective.internalUrl,
      plcEndpoint: registryPlcEndpoint(
        effective.url,
        revision.staged_incoming_migration,
      ),
      lifecycleVersion: host.lifecycle_version,
      verifierPolicyGeneration: policy.generation,
      verifierPolicyFingerprint: policy.fingerprint,
    },
    custodyBaseline: {
      directoryUrl,
      observation: inventory?.observation
        ? {
            id: inventory.observation.eventId,
            headCid: inventory.observation.headCid,
          }
        : null,
    },
  };
}

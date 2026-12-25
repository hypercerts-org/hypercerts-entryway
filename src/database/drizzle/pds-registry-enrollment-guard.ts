import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { isValidManagedDid } from "../../accounts/identity-validation.js";
import type { DatabaseExecutor, StoredRow, TableName } from "../executor.js";
import { assertCompletedSignupReferences } from "./pds-signup-reference-proof.js";
import {
  allReferenceKinds,
  type ReferenceKind,
} from "./pds-reference-proof.js";
import { pdsModeWorkPurposes } from "../pds-registry.port.js";
import type {
  PdsHostConfiguration,
  PdsHostRevision,
  PdsImportWork,
  PdsModeWorkPurpose,
} from "../pds-registry.port.js";

/**
 * Credential rows of one host that carry one inbound digest, on any revision.
 * Inbound token identity and revocation are host-wide: stage, promote and
 * revoke all select the rows through this one predicate.
 */
export function sameHostInboundDigest(
  db: DatabaseExecutor,
  hostId: string,
  inboundDigest: string,
) {
  const credentials = db.tables.pds_host_credentials;
  return and(
    eq(credentials.host_id, hostId),
    eq(credentials.inbound_digest, inboundDigest),
  )!;
}

// This first-enrollment guard deliberately requires an empty product authority.
// It does not attempt to interpret or migrate historical workflow journals.
// spaces_kem_migration_state is host-free, account-free singleton worker pacing
// state (like pds_health_sweep) and is intentionally excluded from productTables.
const productTables: TableName[] = [
  "user",
  "session",
  "account",
  "verification",
  "accounts",
  "account_departures",
  "account_departure_holds",
  "handle_claims",
  "email_claims",
  "account_bindings",
  "backup_emails",
  "active_did_transfers",
  "migration_reservations",
  "arrivals",
  "arrival_code",
  "arrival_reservations",
  "arrival_signed_operations",
  "arrival_replay",
  "arrival_attempts",
  "arrival_families",
  "key_value_state",
  "migration_workflow",
  "migration_checkpoint",
  "migration_snapshot_manifest",
  "migration_custody_inventory",
  "custody_operations",
  "custody_observations",
  "custody_history",
  "pds_placement_reservations",
  "pds_host_imports",
  "pds_host_import_items",
  "authority_operations",
  "operation_admissions",
  "external_operation_attempts",
  "spaces_kem_migrations",
];

function canonicalDid(did: string): string {
  if (!isValidManagedDid(did)) throw new Error("PdsEnrollmentIdentityInvalid");
  if (did.startsWith("did:plc:")) return did;
  const [authority = "", ...path] = did.slice(8).split(":");
  const url = new URL(`https://${decodeURIComponent(authority)}/`);
  return JSON.stringify([
    "did:web",
    url.host,
    ...path.map((part) => decodeURIComponent(part)),
  ]);
}
function canonicalEndpoint(value: string): string {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname.includes("%") ||
      url.search ||
      url.hash
    )
      throw new Error("PdsEnrollmentIdentityInvalid");
    return url.href;
  } catch {
    throw new Error("PdsEnrollmentIdentityInvalid");
  }
}

/** Unbound-key operations that never reached a host are not product references. */
async function assertOnlyUnusedUnboundKeys(db: DatabaseExecutor) {
  for (const operation of await db.read("authority_operations")) {
    if (
      operation.kind !== "unbound-key" ||
      operation.state !== "complete" ||
      operation.pending ||
      operation.phase !== "unbound-key-unused"
    )
      throw new Error("PdsEnrollmentReferencesExist");
    const attempts = await db.read("external_operation_attempts", {
      where: eq(
        db.tables.external_operation_attempts.operation_id,
        operation.id,
      ),
      limit: 1,
    });
    const placements = await db.read("pds_placement_reservations", {
      where: eq(
        db.tables.pds_placement_reservations.operation_id,
        operation.id,
      ),
    });
    if (
      attempts.length ||
      placements.some(
        (placement) =>
          placement.purpose !== "unbound-key" || placement.state !== "released",
      )
    )
      throw new Error("PdsEnrollmentReferencesExist");
  }
}

async function tableHasReferences(
  db: DatabaseExecutor,
  table: TableName,
  ignoreReleasedPlacements: boolean,
): Promise<boolean> {
  const ignoreReleased =
    table === "pds_placement_reservations" && ignoreReleasedPlacements;
  const rows = await db.read(
    table,
    ignoreReleased
      ? {
          where: ne(db.tables.pds_placement_reservations.state, "released"),
          limit: 1,
        }
      : { limit: 1 },
  );
  return rows.length > 0;
}

/** Conservative reference proof for fresh-only lifecycle operations. */
export async function assertNoPdsAuthorityReferences(
  db: DatabaseExecutor,
  ignoreReleasedPlacements = false,
): Promise<void> {
  for (const table of productTables) {
    if (table === "authority_operations" && ignoreReleasedPlacements)
      await assertOnlyUnusedUnboundKeys(db);
    else if (await tableHasReferences(db, table, ignoreReleasedPlacements))
      throw new Error("PdsEnrollmentReferencesExist");
  }
  if (
    (
      await db.read("mail_outbox", {
        where: or(
          ne(db.tables.mail_outbox.purpose, "pds-health"),
          ne(db.tables.mail_outbox.message_kind, "admin"),
        ),
        limit: 1,
      })
    ).length
  )
    throw new Error("PdsEnrollmentReferencesExist");
  for (const host of await db.read("pds_hosts")) {
    if (host.import_state === "pending")
      throw new Error("PdsEnrollmentReferencesExist");
    if (!["none", "pending", "complete"].includes(host.import_state))
      throw new Error("PdsEnrollmentReferencesUnmapped");
  }
}

/** Must be called within the transaction that records attestation or association. */
export async function assertFreshPdsEnrollment(
  db: DatabaseExecutor,
  candidate: PdsHostRevision,
): Promise<void> {
  const phases = await db.read("authority_phase");
  if (phases.length !== 1 || phases[0]?.id !== 1)
    throw new Error("PdsEnrollmentModeConflict");
  if (phases[0].phase === "bootstrap" && phases[0].generation === 1)
    await assertNoPdsAuthorityReferences(db);
  else if (phases[0].phase === "registry-serving" && phases[0].generation === 2)
    await assertNoPdsHostReferences(db, candidate.hostId);
  else throw new Error("PdsEnrollmentModeConflict");
  const did = canonicalDid(candidate.serviceDid);
  const endpoints = new Set([
    canonicalEndpoint(candidate.publicUrl),
    canonicalEndpoint(candidate.internalUrl),
  ]);
  for (const revision of await db.read("pds_host_revisions")) {
    if (revision.host_id === candidate.hostId) continue;
    if (
      canonicalDid(revision.service_did) === did ||
      endpoints.has(canonicalEndpoint(revision.public_url)) ||
      endpoints.has(canonicalEndpoint(revision.internal_url))
    )
      throw new Error("PdsEnrollmentAliasConflict");
  }
}

/** Serialize staging with association: associated historical aliases remain reserved. */
export async function assertNoAssociatedPdsAlias(
  db: DatabaseExecutor,
  candidate: PdsHostConfiguration,
): Promise<void> {
  const did = canonicalDid(candidate.serviceDid);
  const endpoints = new Set([
    canonicalEndpoint(candidate.publicUrl),
    canonicalEndpoint(candidate.internalUrl),
  ]);
  const associated = new Set(
    (await db.read("pds_hosts"))
      .filter((host) => host.association === "associated")
      .map((host) => host.id),
  );
  if (!associated.size) return;
  for (const revision of await db.read("pds_host_revisions")) {
    // A successor repeats its own host's frozen identity; only other hosts alias.
    if (revision.host_id === candidate.hostId) continue;
    if (!associated.has(revision.host_id)) continue;
    if (
      canonicalDid(revision.service_did) === did ||
      endpoints.has(canonicalEndpoint(revision.public_url)) ||
      endpoints.has(canonicalEndpoint(revision.internal_url))
    )
      throw new Error("PdsEnrollmentAliasConflict");
  }
}

interface AccountHostReference {
  pdsId: string;
  pdsUrl: string;
  pdsRevision: number;
}

/** The host mapping saved on an account; any other shape is not decoded. */
function accountHostReference(
  account: StoredRow<"accounts">,
): AccountHostReference {
  let data: unknown;
  try {
    data = JSON.parse(account.data);
  } catch {
    throw new Error("PdsEnrollmentReferencesUnmapped");
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("PdsEnrollmentReferencesUnmapped");
  const record = data as Record<string, unknown>;
  if (
    record.pdsId !== account.pds_id ||
    typeof record.pdsUrl !== "string" ||
    typeof record.pdsRevision !== "number" ||
    !Number.isSafeInteger(record.pdsRevision) ||
    record.pdsRevision < 1
  )
    throw new Error("PdsEnrollmentReferencesUnmapped");
  return {
    pdsId: account.pds_id,
    pdsUrl: record.pdsUrl,
    pdsRevision: record.pdsRevision,
  };
}

async function assertAccountHostReference(
  db: DatabaseExecutor,
  account: StoredRow<"accounts">,
  hostId: string,
  identities: Set<string>,
  endpoints: Set<string>,
  refusing: ReadonlySet<ReferenceKind> | undefined,
): Promise<void> {
  const reference = accountHostReference(account);
  // A deleted or departed account's row on the host is a retention reference
  // (DR-1 class R3 for a deleted account, R1 for a departed one): it refuses
  // only when `retention` refuses.
  if (
    account.pds_id === hostId &&
    (account.status === "deleted" || account.status === "departed")
  ) {
    if ((refusing ?? allReferenceKinds).has("retention"))
      throw new Error("PdsEnrollmentReferencesExist");
    return;
  }
  const url = canonicalEndpoint(reference.pdsUrl);
  if (
    account.pds_id === hostId ||
    endpoints.has(url) ||
    identities.has(canonicalDid(account.did))
  )
    throw new Error("PdsEnrollmentReferencesExist");
  const [revision] = await db.read("pds_host_revisions", {
    where: and(
      eq(db.tables.pds_host_revisions.host_id, account.pds_id),
      eq(db.tables.pds_host_revisions.revision, reference.pdsRevision),
    ),
  });
  const [host] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, account.pds_id),
  });
  const [association] = await db.read("pds_host_enrollment_events", {
    where: and(
      eq(db.tables.pds_host_enrollment_events.host_id, account.pds_id),
      eq(db.tables.pds_host_enrollment_events.revision, reference.pdsRevision),
      or(
        eq(db.tables.pds_host_enrollment_events.kind, "associate"),
        eq(db.tables.pds_host_enrollment_events.kind, "promote"),
      ),
    ),
  });
  if (
    !revision ||
    host?.association !== "associated" ||
    !association ||
    canonicalEndpoint(revision.public_url) !== url
  )
    throw new Error("PdsEnrollmentReferencesUnmapped");
  if (
    identities.has(canonicalDid(revision.service_did)) ||
    endpoints.has(canonicalEndpoint(revision.public_url)) ||
    endpoints.has(canonicalEndpoint(revision.internal_url))
  )
    throw new Error("PdsEnrollmentReferencesExist");
}

// These tables either have no independent host mapping or are checked by
// assertNoPdsHostReferences. All other product tables remain fail-closed.
const decodedProductTables = new Set<TableName>([
  "user",
  "session",
  "account",
  "verification",
  "accounts",
  "account_departures",
  "account_departure_holds",
  "handle_claims",
  "email_claims",
  "account_bindings",
  "backup_emails",
  "key_value_state",
  "pds_placement_reservations",
  "pds_host_imports",
  "pds_host_import_items",
  "authority_operations",
  "operation_admissions",
  "external_operation_attempts",
  "custody_operations",
  "custody_history",
  "custody_observations",
  "migration_custody_inventory",
  "spaces_kem_migrations",
]);

async function assertImportHostReferences(
  db: DatabaseExecutor,
  hostId: string,
  refusing: ReadonlySet<ReferenceKind> | undefined,
): Promise<void> {
  const effectiveRefusing = refusing ?? allReferenceKinds;
  const [host] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, hostId),
  });
  if (!host || !["none", "pending", "complete"].includes(host.import_state))
    throw new Error("PdsEnrollmentReferencesUnmapped");
  if (host.import_state === "pending" && effectiveRefusing.has("placement"))
    throw new Error("PdsEnrollmentReferencesExist");
  // Items need no scan: a foreign key ties each to an import row and CHECK
  // constraints bound its outcome and account status.
  for (const row of await db.read("pds_host_imports")) {
    if (!["open", "completed", "cancelled"].includes(row.state))
      throw new Error("PdsEnrollmentReferencesUnmapped");
    if (row.host_id !== hostId) continue;
    const kind: ReferenceKind = row.state === "open" ? "placement" : "history";
    if (effectiveRefusing.has(kind))
      throw new Error("PdsEnrollmentReferencesExist");
  }
}

async function assertSpacesMigrationHostReferences(
  db: DatabaseExecutor,
  hostId: string,
  refusing: ReadonlySet<ReferenceKind> | undefined,
): Promise<void> {
  const effectiveRefusing = refusing ?? allReferenceKinds;
  const accountsByDid = new Map(
    (await db.read("accounts")).map((account) => [account.did, account.pds_id]),
  );
  for (const row of await db.read("spaces_kem_migrations")) {
    const accountPdsId = accountsByDid.get(row.did);
    if (!accountPdsId || row.pds_id !== accountPdsId)
      throw new Error("PdsEnrollmentReferencesUnmapped");
    if (row.pds_id === hostId && effectiveRefusing.has("placement"))
      throw new Error("PdsEnrollmentReferencesExist");
  }
}

async function assertNoUndecodedProductRows(db: DatabaseExecutor) {
  for (const table of productTables) {
    if (
      !decodedProductTables.has(table) &&
      (await db.read(table, { limit: 1 })).length
    )
      throw new Error("PdsEnrollmentReferencesUnmapped");
  }
}

/**
 * Conservative host proof. A record whose host authority is not yet decoded
 * blocks the operation; callers must hold the physical authority transaction.
 * The kinds in `refusing` are the references that refuse the host; every kind
 * does when the caller names none, as association asks.
 */
export async function assertNoPdsHostReferences(
  db: DatabaseExecutor,
  hostId: string,
  refusing?: ReadonlySet<ReferenceKind>,
): Promise<void> {
  const revisions = (await db.read("pds_host_revisions")).filter(
    (revision) => revision.host_id === hostId,
  );
  if (!revisions.length) throw new Error("PdsEnrollmentIdentityInvalid");
  const identities = new Set(
    revisions.map((revision) => canonicalDid(revision.service_did)),
  );
  const endpoints = new Set(
    revisions.flatMap((revision) => [
      canonicalEndpoint(revision.public_url),
      canonicalEndpoint(revision.internal_url),
    ]),
  );
  for (const account of await db.read("accounts"))
    await assertAccountHostReference(
      db,
      account,
      hostId,
      identities,
      endpoints,
      refusing,
    );
  // Departure receipts are read with their settlement's operation, which
  // names the source host as a retention reference.
  await assertCompletedSignupReferences(
    db,
    hostId,
    identities,
    endpoints,
    canonicalDid,
    canonicalEndpoint,
    refusing,
  );
  await assertImportHostReferences(db, hostId, refusing);
  await assertSpacesMigrationHostReferences(db, hostId, refusing);
  await assertNoUndecodedProductRows(db);
}

export interface PdsUnfinishedModeWork {
  /** Claimed arrivals that are neither completed nor cancelled. */
  claimedArrivals: number;
  /**
   * Reserved or dispatched destination reservations whose operation is missing
   * or unfinished, by purpose. This covers incoming arrivals, external imports,
   * managed moves into the host, signups and standalone signing keys.
   */
  reservations: Record<PdsModeWorkPurpose, number>;
  /**
   * An import that has not finished: `open` is an import row still taking
   * accounts, `pending` a host whose import has not completed.
   */
  import: PdsImportWork;
}

/**
 * Work on this host that a change of staged incoming migration capability
 * would strand. Reads only; callers must share the authority transaction that
 * changes the active revision.
 */
export async function unfinishedModeWork(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsUnfinishedModeWork> {
  const arrivals = db.tables.arrivals,
    reservations = db.tables.pds_placement_reservations,
    operations = db.tables.authority_operations;
  const claimedArrivals = (
    await db.read("arrivals", {
      where: and(
        eq(arrivals.pds_id, hostId),
        isNotNull(arrivals.claim_operation_id),
        isNull(arrivals.completed_at),
        isNull(arrivals.cancelled_at),
      )!,
    })
  ).length;
  const counts = Object.fromEntries(
    pdsModeWorkPurposes.map((purpose) => [purpose, 0]),
  ) as Record<PdsModeWorkPurpose, number>;
  const held = await db.read("pds_placement_reservations", {
    where: and(
      eq(reservations.host_id, hostId),
      inArray(reservations.state, ["reserved", "dispatched"]),
      inArray(reservations.purpose, [...pdsModeWorkPurposes]),
    )!,
  });
  const finished = new Set(
    held.length
      ? (
          await db.read("authority_operations", {
            where: inArray(
              operations.id,
              held.map((reservation) => reservation.operation_id),
            ),
          })
        )
          .filter(
            (operation) => !operation.pending && operation.state === "complete",
          )
          .map((operation) => operation.id)
      : [],
  );
  for (const reservation of held)
    if (!finished.has(reservation.operation_id))
      counts[reservation.purpose as PdsModeWorkPurpose] += 1;
  return {
    claimedArrivals,
    reservations: counts,
    import: await readImportWork(db, hostId),
  };
}

async function readImportWork(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsImportWork> {
  const imports = db.tables.pds_host_imports;
  const [openImport] = await db.read("pds_host_imports", {
    where: and(eq(imports.host_id, hostId), eq(imports.state, "open")),
    limit: 1,
  });
  if (openImport) return "open";
  const [host] = await db.read("pds_hosts", {
    where: eq(db.tables.pds_hosts.id, hostId),
    limit: 1,
  });
  return host?.import_state === "pending" ? "pending" : "none";
}

/**
 * Refuses any successor revision (staging or promotion, whatever it changes)
 * while the host's import has not completed. An import session and its
 * committed accounts are pinned to the serving revision, so moving that
 * revision forward would leave the session unable to take another batch,
 * complete or cancel. Reads only; callers share the staging or promotion
 * transaction.
 */
export async function assertNoUnfinishedImport(
  db: DatabaseExecutor,
  hostId: string,
): Promise<void> {
  if ((await readImportWork(db, hostId)) !== "none")
    throw new Error("PdsModeChangeBlocked");
}

/**
 * Refuses a mode change while any work counted by unfinishedModeWork remains.
 * It refuses from that one result, so the operator report cannot drift from
 * the guard.
 */
export async function assertNoUnfinishedModeWork(
  db: DatabaseExecutor,
  hostId: string,
): Promise<void> {
  const work = await unfinishedModeWork(db, hostId);
  if (
    work.claimedArrivals ||
    Object.values(work.reservations).some(Boolean) ||
    work.import !== "none"
  )
    throw new Error("PdsModeChangeBlocked");
}

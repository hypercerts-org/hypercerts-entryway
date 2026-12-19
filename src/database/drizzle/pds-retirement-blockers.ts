import { createHash } from "node:crypto";
import { isValidDid } from "@atproto/syntax";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type {
  PdsRetentionCounts,
  PdsRetirementBlockers,
} from "../pds-registry.port.js";
import { unfinishedModeWork } from "./pds-registry-enrollment-guard.js";
import type { ReferenceKind } from "./pds-reference-proof.js";
import { unusedMoveKeys } from "./pds-unused-move-keys.js";

const maxSample = 20;

/** URL identity as placement compares a saved target: a parseable URL by its
 * href, anything else as written. */
const canonicalUrl = (value: string): string => {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
};

const byOrder = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** The first DIDs of one class, ordered. A value that is not a DID is left
 * out, so no handle, address or token can reach the report through a damaged
 * stored record. Every sample goes through here. */
function sample(dids: Iterable<unknown>): string[] {
  const shown = [];
  for (const did of dids)
    if (typeof did === "string" && isValidDid(did)) shown.push(did);
  return [...new Set(shown)].sort(byOrder).slice(0, maxSample);
}

/** A row of the managed move's journal in `migration:history`, or undefined
 * when it is not a JSON object. */
function storedMove(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

type HostRevisions = StoredRow<"pds_host_revisions">[];

/** Accounts with a row on the host, by what an operator can do with them. */
async function readAccounts(db: DatabaseExecutor, hostId: string) {
  const accounts = await db.read("accounts", {
    where: eq(db.tables.accounts.pds_id, hostId),
  });
  const placements = {
    active: 0,
    deactivated: 0,
    provisioning: 0,
    /** Rows of a status this report does not name: a damaged or foreign
     * write. The reference proof still refuses them, so they stay visible. */
    other: 0,
  };
  // Every DID with a row on the host, whatever its status, and the DIDs an
  // operator can still move off it.
  const placed = new Set<string>(),
    live = new Set<string>();
  const deleted: string[] = [];
  const departed: string[] = [];
  for (const account of accounts) {
    placed.add(account.did);
    switch (account.status) {
      case "deleted":
        deleted.push(account.did);
        break;
      case "departed":
        departed.push(account.did);
        break;
      case "active":
      case "deactivated":
      case "provisioning":
        placements[account.status] += 1;
        live.add(account.did);
        break;
      default:
        placements.other += 1;
        live.add(account.did);
    }
  }
  return { placements, deleted, departed, placed, live };
}

/**
 * One row per managed move ever made. `unfinishedModeWork` counts moves into
 * a host; these are the moves out of it. `open` counts the moves that are
 * neither complete nor refused, and the journal rows nobody can read as a
 * move: the reference proof is what refuses a record nobody can read.
 * `departed` holds the DIDs of its completed moves.
 */
async function readOutboundMoves(db: DatabaseExecutor, hostId: string) {
  const journal = await db.read("key_value_state", {
    where: eq(db.tables.key_value_state.namespace, "migration:history"),
  });
  const outbound = new Set<unknown>(),
    departed = new Set<string>();
  let open = 0;
  for (const row of journal) {
    const move = storedMove(row.value);
    if (move?.sourcePdsId !== hostId) continue;
    const { did, targetPdsId, phase } = move;
    const readable = typeof did === "string" && typeof targetPdsId === "string";
    if (readable && (phase === "complete" || phase === "refused")) {
      if (phase === "complete") departed.add(did);
      continue;
    }
    open += 1;
    outbound.add(did);
  }
  return { open, outbound, departed };
}

/** Dispatched or recovery-approved attempts aimed at any URL of the host. */
async function countUncertainAttempts(
  db: DatabaseExecutor,
  revisions: HostRevisions,
): Promise<number> {
  // Every URL a request to this host can name.
  const urls = new Set(
    revisions
      .flatMap((revision) => [revision.public_url, revision.internal_url])
      .map(canonicalUrl),
  );
  const attempts = await db.read("external_operation_attempts", {
    where: inArray(db.tables.external_operation_attempts.state, [
      "dispatched",
      "recovery-approved",
    ]),
  });
  return attempts.filter((attempt) => urls.has(canonicalUrl(attempt.target)))
    .length;
}

async function readDrain(
  db: DatabaseExecutor,
  hostId: string,
): Promise<"none" | "active"> {
  const drains = db.tables.pds_host_drains;
  const running = await db.read("pds_host_drains", {
    where: and(eq(drains.host_id, hostId), eq(drains.state, "active")),
    limit: 1,
  });
  return running.length ? "active" : "none";
}

async function readImportState(
  db: DatabaseExecutor,
  hostId: string,
): Promise<"none" | "pending" | "open"> {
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
  if (host?.import_state === "pending") return "pending";
  return "none";
}

/** Distinct DIDs with a persisted departure hold naming this host. */
async function readDepartureHolds(
  db: DatabaseExecutor,
  hostId: string,
): Promise<string[]> {
  const rows = await db.read("account_departure_holds", {
    where: eq(db.tables.account_departure_holds.source_host_id, hostId),
  });
  return [...new Set(rows.map((row) => row.did))];
}

/**
 * DR-1 class R2: the attempt ids of the standalone keys of the host and of the
 * unused keys of the completed moves into it.
 */
async function readReservedKeys(
  db: DatabaseExecutor,
  hostId: string,
): Promise<string[]> {
  const reservations = db.tables.pds_placement_reservations;
  const keys = await db.read("pds_placement_reservations", {
    where: and(
      eq(reservations.host_id, hostId),
      eq(reservations.purpose, "unbound-key"),
      eq(reservations.state, "dispatched"),
    ),
  });
  // A dispatched standalone key whose operation finished allocated a key
  // no account uses. One whose operation is unfinished is open work, already
  // counted in `reservations`; one never dispatched allocated nothing.
  const operations = keys.length
    ? await db.read("authority_operations", {
        where: inArray(
          db.tables.authority_operations.id,
          keys.map((key) => key.operation_id),
        ),
      })
    : [];
  const allocated = new Set(
    operations
      .filter(
        (operation) => !operation.pending && operation.state === "complete",
      )
      .map((operation) => operation.id),
  );
  const standalone = keys
    .filter((key) => allocated.has(key.operation_id))
    .map((key) => key.first_attempt_id ?? key.id);
  return [...standalone, ...(await unusedMoveKeys(db, hostId))];
}

/**
 * The obligations a host keeps (DR-1 classes R1 to R3): their counts and one
 * SHA-256 digest over their identities, each class sorted. The report, the
 * release and `retire` all take them from here. `retained` is the deduplicated
 * union of DIDs with a source copy left on the host: completed managed moves
 * while the account is not placed on the host (a move away and back leaves
 * none), `departed` account rows on the host, and `account_departures`
 * receipts naming the host as `source_host_id` while the account is not placed
 * back on that host (same-host return reclaims the retained deactivated actor).
 */
async function retentionObligations(
  db: DatabaseExecutor,
  hostId: string,
  accounts: Awaited<ReturnType<typeof readAccounts>>,
  moves: Awaited<ReturnType<typeof readOutboundMoves>>,
) {
  const departures = await db.read("account_departures", {
    where: eq(db.tables.account_departures.source_host_id, hostId),
  });
  const retainedSet = new Set<string>(accounts.departed);
  for (const did of moves.departed)
    if (!accounts.placed.has(did)) retainedSet.add(did);
  for (const row of departures)
    if (!accounts.placed.has(row.did)) retainedSet.add(row.did);
  const retained = [...retainedSet].sort(byOrder);
  const reservedKeys = (await readReservedKeys(db, hostId)).sort(byOrder);
  const deletedAccounts = accounts.deleted.sort(byOrder);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        retainedSources: retained,
        reservedKeys,
        deletedAccounts,
      }),
    )
    .digest("hex");
  const counts: PdsRetentionCounts = {
    retainedSources: retained.length,
    reservedKeys: reservedKeys.length,
    deletedAccounts: deletedAccounts.length,
  };
  return { retained, counts, digest };
}

/** The host's latest release, and whether it covers the obligations that exist
 * now. Releases of one host are created in strictly increasing time. */
async function readRelease(
  db: DatabaseExecutor,
  hostId: string,
  digest: string,
): Promise<PdsRetirementBlockers["retention"]["released"]> {
  const releases = db.tables.pds_host_retention_releases;
  const [latest] = await db.read("pds_host_retention_releases", {
    where: eq(releases.host_id, hostId),
    orderBy: [desc(releases.created_at)],
    limit: 1,
  });
  if (!latest) return null;
  return {
    releasedBy: "operator",
    releasedAt: latest.created_at,
    obligations: {
      retainedSources: latest.retained_sources,
      reservedKeys: latest.reserved_keys,
      deletedAccounts: latest.deleted_accounts,
    },
    current: latest.digest === digest,
  };
}

/** What stands in the way of retiring one host: accounts still placed there,
 * work still open on it, and the copies and keys it retains. Reads only, in
 * one transaction, so the counts describe one state. It refuses nothing;
 * which of this blocks retirement is `blocksRetirement`. `digest` identifies
 * the retained obligations a release covers. A host with no stored revision
 * has nothing to report on and throws `PdsEnrollmentIdentityInvalid`. */
export async function readRetirementState(
  db: DatabaseExecutor,
  hostId: string,
): Promise<{ report: PdsRetirementBlockers; digest: string }> {
  return db.transact(async () => {
    const revisions = await db.read("pds_host_revisions", {
      where: eq(db.tables.pds_host_revisions.host_id, hostId),
    });
    if (!revisions.length) throw new Error("PdsEnrollmentIdentityInvalid");
    const accounts = await readAccounts(db, hostId);
    const departureHolds = await readDepartureHolds(db, hostId);
    const work = await unfinishedModeWork(db, hostId);
    const moves = await readOutboundMoves(db, hostId);
    const { retained, counts, digest } = await retentionObligations(
      db,
      hostId,
      accounts,
      moves,
    );
    return {
      digest,
      report: {
        placements: accounts.placements,
        deletedAccounts: counts.deletedAccounts,
        departureHolds: departureHolds.length,
        operations: {
          claimedArrivals: work.claimedArrivals,
          reservations: work.reservations,
          outboundMoves: moves.open,
          uncertainAttempts: await countUncertainAttempts(db, revisions),
          drain: await readDrain(db, hostId),
          import: await readImportState(db, hostId),
        },
        retention: {
          retainedSources: counts.retainedSources,
          reservedKeys: counts.reservedKeys,
          released: await readRelease(db, hostId, digest),
        },
        samples: {
          placements: sample(accounts.live),
          outboundMoves: sample(moves.outbound),
          retainedSources: sample(retained),
          departureHolds: sample(departureHolds),
        },
      },
    };
  });
}

export async function readRetirementBlockers(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsRetirementBlockers> {
  return (await readRetirementState(db, hostId)).report;
}

/**
 * Whether anything the operator must settle first stands on the host: a placed
 * account, unfinished work or an active drain run. No release covers these.
 */
export function hasOpenWork(report: PdsRetirementBlockers): boolean {
  const { operations } = report;
  return (
    operations.drain !== "none" ||
    operations.import !== "none" ||
    [
      ...Object.values(report.placements),
      report.departureHolds,
      operations.claimedArrivals,
      ...Object.values(operations.reservations),
      operations.outboundMoves,
      operations.uncertainAttempts,
    ].some((count) => count > 0)
  );
}

/**
 * Whether anything in the report keeps the host from being retired: open work,
 * or a deleted account's row, a retained copy or a reserved key that no
 * current release covers. The one list of the fields that block.
 */
export function blocksRetirement(report: PdsRetirementBlockers): boolean {
  return (
    hasOpenWork(report) ||
    (report.retention.released?.current !== true &&
      [
        report.deletedAccounts,
        report.retention.retainedSources,
        report.retention.reservedKeys,
      ].some((count) => count > 0))
  );
}

const placementOnly: ReadonlySet<ReferenceKind> = new Set(["placement"]);
const placementOrRetention: ReadonlySet<ReferenceKind> = new Set([
  "placement",
  "retention",
]);

/** The references that keep a host from being retired. A current release
 * covers the retention references. */
export function retirementRefusals(
  report: PdsRetirementBlockers,
): ReadonlySet<ReferenceKind> {
  return report.retention.released?.current === true
    ? placementOnly
    : placementOrRetention;
}

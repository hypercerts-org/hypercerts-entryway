import { isValidDid } from "@atproto/syntax";
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import type { PdsRetirementBlockers } from "../pds-registry.port.js";
import { unfinishedModeWork } from "./pds-registry-enrollment-guard.js";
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

/** The first DIDs of one class, ordered. A value that is not a DID is left
 * out, so no handle, address or token can reach the report through a damaged
 * stored record. Every sample goes through here. */
function sample(dids: Iterable<unknown>): string[] {
  const shown = [];
  for (const did of dids)
    if (typeof did === "string" && isValidDid(did)) shown.push(did);
  return [...new Set(shown)]
    .sort((a, b) => Number(a > b) - Number(a < b))
    .slice(0, maxSample);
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
  let deleted = 0;
  for (const account of accounts) {
    placed.add(account.did);
    switch (account.status) {
      case "deleted":
        deleted += 1;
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
  return { placements, deleted, placed, live };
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

/**
 * DR-1 class R2: the standalone keys of the host and the unused keys of the
 * completed moves into it.
 */
async function countReservedKeys(
  db: DatabaseExecutor,
  hostId: string,
): Promise<number> {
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
  const standalone = keys.filter((key) =>
    allocated.has(key.operation_id),
  ).length;
  return standalone + (await unusedMoveKeys(db, hostId)).length;
}

/** What stands in the way of retiring one host: accounts still placed there,
 * work still open on it, and the copies and keys it retains. Reads only, in
 * one transaction, so the counts describe one state. It refuses nothing;
 * which of this blocks retirement is `blocksRetirement`. A host with no
 * stored revision has nothing to report on and throws
 * `PdsEnrollmentIdentityInvalid`. */
export async function readRetirementBlockers(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsRetirementBlockers> {
  return db.transact(async () => {
    const revisions = await db.read("pds_host_revisions", {
      where: eq(db.tables.pds_host_revisions.host_id, hostId),
    });
    if (!revisions.length) throw new Error("PdsEnrollmentIdentityInvalid");
    const accounts = await readAccounts(db, hostId);
    const work = await unfinishedModeWork(db, hostId);
    const moves = await readOutboundMoves(db, hostId);
    // A source copy left behind by a completed move is retained only while
    // the account is elsewhere; a move away and back leaves none.
    const retained = new Set(
      [...moves.departed].filter((did) => !accounts.placed.has(did)),
    );
    return {
      placements: accounts.placements,
      deletedAccounts: accounts.deleted,
      operations: {
        claimedArrivals: work.claimedArrivals,
        reservations: work.reservations,
        outboundMoves: moves.open,
        uncertainAttempts: await countUncertainAttempts(db, revisions),
        drain: await readDrain(db, hostId),
      },
      retention: {
        retainedSources: retained.size,
        reservedKeys: await countReservedKeys(db, hostId),
      },
      samples: {
        placements: sample(accounts.live),
        outboundMoves: sample(moves.outbound),
        retainedSources: sample(retained),
      },
    };
  });
}

/**
 * Whether anything in the report keeps the host from being retired: an
 * account or a deleted account's row, unfinished work, an active drain run, a
 * retained copy or a reserved key. The one list of the fields that block.
 */
export function blocksRetirement(report: PdsRetirementBlockers): boolean {
  const { operations } = report;
  return (
    operations.drain !== "none" ||
    [
      ...Object.values(report.placements),
      report.deletedAccounts,
      operations.claimedArrivals,
      ...Object.values(operations.reservations),
      operations.outboundMoves,
      operations.uncertainAttempts,
      report.retention.retainedSources,
      report.retention.reservedKeys,
    ].some((count) => count > 0)
  );
}

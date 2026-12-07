import { isValidDid } from "@atproto/syntax";
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type { PdsRetirementBlockers } from "../pds-registry.port.js";
import { unfinishedModeWork } from "./pds-registry-enrollment-guard.js";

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

/** What stands in the way of retiring one host: accounts still placed there,
 * work still open on it, and the copies and keys it retains. Reads only, in
 * one transaction, so the counts describe one state. It refuses nothing;
 * which of this blocks retirement is the lifecycle's decision. A host with no
 * stored revision has nothing to report on and throws
 * `PdsEnrollmentIdentityInvalid`. */
export async function readRetirementBlockers(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsRetirementBlockers> {
  const tables = db.tables;
  return db.transact(async () => {
    const revisions = await db.read("pds_host_revisions", {
      where: eq(tables.pds_host_revisions.host_id, hostId),
    });
    if (!revisions.length) throw new Error("PdsEnrollmentIdentityInvalid");
    // Every URL a request to this host can name.
    const urls = new Set(
      revisions
        .flatMap((revision) => [revision.public_url, revision.internal_url])
        .map(canonicalUrl),
    );

    const accounts = await db.read("accounts", {
      where: eq(tables.accounts.pds_id, hostId),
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
    let deletedAccounts = 0;
    for (const account of accounts) {
      placed.add(account.did);
      switch (account.status) {
        case "deleted":
          deletedAccounts += 1;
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

    const work = await unfinishedModeWork(db, hostId);

    // One row per managed move ever made. `unfinishedModeWork` counts moves
    // into a host; these are the moves out of it.
    const journal = await db.read("key_value_state", {
      where: eq(tables.key_value_state.namespace, "migration:history"),
    });
    const outbound = new Set<unknown>(),
      departed = new Set<string>();
    let outboundMoves = 0;
    for (const row of journal) {
      const move = storedMove(row.value);
      if (move?.sourcePdsId !== hostId) continue;
      const did = move.did,
        targetPdsId = move.targetPdsId,
        phase = move.phase;
      const readable =
        typeof did === "string" && typeof targetPdsId === "string";
      if (readable && (phase === "complete" || phase === "refused")) {
        if (phase === "complete") departed.add(did);
        continue;
      }
      // Open, or not readable as a move: both stay on the report. The
      // reference proof is what refuses a record nobody can read.
      outboundMoves += 1;
      outbound.add(did);
    }
    // A source copy left behind by a completed move is retained only while
    // the account is elsewhere; a move away and back leaves none.
    const retained = new Set([...departed].filter((did) => !placed.has(did)));

    const uncertainAttempts = (
      await db.read("external_operation_attempts", {
        where: inArray(tables.external_operation_attempts.state, [
          "dispatched",
          "recovery-approved",
        ]),
      })
    ).filter((attempt) => urls.has(canonicalUrl(attempt.target))).length;

    const drains = tables.pds_host_drains;
    const drain = (
      await db.read("pds_host_drains", {
        where: and(eq(drains.host_id, hostId), eq(drains.state, "active")),
        limit: 1,
      })
    ).length
      ? "active"
      : "none";

    const reservations = tables.pds_placement_reservations;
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
            tables.authority_operations.id,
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
    const reservedKeys = keys.filter((key) =>
      allocated.has(key.operation_id),
    ).length;

    return {
      placements,
      deletedAccounts,
      operations: {
        claimedArrivals: work.claimedArrivals,
        reservations: work.reservations,
        outboundMoves,
        uncertainAttempts,
        drain,
      },
      retention: { retainedSources: retained.size, reservedKeys },
      samples: {
        placements: sample(live),
        outboundMoves: sample(outbound),
        retainedSources: sample(retained),
      },
    };
  });
}

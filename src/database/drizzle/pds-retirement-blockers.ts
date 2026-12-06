import { isValidDid } from "@atproto/syntax";
import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type { PdsRetirementBlockers } from "../pds-registry.port.js";
import {
  assertNoPdsHostReferences,
  unfinishedModeWork,
} from "./pds-registry-enrollment-guard.js";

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

/** A DID an operator may be shown; a stored value that is not a DID is left
 * out, so no handle, address or token can reach the report through a
 * damaged record. */
function sampleDid(value: unknown): string | undefined {
  return typeof value === "string" && isValidDid(value) ? value : undefined;
}

/** The first DIDs of one class, ordered. */
const sample = (dids: Set<string>): string[] =>
  [...dids].sort().slice(0, maxSample);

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

/** Whether the reference proof can read every stored record that names the
 * host. Records it has decoded but that name the host count as mapped:
 * retirement refuses them by name, not as unreadable. */
async function referenceState(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsRetirementBlockers["references"]> {
  try {
    await assertNoPdsHostReferences(db, hostId);
    return "mapped";
  } catch (error) {
    const code = error instanceof Error ? error.message : undefined;
    if (code === "PdsEnrollmentReferencesUnmapped") return "unmapped";
    if (code === "PdsEnrollmentReferencesExist") return "mapped";
    throw error;
  }
}

/** What stands in the way of retiring one host: accounts still placed there,
 * work still open on it, retained copies and keys, and whether the reference
 * proof can read the authority. Reads only, in one transaction, so the counts
 * describe one state. It refuses nothing; which of this blocks retirement is
 * the lifecycle's decision. */
export async function readRetirementBlockers(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsRetirementBlockers> {
  const tables = db.tables;
  return db.transact(async () => {
    const accounts = await db.read("accounts", {
      where: eq(tables.accounts.pds_id, hostId),
    });
    const placements = {
      active: 0,
      deactivated: 0,
      provisioning: 0,
    };
    // Every DID with a row on the host, whatever its status, and the DIDs an
    // operator can still move off it.
    const placed = new Set<string>(),
      live = new Set<string>();
    let deletedAccounts = 0;
    for (const account of accounts) {
      placed.add(account.did);
      const did = sampleDid(account.did);
      switch (account.status) {
        case "deleted":
          deletedAccounts += 1;
          break;
        case "active":
        case "deactivated":
        case "provisioning":
          placements[account.status] += 1;
          if (did) live.add(did);
      }
    }

    const work = await unfinishedModeWork(db, hostId);

    // One row per managed move ever made. `unfinishedModeWork` counts moves
    // into a host; these are the moves out of it.
    const journal = await db.read("key_value_state", {
      where: eq(tables.key_value_state.namespace, "migration:history"),
    });
    const outbound = new Set<string>(),
      departed = new Set<string>();
    let outboundMoves = 0;
    for (const row of journal) {
      const move = storedMove(row.value);
      if (!move || move.sourcePdsId !== hostId) continue;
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
      const shown = sampleDid(did);
      if (shown) outbound.add(shown);
    }
    // A source copy left behind by a completed move is retained only while
    // the account is elsewhere; a move away and back leaves none.
    const retained = new Set([...departed].filter((did) => !placed.has(did)));

    const urls = new Set(
      (
        await db.read("pds_host_revisions", {
          where: eq(tables.pds_host_revisions.host_id, hostId),
        })
      )
        .flatMap((revision) => [revision.public_url, revision.internal_url])
        .map(canonicalUrl),
    );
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
      references: await referenceState(db, hostId),
      samples: {
        placements: sample(live),
        outboundMoves: sample(outbound),
        retainedSources: sample(retained),
      },
    };
  });
}

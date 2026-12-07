import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type { PdsUnusedMoveKeys } from "../pds-registry.port.js";
import type { StoredRow } from "../executor.js";
import { isRecord } from "./pds-reference-proof.js";

type Attempt = StoredRow<"external_operation_attempts">;

/** The journal field each key reservation's result holds its key in. */
const keyFields: Record<string, "signingKey" | "kemKey"> = {
  "reserve-target-key": "signingKey",
  "reserve-target-kem-key": "kemKey",
};

/** The object a JSON row holds, or undefined when it holds none. */
function parsedObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key an acknowledged key reservation allocated, compared by value. None
 * when the step reserves no key, the host allocated none (it answers null) or
 * the result does not say.
 */
function allocatedKey(attempt: Attempt): string | undefined {
  if (attempt.result === null) return undefined;
  const step = attempt.step.split(":")[0] ?? "";
  const field = Object.hasOwn(keyFields, step) ? keyFields[step] : undefined;
  const key = field && parsedObject(attempt.result)?.[field];
  return typeof key === "string" ? key : undefined;
}

/**
 * The key allocations of completed managed moves into a host that no record of
 * the move uses: the attempt ids of the acknowledged key reservations whose
 * key is neither the move journal's `signingKey` nor its `kemKey`. Only a
 * repaired destination creation leaves one: its superseded key. A move that is
 * not complete, as its operation row or its journal says, is open work and is
 * left out; so is one whose journal cannot be read, which the reference proof
 * refuses. Reads only, in one
 * transaction, and no snapshot; the ids are ordered. The retirement report
 * counts them and a retention release digests them. Nothing is released here.
 */
export async function unusedMoveKeys(
  db: DatabaseExecutor,
  hostId: string,
): Promise<PdsUnusedMoveKeys> {
  const tables = db.tables;
  return db.transact(async () => {
    const reservations = tables.pds_placement_reservations;
    const moves = await db.read("pds_placement_reservations", {
      where: and(
        eq(reservations.host_id, hostId),
        eq(reservations.purpose, "managed-migration"),
        eq(reservations.state, "dispatched"),
      ),
    });
    const completed = moves.length
      ? (
          await db.read("authority_operations", {
            where: inArray(
              tables.authority_operations.id,
              moves.map((row) => row.operation_id),
            ),
          })
        )
          .filter(
            (operation) => operation.state === "complete" && !operation.pending,
          )
          .map((operation) => operation.id)
      : [];
    if (!completed.length) return [];
    const keysInUse = new Map<string, Set<unknown>>();
    for (const row of await db.read("key_value_state", {
      where: eq(tables.key_value_state.namespace, "migration:history"),
    })) {
      const move = parsedObject(row.value);
      if (move?.phase !== "complete") continue;
      keysInUse.set(
        String(move.authorityOperationId),
        new Set([move.signingKey, move.kemKey]),
      );
    }
    const attempts = tables.external_operation_attempts;
    const keys = await db.read("external_operation_attempts", {
      where: and(
        inArray(attempts.operation_id, completed),
        eq(attempts.state, "acknowledged"),
      ),
    });
    const unused = [];
    for (const attempt of keys) {
      const key = allocatedKey(attempt);
      const inUse = keysInUse.get(attempt.operation_id);
      if (inUse && key !== undefined && !inUse.has(key))
        unused.push(attempt.id);
    }
    return unused.sort((a, b) => Number(a > b) - Number(a < b));
  });
}

import { eq, lte } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";

/**
 * Fixed-window request budgets shared by every node. Each call spends one unit
 * and reports whether the caller is still within its budget. The rows are
 * operational state, not product records, and expire with their window.
 */
export function createRequestLimits(db: DatabaseExecutor) {
  const table = db.tables.request_limits;
  return {
    async spend(
      key: string,
      limit: number,
      windowMs: number,
    ): Promise<{ allowed: boolean; retryAfterMs: number }> {
      if (
        !key ||
        key.length > 512 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        !Number.isSafeInteger(windowMs) ||
        windowMs < 1
      )
        throw new Error("InvalidRequestLimit");
      return db.transact(async () => {
        const now = await db.databaseTime();
        await db.remove("request_limits", lte(table.window_ends_at, now));
        const [row] = await db.read("request_limits", {
          where: eq(table.key, key),
          limit: 1,
        });
        if (!row) {
          await db.insert("request_limits", {
            key,
            count: 1,
            window_ends_at: now + windowMs,
          });
          return { allowed: true, retryAfterMs: 0 };
        }
        const retryAfterMs = row.window_ends_at - now;
        if (row.count >= limit) return { allowed: false, retryAfterMs };
        await db.update(
          "request_limits",
          { count: row.count + 1 },
          eq(table.key, key),
        );
        return { allowed: true, retryAfterMs: 0 };
      });
    },
  };
}

export type RequestLimits = ReturnType<typeof createRequestLimits>;

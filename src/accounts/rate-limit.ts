import { HttpError } from "../http/http-error.mjs";
import type { AuthorityDatabase } from "../database/connection.js";

/** A fixed-window counter in the shared database: at most `limit` calls per
 * `window` milliseconds for each key, on every node. */
export function createRateLimit(db: AuthorityDatabase) {
  return async (key: string, limit = 5, window = 600_000): Promise<void> =>
    db.transact(async () => {
      const now = Date.now();
      const old = (await db.get("entryway:limits", key)) as {
        count: number;
        until: number;
      } | null;
      const row =
        old && old.until > now ? old : { count: 0, until: now + window };
      if (row.count >= limit)
        throw new HttpError(
          429,
          "RateLimitExceeded",
          "Please wait before trying again",
        );
      await db.set("entryway:limits", key, { ...row, count: row.count + 1 });
    });
}

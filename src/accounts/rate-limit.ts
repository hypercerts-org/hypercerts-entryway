import { isIP } from "node:net";
import { HttpError } from "../http/http-error.mjs";
import type { AuthorityDatabase } from "../database/connection.js";

/** Normalize client addresses for rate-limit keys: strip IPv4-mapped IPv6
 * prefixes and group IPv6 addresses by /56 so host-bit rotation cannot bypass
 * per-address limits. */
export function normalizeClientIp(ip: string | undefined): string {
  const raw =
    (ip ?? "")
      .trim()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!raw) return "unknown";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(raw);
  if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
  const version = isIP(raw);
  if (version === 4) return raw;
  if (version !== 6) return raw.slice(0, 64);
  // Expand IPv6 into 8 16-bit hextets and zero everything below /56.
  const [head = "", tail] = raw.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const expand = (parts: string[]): number[] => {
    const out: number[] = [];
    for (const part of parts) {
      if (part.includes(".")) {
        const octets = part.split(".").map((n) => Number.parseInt(n, 10));
        out.push(
          ((octets[0] ?? 0) << 8) | (octets[1] ?? 0),
          ((octets[2] ?? 0) << 8) | (octets[3] ?? 0),
        );
      } else {
        out.push(Number.parseInt(part, 16) || 0);
      }
    }
    return out;
  };
  const leftNums = expand(left);
  const rightNums = expand(right);
  const missing = Math.max(0, 8 - leftNums.length - rightNums.length);
  const hextets =
    tail === undefined
      ? leftNums.slice(0, 8)
      : [
          ...leftNums,
          ...new Array<number>(missing).fill(0),
          ...rightNums,
        ].slice(0, 8);
  while (hextets.length < 8) hextets.push(0);
  const h0 = (hextets[0] ?? 0).toString(16).padStart(4, "0");
  const h1 = (hextets[1] ?? 0).toString(16).padStart(4, "0");
  const h2 = (hextets[2] ?? 0).toString(16).padStart(4, "0");
  const h3 = ((hextets[3] ?? 0) & 0xff00).toString(16).padStart(4, "0");
  return `${h0}:${h1}:${h2}:${h3}::/56`;
}

export function retryAfterSecondsFromUntil(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

interface LimitBucket {
  count: number;
  until: number;
}

function readLimitBucket(value: unknown): LimitBucket | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.count !== "number" ||
    !Number.isFinite(record.count) ||
    typeof record.until !== "number" ||
    !Number.isFinite(record.until)
  )
    return null;
  return { count: record.count, until: record.until };
}

/** A fixed-window counter in the shared database: at most `limit` calls per
 * `window` milliseconds for each key, on every node. */
export function createRateLimit(db: AuthorityDatabase) {
  return async (key: string, limit = 5, window = 600_000): Promise<void> =>
    db.transact(async () => {
      const now = Date.now();
      const old = readLimitBucket(await db.get("entryway:limits", key));
      const row =
        old && old.until > now ? old : { count: 0, until: now + window };
      if (row.count >= limit)
        throw new HttpError(
          429,
          "RateLimitExceeded",
          "Please wait before trying again",
          { retryAfterSeconds: retryAfterSecondsFromUntil(row.until, now) },
        );
      await db.set("entryway:limits", key, { ...row, count: row.count + 1 });
    });
}

/** A failure-only fixed-window limiter in the shared database. Valid requests
 * are never counted, while repeated failures lock out the key across every
 * node until the window expires. */
export function createFailureRateLimit(
  db: AuthorityDatabase,
  {
    namespace = "entryway:limits",
    limit = 30,
    windowMs = 15 * 60_000,
    message = "Too many failed attempts; try again later",
  }: {
    namespace?: string;
    limit?: number;
    windowMs?: number;
    message?: string;
  } = {},
) {
  const check = async (key: string): Promise<void> => {
    const now = Date.now();
    const row = readLimitBucket(await db.get(namespace, key));
    if (row && row.until > now && row.count >= limit)
      throw new HttpError(429, "RateLimitExceeded", message, {
        retryAfterSeconds: retryAfterSecondsFromUntil(row.until, now),
      });
  };
  const recordFailure = async (key: string): Promise<void> => {
    await db.transact(async () => {
      const now = Date.now();
      const old = readLimitBucket(await db.get(namespace, key));
      const row =
        old && old.until > now ? old : { count: 0, until: now + windowMs };
      await db.set(namespace, key, { ...row, count: row.count + 1 });
    });
  };
  return { check, recordFailure };
}

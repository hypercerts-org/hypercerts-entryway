import { hostname } from "node:os";
import type { Request, RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { canonicalBasic } from "./authorization-scheme.js";
import { equalSecret } from "../secret-equality.js";
import { HttpError } from "./http-error.mjs";
import {
  createFailureRateLimit,
  normalizeClientIp,
  retryAfterSecondsFromUntil,
} from "../accounts/rate-limit.js";
import type { AuthorityDatabase } from "../database/connection.js";

export interface PlatformLocator {
  replicaId?: string;
  deploymentId?: string;
}

/** Which process answered: its host name and, where the platform sets them,
 * its replica and deployment identifiers. */
export interface InstanceLocator {
  hostname: string;
  platform?: PlatformLocator;
}

export interface InstanceStatus extends InstanceLocator {
  instanceId: string;
  deploymentMode: string;
}

export interface AdminAuthFailureGuard {
  assertAllowed(
    req: Request,
    options?: { dbAvailable?: boolean },
  ): Promise<void>;
  recordFailure(
    req: Request,
    options?: { dbAvailable?: boolean },
  ): Promise<void>;
}

/** A new platform object holding only the non-empty identifiers, or nothing. */
function platformOf(
  replicaId?: string,
  deploymentId?: string,
): PlatformLocator | undefined {
  const platform: PlatformLocator = {};
  if (replicaId) platform.replicaId = replicaId;
  if (deploymentId) platform.deploymentId = deploymentId;
  return Object.keys(platform).length > 0 ? platform : undefined;
}

/** Allow-list: the host name and exactly two platform variables. */
export function readInstanceLocator(
  env: Record<string, string | undefined>,
): InstanceLocator {
  const platform = platformOf(
    env.RAILWAY_REPLICA_ID,
    env.RAILWAY_DEPLOYMENT_ID,
  );
  return platform
    ? { hostname: hostname(), platform }
    : { hostname: hostname() };
}

/** Exactly instanceId, deploymentMode, hostname and, when present, platform. */
export function instanceStatus(input: {
  instanceId: string;
  deploymentMode: "single-node" | "multi-node";
  locator: InstanceLocator;
}): InstanceStatus {
  const status: InstanceStatus = {
    instanceId: input.instanceId,
    deploymentMode: input.deploymentMode,
    hostname: input.locator.hostname,
  };
  const platform = platformOf(
    input.locator.platform?.replicaId,
    input.locator.platform?.deploymentId,
  );
  if (platform) status.platform = platform;
  return status;
}

/** The /_ready gate used by both applications. */
export function operatorStatusAuthorized(
  authorization: string | undefined,
  adminPassword: string,
): boolean {
  const credentials = Buffer.from(`admin:${adminPassword}`).toString("base64");
  return equalSecret(canonicalBasic(authorization), `Basic ${credentials}`);
}

/** Counts only rejected credentials (401): 60 per 15 minutes per client
 * address. Valid requests are never counted, but are refused with 429 while
 * the limit is reached. */
export function operatorStatusRateLimit(): RequestHandler {
  return rateLimit({
    windowMs: 15 * 60_000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req, res) => res.statusCode !== 401,
    handler: (_req, res) => {
      res.sendStatus(429);
    },
  });
}

/** Shared database-backed Basic administrator authentication failure limiter
 * across all admin endpoints and replicas (IPv6 /56-normalized). Falls back to
 * a bounded per-process counter only when the database itself is unreachable
 * so `/_ready` remains protected during database outages. */
export function createAdminAuthFailureGuard(
  db: AuthorityDatabase,
  {
    scope = "admin-auth-ip",
    limit = 30,
    windowMs = 15 * 60_000,
    maxFallbackEntries = 1000,
  }: {
    scope?: string;
    limit?: number;
    windowMs?: number;
    maxFallbackEntries?: number;
  } = {},
): AdminAuthFailureGuard {
  const shared = createFailureRateLimit(db, {
    limit,
    windowMs,
    message:
      "Too many failed administrator authentication attempts; try again later",
  });
  const cap = Math.max(1, Math.trunc(maxFallbackEntries));
  const fallback = new Map<string, { count: number; until: number }>();
  const keyFor = (req: Request) => `${scope}:${normalizeClientIp(req.ip)}`;
  const checkFallback = (key: string) => {
    const now = Date.now();
    const row = fallback.get(key);
    if (row && row.until <= now) {
      fallback.delete(key);
      return;
    }
    if (row && row.count >= limit)
      throw new HttpError(
        429,
        "RateLimitExceeded",
        "Too many failed administrator authentication attempts; try again later",
        { retryAfterSeconds: retryAfterSecondsFromUntil(row.until, now) },
      );
  };
  const recordFallback = (key: string) => {
    const now = Date.now();
    const old = fallback.get(key);
    const row =
      old && old.until > now ? old : { count: 0, until: now + windowMs };
    // Refresh insertion order on update so eviction always drops the oldest entry.
    if (fallback.has(key)) fallback.delete(key);
    else if (fallback.size >= cap) {
      for (const [candidate, value] of fallback) {
        if (value.until <= now) fallback.delete(candidate);
      }
      while (fallback.size >= cap) {
        const oldest = fallback.keys().next().value;
        if (oldest === undefined) break;
        fallback.delete(oldest);
      }
    }
    fallback.set(key, { ...row, count: row.count + 1 });
  };
  return {
    async assertAllowed(
      req: Request,
      options?: { dbAvailable?: boolean },
    ): Promise<void> {
      const key = keyFor(req);
      checkFallback(key);
      if (options?.dbAvailable === false) return;
      try {
        await shared.check(key);
      } catch (error) {
        if (error instanceof HttpError && error.status === 429) throw error;
        // Database unavailable: fallback check already enforced above.
      }
    },
    async recordFailure(
      req: Request,
      options?: { dbAvailable?: boolean },
    ): Promise<void> {
      const key = keyFor(req);
      if (options?.dbAvailable === false) {
        recordFallback(key);
        return;
      }
      try {
        await shared.recordFailure(key);
      } catch {
        recordFallback(key);
      }
    },
  };
}

import { hostname } from "node:os";
import type { RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import { canonicalBasic } from "./authorization-scheme.js";
import { equalSecret } from "../secret-equality.js";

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

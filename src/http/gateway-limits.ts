import type { Response } from "express";
import { MemoryStore, type Options } from "express-rate-limit";
import { HttpError } from "./http-error.mjs";

/** How many requests a minute one process takes for one PDS from all holders of
 * its delegated keys together. An operator can make many keys for a PDS, so a
 * limit for each key would bound nothing. */
const DELEGATED_REQUESTS = 600;
const REQUEST_WINDOW_MS = 60_000;

/** How many requests by those holders may wait for the PDS at the same time.
 * Repository reads, which last longer, have a limit of their own. */
const MAX_OPEN_CALLS = 20;

/** When to try again after a refusal because too much is open. Nothing tells
 * when a place is free. */
const OPEN_RETRY_SECONDS = 5;

function tooMany(res: Response, seconds: number, message: string): HttpError {
  res.set("Retry-After", String(seconds));
  return new HttpError(429, "RateLimitExceeded", message);
}

/** Runs at most `most` pieces of work for each host at the same time, and
 * refuses any other. A place is free again when its work has ended, however it
 * ended. */
export function createOpenLimit(most: number, message: string) {
  const open = new Map<string, number>();
  return async <T>(
    hostId: string,
    res: Response,
    work: () => Promise<T>,
  ): Promise<T> => {
    const count = open.get(hostId) ?? 0;
    if (count >= most) throw tooMany(res, OPEN_RETRY_SECONDS, message);
    open.set(hostId, count + 1);
    try {
      return await work();
    } finally {
      const left = open.get(hostId)! - 1;
      if (left) open.set(hostId, left);
      else open.delete(hostId);
    }
  };
}

/** The limits on what the holders of delegated credentials for a PDS ask of
 * Entryway, counted by the host that the credential is for. The shared
 * administrator password has none. */
export function createGatewayLimits() {
  const requests = new MemoryStore();
  requests.init({ windowMs: REQUEST_WINDOW_MS } as Options);
  return {
    /** Counts a request, and refuses it when it is one too many. */
    async countRequest(hostId: string, res: Response): Promise<void> {
      const { totalHits, resetTime } = await requests.increment(hostId);
      if (totalHits <= DELEGATED_REQUESTS) return;
      const wait = resetTime!.getTime() - Date.now();
      throw tooMany(
        res,
        Math.max(1, Math.ceil(wait / 1000)),
        "Too many requests with delegated credentials for this PDS; try again later",
      );
    },
    /** Around everything that calls the PDS, besides repository reads. */
    whileCallingPds: createOpenLimit(
      MAX_OPEN_CALLS,
      "Too many requests with delegated credentials wait for this PDS; try again later",
    ),
    resetHost: (hostId: string) => requests.resetKey(hostId),
  };
}

export type GatewayLimits = ReturnType<typeof createGatewayLimits>;

import type * as plc from "@did-plc/lib";
import { plcPointsToManagedHost } from "./departure-verifier.js";
import { readCustodyObservation } from "./observations.js";

const plcDidPattern = /^did:plc:[a-z2-7]{24}$/;

export type OpportunisticDepartureQueries = {
  readActiveManagedPlcEndpoint(did: string): Promise<string | null>;
};

export type OpportunisticDepartureOptions<TResult = unknown> = {
  queries: OpportunisticDepartureQueries;
  plcClient: plc.Client;
  observeDeparture: (did: string) => Promise<TResult>;
  cooldownMs?: number | undefined;
  maxTrackedDids?: number | undefined;
  maxInFlight?: number | undefined;
  now?: (() => number) | undefined;
  onError?: ((did: string, errorCode: string) => void) | undefined;
};

export type OpportunisticDepartureResult<TResult = unknown> =
  | { kind: "skipped" }
  | { kind: "cooldown" }
  | { kind: "saturated" }
  | { kind: "unchanged" }
  | { kind: "error-contained" }
  | TResult;

function isWithinCooldown(
  previous: number | undefined,
  timestamp: number,
  cooldownMs: number,
): boolean {
  return (
    previous !== undefined &&
    timestamp >= previous &&
    timestamp - previous < cooldownMs
  );
}

function recordCheckedDid(
  lastCheckedAt: Map<string, number>,
  did: string,
  timestamp: number,
  maxTrackedDids: number,
): void {
  if (lastCheckedAt.has(did)) lastCheckedAt.delete(did);
  else if (lastCheckedAt.size >= maxTrackedDids) {
    const oldest = lastCheckedAt.keys().next().value;
    if (oldest !== undefined) lastCheckedAt.delete(oldest);
  }
  lastCheckedAt.set(did, timestamp);
}

function safeErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
  )
    return (error as { code: string }).code;
  if (error instanceof Error && error.name) return error.name;
  return "UnknownError";
}

async function probeDidDeparture<TResult>(
  queries: OpportunisticDepartureQueries,
  plcClient: plc.Client,
  observeDeparture: (did: string) => Promise<TResult>,
  did: string,
  onError?: (did: string, errorCode: string) => void,
): Promise<OpportunisticDepartureResult<TResult>> {
  try {
    const expectedEndpoint = await queries.readActiveManagedPlcEndpoint(did);
    if (!expectedEndpoint) return { kind: "skipped" };
    const observation = await readCustodyObservation(plcClient, did, null);
    if (plcPointsToManagedHost(observation, expectedEndpoint))
      return { kind: "unchanged" };
    return await observeDeparture(did);
  } catch (error) {
    // Transient PLC/PDS outages during an opportunistic auth-path check
    // must never disrupt ordinary authentication or surface unhandled errors.
    onError?.(did, safeErrorCode(error));
    return { kind: "error-contained" };
  }
}

export function createOpportunisticDepartureObserver<TResult = unknown>({
  queries,
  plcClient,
  observeDeparture,
  cooldownMs = 60_000,
  maxTrackedDids = 10_000,
  maxInFlight = 32,
  now = Date.now,
  onError,
}: OpportunisticDepartureOptions<TResult>): (
  did: unknown,
) => Promise<OpportunisticDepartureResult<TResult>> {
  const lastCheckedAt = new Map<string, number>();
  const inFlight = new Map<
    string,
    Promise<OpportunisticDepartureResult<TResult>>
  >();

  return (did: unknown) => {
    if (typeof did !== "string" || !plcDidPattern.test(did))
      return Promise.resolve({ kind: "skipped" });
    const running = inFlight.get(did);
    if (running) return running;
    if (inFlight.size >= maxInFlight)
      return Promise.resolve({ kind: "saturated" });
    const timestamp = now();
    if (isWithinCooldown(lastCheckedAt.get(did), timestamp, cooldownMs))
      return Promise.resolve({ kind: "cooldown" });
    recordCheckedDid(lastCheckedAt, did, timestamp, maxTrackedDids);
    const tracked = Promise.resolve()
      .then(() =>
        probeDidDeparture(queries, plcClient, observeDeparture, did, onError),
      )
      .finally(() => {
        inFlight.delete(did);
      });
    inFlight.set(did, tracked);
    return tracked;
  };
}

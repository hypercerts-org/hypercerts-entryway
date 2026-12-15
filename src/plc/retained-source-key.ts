import type * as plc from "@did-plc/lib";
import { matchesManagedPlcEndpoint } from "./departure-key-policy.js";
import { readAuditedCustodyObservation } from "./observations.js";
import type { CustodyObservation } from "./types.js";

/**
 * After a public departure the retained source PDS still signs its own
 * service requests with the account's former repository key, while the DID
 * document already names the destination's key. Returns that former key: the
 * `atproto` verification method of the surviving operation on the account's
 * managed host that the move to the current destination followed. Later
 * operations may only update the same destination. Returns null when the
 * head names no PDS or a managed host, or when another host (managed or not)
 * sits between the source and the current destination.
 */
export function retainedSourceSigningKey(
  observation: CustodyObservation,
  sourcePlcEndpoint: string,
  managedPlcEndpoints: readonly string[],
): string | null {
  if (observation.snapshot.tombstone) return null;
  const surviving = observation.entries.filter((entry) => !entry.nullified);
  const head = surviving.at(-1)?.operation;
  if (head?.type !== "plc_operation") return null;
  const headEndpoint = head.services.atproto_pds?.endpoint;
  if (
    typeof headEndpoint !== "string" ||
    headEndpoint.length === 0 ||
    managedPlcEndpoints.some((endpoint) =>
      matchesManagedPlcEndpoint(headEndpoint, endpoint),
    )
  )
    return null;
  for (let index = surviving.length - 2; index >= 0; index -= 1) {
    const { operation } = surviving[index]!;
    if (operation.type !== "plc_operation") return null;
    const endpoint = operation.services.atproto_pds?.endpoint;
    if (sameEndpoint(endpoint, headEndpoint)) continue;
    return matchesManagedPlcEndpoint(endpoint, sourcePlcEndpoint)
      ? (operation.verificationMethods.atproto ?? null)
      : null;
  }
  return null;
}

/** The same outside destination, however its origin is spelled (host case,
 * default port, root slash); the path must match exactly. */
function sameEndpoint(endpoint: unknown, expected: string): boolean {
  if (typeof endpoint !== "string") return false;
  if (endpoint === expected) return true;
  return (
    URL.canParse(endpoint) &&
    URL.canParse(expected) &&
    new URL(endpoint).href === new URL(expected).href
  );
}

export type RetainedSourceKeyLookupDependencies = {
  getAccount(
    did: string,
  ): Promise<{ status: string; pdsId?: string } | null | undefined>;
  /** Live associated hosts; `plcEndpoint` is null when a host's URL cannot
   * appear in a PLC document. */
  associatedResources(): Promise<
    readonly { id: string; plcEndpoint: string | null }[]
  >;
  plcClient: plc.Client;
};

/** Resolves the former key for an active or deactivated account on a live
 * associated host from one audited directory read; null otherwise. */
export function createRetainedSourceKeyLookup(
  deps: RetainedSourceKeyLookupDependencies,
): (did: string) => Promise<string | null> {
  return async (did) => {
    const account = await deps.getAccount(did);
    if (!account || !["active", "deactivated"].includes(account.status))
      return null;
    const hosts = await deps.associatedResources();
    const source = hosts.find((host) => host.id === account.pdsId);
    if (!source?.plcEndpoint) return null;
    const { observation } = await readAuditedCustodyObservation(
      deps.plcClient,
      did,
    );
    return retainedSourceSigningKey(
      observation,
      source.plcEndpoint,
      hosts.flatMap((host) => (host.plcEndpoint ? [host.plcEndpoint] : [])),
    );
  };
}

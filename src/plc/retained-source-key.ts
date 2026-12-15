import { matchesManagedPlcEndpoint } from "./departure-key-policy.js";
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
    if (matchesManagedPlcEndpoint(endpoint, headEndpoint)) continue;
    return matchesManagedPlcEndpoint(endpoint, sourcePlcEndpoint)
      ? (operation.verificationMethods.atproto ?? null)
      : null;
  }
  return null;
}

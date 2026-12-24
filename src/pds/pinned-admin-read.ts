import { DomainError } from "../accounts/errors.js";
import { HttpError } from "../http/http-error.mjs";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { authorizeRegistryTarget } from "./registry-policy.mjs";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import type { registryPdsFetch } from "./registry-transport.mjs";

const credentialFields = new Set([
  "password",
  "adminpassword",
  "privatekey",
  "privatekeys",
  "accessjwt",
  "refreshjwt",
  "signingsecret",
]);

export interface PinnedAdminTargetInput {
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  hostId: string;
  revision: number;
  serviceDid: string;
  publicUrl: string;
  internalUrl: string;
}

export interface PinnedAdminTarget {
  internalUrl: string;
  authorization: string;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const invalidAdminResponse = (method: string): DomainError =>
  new DomainError(
    "AccountUnavailable",
    502,
    `The source PDS returned an invalid ${method} response`,
  );

/** The error a failed pinned admin read surfaces. The shared XRPC reader
 * copies an upstream failure's status, code and message into an `HttpError`
 * without the response validation a success reply gets, so an operator-run PDS
 * could place private text there. The upstream status class alone picks one of
 * two fixed errors that carry no upstream text: a 5xx or a 429 passes by itself
 * (`UpstreamUnavailable`, retryable) and any other status is an account
 * problem (`AccountUnavailable`). Transport failures that are not
 * `HttpError`s pass through unchanged. */
export function adminReadFailure(error: unknown, method: string): unknown {
  if (!(error instanceof HttpError)) return error;
  if (error.status >= 500 || error.status === 429)
    return new DomainError(
      "UpstreamUnavailable",
      503,
      `The source PDS is unavailable for ${method}`,
    );
  return new DomainError(
    "AccountUnavailable",
    502,
    `The source PDS could not complete ${method}`,
  );
}

/** The error of a pinned admin read that failed at any point. No text of the PDS
 * or the network is in it. */
export function pinnedReadFailure(error: unknown, method: string): unknown {
  if (error instanceof DomainError || error instanceof HttpError)
    return adminReadFailure(error, method);
  return new DomainError(
    "UpstreamUnavailable",
    503,
    `The source PDS is unavailable for ${method}`,
  );
}

/** Admin observations must not carry credentials, including in nested records.
 * Stock public additive fields remain allowed; this is not a content scanner. */
export function rejectAdminCredentials(value: unknown, method: string): void {
  const remaining: unknown[] = [value];
  while (remaining.length > 0) {
    const current = remaining.pop();
    if (Array.isArray(current)) {
      remaining.push(...current);
    } else if (isRecord(current)) {
      for (const [field, child] of Object.entries(current)) {
        if (credentialFields.has(field.toLowerCase())) {
          throw invalidAdminResponse(method);
        }
        remaining.push(child);
      }
    }
  }
}

/** Re-authorizes the pinned host revision and derives the admin Basic header.
 * Credentials never leave the caller's closure. */
export async function resolvePinnedAdminTarget(
  input: PinnedAdminTargetInput,
): Promise<PinnedAdminTarget> {
  const authorized: unknown = await authorizeRegistryTarget(
    input.placement,
    input.registryVerifier,
    {
      id: input.hostId,
      revision: input.revision,
      url: input.publicUrl,
      internalUrl: input.internalUrl,
      did: input.serviceDid,
    },
  );
  if (
    !isRecord(authorized) ||
    authorized.url !== input.publicUrl ||
    authorized.internalUrl !== input.internalUrl ||
    authorized.did !== input.serviceDid
  ) {
    throw Object.assign(new Error("PdsVerifierPolicyConflict"), {
      code: "PdsVerifierPolicyConflict",
    });
  }
  const credentials = await input.placement.resolveMigration(
    input.hostId,
    input.revision,
  );
  if (
    credentials?.url !== authorized.url ||
    credentials.internalUrl !== authorized.internalUrl ||
    credentials.did !== authorized.did ||
    typeof credentials.adminPassword !== "string" ||
    !credentials.adminPassword
  ) {
    throw new DomainError(
      "AccountUnavailable",
      502,
      "The source data server credentials are unavailable",
    );
  }
  return {
    internalUrl: authorized.internalUrl,
    authorization: `Basic ${Buffer.from(`admin:${credentials.adminPassword}`).toString("base64")}`,
  };
}

/** A host as placement resolves it. */
export interface PlacedPds {
  id: string;
  did: string;
  url: string;
  internalUrl: string;
  revision: number;
}

/** What a client of the administrator methods of a PDS is made with. */
export interface PinnedAdminDependencies {
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
}

/** The pinned target of a host, for one request or a few in a row. */
export const pinnedAdminTargetOf = (
  { placement, registryVerifier }: PinnedAdminDependencies,
  pds: PlacedPds,
): Promise<PinnedAdminTarget> =>
  resolvePinnedAdminTarget({
    placement,
    registryVerifier,
    hostId: pds.id,
    revision: pds.revision,
    serviceDid: pds.did,
    publicUrl: pds.url,
    internalUrl: pds.internalUrl,
  });

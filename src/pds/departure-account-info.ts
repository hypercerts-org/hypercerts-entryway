import { z } from "zod";
import { DomainError } from "../accounts/errors.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { HttpError } from "../http/http-error.mjs";
import { registryXrpc } from "./client.mjs";
import { authorizeRegistryTarget } from "./registry-policy.mjs";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const getAccountInfoMethod = "com.atproto.admin.getAccountInfo";
const deactivatedAtSchema = z.iso.datetime({ offset: true });
const credentialFields = new Set([
  "password",
  "adminpassword",
  "privatekey",
  "privatekeys",
  "accessjwt",
  "refreshjwt",
  "signingsecret",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalidResponse = (): DomainError =>
  new DomainError(
    "AccountUnavailable",
    502,
    `The source PDS returned an invalid ${getAccountInfoMethod} response`,
  );

/** Admin observations must not carry credentials, including in nested records.
 * Stock public additive fields remain allowed; this is not a content scanner. */
function rejectAdminCredentials(value: unknown): void {
  const remaining: unknown[] = [value];
  while (remaining.length > 0) {
    const current = remaining.pop();
    if (Array.isArray(current)) remaining.push(...current);
    else if (isRecord(current))
      for (const [field, child] of Object.entries(current)) {
        if (credentialFields.has(field.toLowerCase())) throw invalidResponse();
        remaining.push(child);
      }
  }
}

function isAbsentAccountError(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (error.status === 404) return true;
  return (
    error.status === 400 &&
    (error.error === "NotFound" || error.error === "AccountNotFound")
  );
}

export type DepartureSourceAccountInfoInput = {
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
  did: string;
  hostId: string;
  effectiveRevision: number;
  serviceDid: string;
  publicUrl: string;
  internalUrl: string;
};

export type DepartureSourceAccountInfo = {
  requestOrigin: string;
  deactivatedAt: string | null;
};

/** Read-only pinned com.atproto.admin.getAccountInfo probe for departure
 * verification. Keeps outbound admin credentials inside this closure and
 * records zero external_operation_attempts. */
export async function readDepartureSourceAccountInfo({
  placement,
  registryVerifier,
  registryTransport,
  did,
  hostId,
  effectiveRevision,
  serviceDid,
  publicUrl,
  internalUrl,
}: DepartureSourceAccountInfoInput): Promise<DepartureSourceAccountInfo> {
  const authorized: unknown = await authorizeRegistryTarget(
    placement,
    registryVerifier,
    {
      id: hostId,
      revision: effectiveRevision,
      url: publicUrl,
      internalUrl,
      did: serviceDid,
    },
  );
  if (
    !isRecord(authorized) ||
    authorized.url !== publicUrl ||
    authorized.internalUrl !== internalUrl ||
    authorized.did !== serviceDid
  )
    throw Object.assign(new Error("PdsVerifierPolicyConflict"), {
      code: "PdsVerifierPolicyConflict",
    });

  const credentials = await placement.resolveMigration(
    hostId,
    effectiveRevision,
  );
  if (
    !credentials ||
    credentials.url !== authorized.url ||
    credentials.internalUrl !== authorized.internalUrl ||
    credentials.did !== authorized.did ||
    typeof credentials.adminPassword !== "string" ||
    !credentials.adminPassword
  )
    throw new DomainError(
      "AccountUnavailable",
      502,
      "The source data server credentials are unavailable",
    );

  const requestOrigin = new URL(authorized.internalUrl).origin;
  const basicCredentials = Buffer.from(
    `admin:${credentials.adminPassword}`,
  ).toString("base64");
  const authorization = `Basic ${basicCredentials}`;

  let raw: unknown;
  try {
    raw = await registryXrpc(
      authorized.internalUrl,
      `${getAccountInfoMethod}?did=${encodeURIComponent(did)}`,
      undefined,
      authorization,
      registryVerifier,
      registryTransport ?? registryPdsFetch,
    );
  } catch (error: unknown) {
    if (isAbsentAccountError(error))
      return { requestOrigin, deactivatedAt: null };
    throw error;
  }

  rejectAdminCredentials(raw);
  if (!isRecord(raw) || raw.did !== did) throw invalidResponse();
  if (raw.deactivatedAt === undefined || raw.deactivatedAt === null)
    return { requestOrigin, deactivatedAt: null };

  const parsed = deactivatedAtSchema.safeParse(raw.deactivatedAt);
  if (!parsed.success || !Number.isFinite(Date.parse(parsed.data)))
    throw invalidResponse();
  return { requestOrigin, deactivatedAt: parsed.data };
}

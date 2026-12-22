import { isValidIsoDatetime } from "../accounts/identity-validation.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { HttpError } from "../http/http-error.mjs";
import { registryXrpc } from "./client.mjs";
import {
  adminReadFailure,
  invalidAdminResponse,
  isRecord,
  rejectAdminCredentials,
  resolvePinnedAdminTarget,
} from "./pinned-admin-read.js";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const getAccountInfoMethod = "com.atproto.admin.getAccountInfo";
const invalidResponse = () => invalidAdminResponse(getAccountInfoMethod);

export function isAbsentAccountError(error: unknown): boolean {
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
  const { internalUrl: pinnedInternalUrl, authorization } =
    await resolvePinnedAdminTarget({
      placement,
      registryVerifier,
      hostId,
      revision: effectiveRevision,
      serviceDid,
      publicUrl,
      internalUrl,
    });
  const requestOrigin = new URL(pinnedInternalUrl).origin;

  let raw: unknown;
  try {
    raw = await registryXrpc(
      pinnedInternalUrl,
      `${getAccountInfoMethod}?did=${encodeURIComponent(did)}`,
      undefined,
      authorization,
      registryVerifier,
      registryTransport ?? registryPdsFetch,
    );
  } catch (error: unknown) {
    if (isAbsentAccountError(error))
      return { requestOrigin, deactivatedAt: null };
    throw adminReadFailure(error, getAccountInfoMethod);
  }

  rejectAdminCredentials(raw, getAccountInfoMethod);
  if (!isRecord(raw) || raw.did !== did) throw invalidResponse();
  if (raw.deactivatedAt === undefined || raw.deactivatedAt === null)
    return { requestOrigin, deactivatedAt: null };

  if (!isValidIsoDatetime(raw.deactivatedAt)) throw invalidResponse();
  return { requestOrigin, deactivatedAt: raw.deactivatedAt };
}

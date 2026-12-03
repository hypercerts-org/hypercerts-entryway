import { getPdsJson } from "./registry-http.mjs";
import { registryPlcEndpoint } from "../plc/policy.js";
import { registryProtectedResource } from "./registry-resource.js";

/** The first failure is the one reported. */
function recordFailure(result, reason) {
  if (result.reason === "ok") result.reason = reason;
}

function describesService(description, revision) {
  return (
    Boolean(description.value) && description.value.did === revision.serviceDid
  );
}

function metadataMatches(metadata, revision, issuer) {
  const servers = metadata.value?.authorization_servers;
  return (
    metadata.value?.resource ===
      registryProtectedResource(
        revision.publicUrl,
        revision.stagedIncomingMigration === true,
      ) &&
    Array.isArray(servers) &&
    servers.length === 1 &&
    servers[0] === issuer
  );
}

async function checkOrigin(result, label, origin, revision, issuer, verifier) {
  const description = await getPdsJson(
    origin,
    "/xrpc/com.atproto.server.describeServer",
    verifier,
  );
  if (description.reason) recordFailure(result, description.reason);
  else if (!describesService(description, revision))
    recordFailure(result, "did-mismatch");
  else result[`${label}DidOk`] = true;
  const metadata = await getPdsJson(
    origin,
    "/.well-known/oauth-protected-resource",
    verifier,
  );
  if (metadata.reason) recordFailure(result, metadata.reason);
  else if (!metadataMatches(metadata, revision, issuer))
    recordFailure(result, "metadata-mismatch");
  else result[`${label}MetadataOk`] = true;
}

async function checkAdminRead(result, revision, outboundPassword, verifier) {
  const adminPath = new URL(
    "/xrpc/com.atproto.admin.getAccountInfos",
    revision.internalUrl,
  );
  adminPath.searchParams.append("dids", revision.serviceDid);
  const credentials = Buffer.from(`admin:${outboundPassword}`).toString(
    "base64",
  );
  result.adminAttempted = true;
  const admin = await getPdsJson(
    revision.internalUrl,
    adminPath.pathname + adminPath.search,
    verifier,
    `Basic ${credentials}`,
  );
  if (admin.reason) {
    const rejected = admin.status === 401 || admin.status === 403;
    return { ...result, reason: rejected ? "admin-rejected" : admin.reason };
  }
  if (!admin.value || !Array.isArray(admin.value.infos))
    return { ...result, reason: "invalid-response" };
  return { ...result, adminOk: true };
}

export async function checkPdsOutbound(
  revision,
  issuer,
  outboundPassword,
  verifier,
) {
  const result = {
    publicDidOk: false,
    internalDidOk: false,
    publicMetadataOk: false,
    internalMetadataOk: false,
    adminAttempted: false,
    adminOk: false,
    reason: "ok",
  };
  if (revision.stagedIncomingMigration !== true) {
    try {
      registryPlcEndpoint(revision.publicUrl, false);
    } catch {
      return { ...result, reason: "unsupported-stock-endpoint" };
    }
  }
  // Sequential on purpose: the first failure and the request order are observable.
  await checkOrigin(
    result,
    "public",
    revision.publicUrl,
    revision,
    issuer,
    verifier,
  );
  await checkOrigin(
    result,
    "internal",
    revision.internalUrl,
    revision,
    issuer,
    verifier,
  );
  if (result.reason !== "ok") return result;
  return checkAdminRead(result, revision, outboundPassword, verifier);
}

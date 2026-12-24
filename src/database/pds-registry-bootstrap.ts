import { readProtectedJson } from "../protected-json.js";
import type { DatabaseExecutor } from "./executor.js";
import { createPdsKeyRotationStore } from "./drizzle/pds-key-rotation.js";
import { createResendWebhookSettings } from "./drizzle/resend-webhook-settings.js";
import {
  parsePdsRegistryKeyring,
  type PdsRegistryKeyring,
} from "./pds-registry-crypto.js";
import type { PdsRegistryPublicTrust } from "./pds-registry-manifest.js";

const MAX_KEYRING_BYTES = 16_384;
export interface PdsRegistryKeyStatus {
  configured: boolean;
  ready: boolean;
  missingCount: number;
  /** Key ids are identifiers, not secrets. */
  activeKeyId: string | null;
  /** Sorted ids of every key a stored credential, replay row webhook secret or PDS rotation key still needs. */
  referencedKeyIds: string[];
}

async function readKeyring(path: string): Promise<PdsRegistryKeyring> {
  try {
    return parsePdsRegistryKeyring(
      await readProtectedJson(path, MAX_KEYRING_BYTES),
    );
  } catch {
    throw new Error("InvalidPdsRegistryKeyring");
  }
}

export async function pdsRegistryKeyStatus(
  db: DatabaseExecutor,
  keyring: PdsRegistryKeyring | undefined,
): Promise<PdsRegistryKeyStatus> {
  const [credentials, requests, webhookKeyId, rotationKeyIds] =
    await Promise.all([
      db.read("pds_host_credentials"),
      db.read("pds_host_credential_requests"),
      createResendWebhookSettings(db, keyring).referencedKeyId(),
      createPdsKeyRotationStore(db, keyring).referencedKeyIds(),
    ]);
  const referenced = new Set([
    ...credentials.map((row) => row.key_id),
    ...requests.map((row) => row.key_id),
    ...(webhookKeyId === undefined ? [] : [webhookKeyId]),
    ...rotationKeyIds,
  ]);
  const missingCount = [...referenced].filter(
    (id) => !keyring?.keys.has(id),
  ).length;
  return {
    configured: keyring !== undefined,
    ready: keyring !== undefined && missingCount === 0,
    missingCount,
    activeKeyId: keyring?.activeKeyId ?? null,
    referencedKeyIds: [...referenced].sort((left, right) =>
      left < right ? -1 : Number(left > right),
    ),
  };
}

export async function bootstrapPdsRegistryKeyring(
  db: DatabaseExecutor,
  path: string | undefined,
): Promise<{
  keyring: PdsRegistryKeyring | undefined;
  status: PdsRegistryKeyStatus;
}> {
  const keyring = path ? await readKeyring(path) : undefined;
  const status = await pdsRegistryKeyStatus(db, keyring);
  if (status.missingCount > 0) throw new Error("PdsRegistryKeyUnavailable");
  return { keyring, status };
}

export function parseManifestTrust(raw: string): PdsRegistryPublicTrust | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      !("trust" in parsed) ||
      !parsed.trust ||
      typeof parsed.trust !== "object" ||
      Array.isArray(parsed.trust)
    )
      return null;
    const trust = parsed.trust as Record<string, unknown>;
    if (
      typeof trust.issuer !== "string" ||
      typeof trust.serviceDid !== "string" ||
      typeof trust.jwtPublicKeyHex !== "string" ||
      typeof trust.plcRotationKeyDid !== "string"
    )
      return null;
    return {
      issuer: trust.issuer,
      serviceDid: trust.serviceDid,
      jwtPublicKeyHex: trust.jwtPublicKeyHex,
      plcRotationKeyDid: trust.plcRotationKeyDid,
    };
  } catch {
    return null;
  }
}

/**
 * Fail closed if the opened authority database already records host manifests
 * for a different Entryway issuer or service DID.
 */
export async function verifyAuthorityIdentity(
  db: DatabaseExecutor,
  expected: Pick<PdsRegistryPublicTrust, "issuer" | "serviceDid">,
): Promise<void> {
  const manifests = await db.read("pds_host_manifests");
  for (const row of manifests) {
    const trust = parseManifestTrust(row.manifest);
    if (
      !trust ||
      trust.issuer !== expected.issuer ||
      trust.serviceDid !== expected.serviceDid
    )
      throw new Error("AuthorityIdentityConflict");
  }
}

export interface PdsRegistryTrustStatus {
  ready: boolean;
  /** Associated non-retired hosts whose active manifest trust differs from this node. */
  mismatchedHostIds: string[];
}

export async function pdsRegistryTrustStatus(
  db: DatabaseExecutor,
  expected: PdsRegistryPublicTrust,
): Promise<PdsRegistryTrustStatus> {
  const [hosts, manifests] = await db.snapshot(() =>
    Promise.all([db.read("pds_hosts"), db.read("pds_host_manifests")]),
  );
  const byKey = new Map(
    manifests.map((row) => [`${row.host_id}:${row.revision}`, row.manifest]),
  );
  const mismatched: string[] = [];
  for (const host of hosts) {
    if (
      host.association !== "associated" ||
      host.lifecycle === "retired" ||
      host.active_revision === null
    )
      continue;
    const raw = byKey.get(`${host.id}:${host.active_revision}`);
    const trust = raw === undefined ? null : parseManifestTrust(raw);
    if (
      !trust ||
      trust.issuer !== expected.issuer ||
      trust.serviceDid !== expected.serviceDid ||
      trust.jwtPublicKeyHex !== expected.jwtPublicKeyHex ||
      trust.plcRotationKeyDid !== expected.plcRotationKeyDid
    )
      mismatched.push(host.id);
  }
  mismatched.sort((left, right) => (left < right ? -1 : Number(left > right)));
  return {
    ready: mismatched.length === 0,
    mismatchedHostIds: mismatched,
  };
}

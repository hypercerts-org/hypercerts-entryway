import { readProtectedJson } from "../protected-json.js";
import type { DatabaseExecutor } from "./executor.js";
import { createPdsKeyRotationStore } from "./drizzle/pds-key-rotation.js";
import { createResendWebhookSettings } from "./drizzle/resend-webhook-settings.js";
import {
  parsePdsRegistryKeyring,
  type PdsRegistryKeyring,
} from "./pds-registry-crypto.js";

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

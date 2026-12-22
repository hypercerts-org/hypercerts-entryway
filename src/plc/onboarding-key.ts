import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PdsKeyRotationStore } from "../database/pds-key-rotation.port.js";
import { Secp256k1MigrationPlcSigner } from "./signing.js";

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const KEY_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const KEY_TEXT = /^([a-f0-9]{64})\r?\n?$/i;

/** Reads <hostId>.<keyRef>.key from the operator-provisioned key directory.
 * The directory is trusted deployment configuration. */
async function readKey(directory: string, hostId: string, keyRef: string) {
  const file = await open(
    join(directory, hostId + "." + keyRef + ".key"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size < 64 ||
      stat.size > 66
    )
      return null;
    const bytes = Buffer.alloc(67);
    try {
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) return null;
      const match = KEY_TEXT.exec(bytes.toString("utf8", 0, bytesRead));
      return match?.[1]?.toLowerCase() ?? null;
    } finally {
      bytes.fill(0);
    }
  } finally {
    await file.close();
  }
}

export type OnboardingKeyResult =
  | {
      outcome: "stored";
      rotation: Awaited<ReturnType<PdsKeyRotationStore["setKey"]>>;
    }
  | { outcome: "own-key" }
  | { outcome: "invalid" };

/** Loads a host's rotation key from the server and stores it encrypted. Never
 * returns a path, file error or key material. */
export async function storeOnboardingKey(
  store: PdsKeyRotationStore,
  config: {
    pdsRotationKeyDir?: string;
    plcRotationKeyDid: string;
    plcRecoveryKeyDid?: string;
  },
  hostId: string,
  keyRef: unknown,
  actorDid: string | null,
): Promise<OnboardingKeyResult> {
  const directory = config.pdsRotationKeyDir;
  if (
    typeof directory !== "string" ||
    !isAbsolute(directory) ||
    !HOST_ID.test(hostId) ||
    typeof keyRef !== "string" ||
    !KEY_REF.test(keyRef)
  )
    return { outcome: "invalid" };
  let privateKeyHex: string | null;
  let publicKey: string;
  try {
    privateKeyHex = await readKey(directory, hostId, keyRef);
    if (!privateKeyHex) return { outcome: "invalid" };
    publicKey = (
      await Secp256k1MigrationPlcSigner.fromHex(privateKeyHex)
    ).publicKey();
  } catch {
    return { outcome: "invalid" };
  }
  if (
    publicKey === config.plcRotationKeyDid ||
    publicKey === config.plcRecoveryKeyDid
  )
    return { outcome: "own-key" };
  return {
    outcome: "stored",
    rotation: await store.setKey(
      hostId,
      { privateKeyHex, publicKey },
      actorDid,
    ),
  };
}

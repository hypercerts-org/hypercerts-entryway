import { and, eq, type SQL } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import {
  decryptPdsCredential,
  encryptPdsCredential,
  type PdsRegistryKeyring,
} from "../pds-registry-crypto.js";

type EnvelopeTable = "pds_host_key_rotations" | "resend_webhook_settings";

/** Rewraps one stored envelope without replacing a concurrently saved secret. */
export async function rewrapEnvelope<K extends EnvelopeTable>(
  db: DatabaseExecutor,
  name: K,
  identity: SQL,
  keys: PdsRegistryKeyring,
  binding: {
    subject: string;
    purpose: string;
    version: (row: StoredRow<K>) => number;
  },
): Promise<"none" | "already-current" | "rewrapped" | "conflict"> {
  const table = db.tables[name];
  return db.transact(async () => {
    const [row] = await db.read(name, { where: identity, limit: 1 });
    if (
      !row ||
      row.key_id === null ||
      row.nonce === null ||
      row.ciphertext === null ||
      row.tag === null
    )
      return "none";

    const { subject, purpose } = binding;
    const version = binding.version(row);
    const plaintext = decryptPdsCredential(keys, subject, purpose, version, {
      keyId: row.key_id,
      nonce: row.nonce,
      ciphertext: row.ciphertext,
      tag: row.tag,
    });
    if (row.key_id === keys.activeKeyId) return "already-current";

    const next = encryptPdsCredential(
      keys,
      subject,
      purpose,
      version,
      plaintext,
    );
    const changed = await db.update<EnvelopeTable>(
      name,
      {
        key_id: next.keyId,
        nonce: next.nonce,
        ciphertext: next.ciphertext,
        tag: next.tag,
      },
      and(
        identity,
        eq(table.key_id, row.key_id),
        eq(table.nonce, row.nonce),
        eq(table.ciphertext, row.ciphertext),
        eq(table.tag, row.tag),
      )!,
    );
    return changed === 1 ? "rewrapped" : "conflict";
  });
}

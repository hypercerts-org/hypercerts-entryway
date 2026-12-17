import { and, eq } from "drizzle-orm";
import type { DatabaseExecutor, StoredRow } from "../executor.js";
import {
  decryptPdsCredential,
  encryptPdsCredential,
  type PdsRegistryKeyring,
} from "../pds-registry-crypto.js";
import type {
  ResendWebhookSettingsStore,
  ResendWebhookStatus,
} from "../resend-webhook-settings.port.js";

const SETTINGS_ID = "default";
// The registry envelope binds its ciphertext to these labels, so a webhook
// secret cannot be replayed as a PDS credential or the other way round.
const ENVELOPE_SUBJECT = "resend-webhook";
const ENVELOPE_PURPOSE = "signing-secret";
const ENVELOPE_VERSION = 1;

export function createResendWebhookSettings(
  db: DatabaseExecutor,
  keyring?: PdsRegistryKeyring,
): ResendWebhookSettingsStore {
  const table = db.tables.resend_webhook_settings;
  const readRow = async (): Promise<
    StoredRow<"resend_webhook_settings"> | undefined
  > => {
    const [row] = await db.read("resend_webhook_settings", {
      where: eq(table.id, SETTINGS_ID),
    });
    return row;
  };
  const seal = (keys: PdsRegistryKeyring, plaintext: string) =>
    encryptPdsCredential(
      keys,
      ENVELOPE_SUBJECT,
      ENVELOPE_PURPOSE,
      ENVELOPE_VERSION,
      plaintext,
    );
  const open = (
    keys: PdsRegistryKeyring,
    row: StoredRow<"resend_webhook_settings">,
  ) =>
    decryptPdsCredential(
      keys,
      ENVELOPE_SUBJECT,
      ENVELOPE_PURPOSE,
      ENVELOPE_VERSION,
      {
        keyId: row.key_id,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        tag: row.tag,
      },
    );
  const requireKeyring = (): PdsRegistryKeyring => {
    if (!keyring) throw new Error("PdsRegistryKeyUnavailable");
    return keyring;
  };
  const status = (
    row: StoredRow<"resend_webhook_settings"> | undefined,
  ): ResendWebhookStatus => ({
    enabled: row?.enabled === true,
    configured: row !== undefined,
  });

  return {
    async status() {
      return status(await readRow());
    },

    async save(input, updatedByDid) {
      if (typeof input.enabled !== "boolean")
        throw new Error("InvalidResendWebhookSettings");
      if (
        input.secret !== undefined &&
        (typeof input.secret !== "string" || !input.secret)
      )
        throw new Error("InvalidResendWebhookSettings");
      const keys = input.secret === undefined ? undefined : requireKeyring();
      return db.transact(async () => {
        const updatedAt = await db.databaseTime();
        if (input.secret === undefined) {
          if (!(await readRow()))
            throw new Error("ResendWebhookSecretRequired");
          await db.update(
            "resend_webhook_settings",
            {
              enabled: input.enabled,
              updated_by_did: updatedByDid,
              updated_at: updatedAt,
            },
            eq(table.id, SETTINGS_ID),
          );
          return { enabled: input.enabled, configured: true };
        }
        const sealed = seal(keys!, input.secret);
        const fields = {
          enabled: input.enabled,
          key_id: sealed.keyId,
          nonce: sealed.nonce,
          ciphertext: sealed.ciphertext,
          tag: sealed.tag,
          updated_by_did: updatedByDid,
          updated_at: updatedAt,
        };
        // Insert-if-absent, then overwrite: two first saves at once both pass
        // the insert and the later update wins, instead of one hitting the
        // primary key.
        await db.insert(
          "resend_webhook_settings",
          { id: SETTINGS_ID, ...fields },
          { ignoreConflict: true },
        );
        await db.update(
          "resend_webhook_settings",
          fields,
          eq(table.id, SETTINGS_ID),
        );
        return { enabled: input.enabled, configured: true };
      });
    },

    async readActiveSecret() {
      const row = await readRow();
      if (!row?.enabled) return undefined;
      return open(requireKeyring(), row);
    },

    async rewrap() {
      const counts = { rewrapped: 0, alreadyCurrent: 0, conflicts: 0 };
      const keys = requireKeyring();
      // The write is conditional on the exact envelope read, so a secret saved
      // concurrently is never overwritten with a stale re-wrapped one.
      const outcome = await db.transact(async () => {
        const row = await readRow();
        if (!row) return "none" as const;
        const plaintext = open(keys, row);
        if (row.key_id === keys.activeKeyId) return "already-current" as const;
        const next = seal(keys, plaintext);
        const changed = await db.update(
          "resend_webhook_settings",
          {
            key_id: next.keyId,
            nonce: next.nonce,
            ciphertext: next.ciphertext,
            tag: next.tag,
          },
          and(
            eq(table.id, SETTINGS_ID),
            eq(table.key_id, row.key_id),
            eq(table.nonce, row.nonce),
            eq(table.ciphertext, row.ciphertext),
            eq(table.tag, row.tag),
          )!,
        );
        return changed ? ("rewrapped" as const) : ("conflict" as const);
      });
      if (outcome === "rewrapped") counts.rewrapped++;
      else if (outcome === "already-current") counts.alreadyCurrent++;
      else if (outcome === "conflict") counts.conflicts++;
      return counts;
    },

    async referencedKeyId() {
      return (await readRow())?.key_id;
    },
  };
}

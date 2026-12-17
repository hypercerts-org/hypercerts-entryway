import { asc, eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../executor.js";
import type {
  RuntimeSettingRecord,
  RuntimeSettingsStore,
  TrustedClientRecord,
} from "../runtime-settings.port.js";

const SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export function isExactTrustedClientUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048)
    return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.href === value &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname !== "/" &&
      !url.pathname.endsWith("/")
    );
  } catch {
    return false;
  }
}

function codedError(code: string): Error {
  const error = new Error(code);
  (error as Error & { code?: string }).code = code;
  return error;
}

function assertTrustedClientUrl(value: unknown): string {
  if (!isExactTrustedClientUrl(value))
    throw codedError("InvalidTrustedClientUrl");
  return value;
}

function assertSettingKey(key: unknown): string {
  if (typeof key !== "string" || !SETTING_KEY_PATTERN.test(key))
    throw codedError("InvalidRuntimeSettingKey");
  return key;
}

function assertJsonValue(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value === "boolean" || typeof value === "string")
    return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw codedError("InvalidRuntimeSettingValue");
    return;
  }
  if (typeof value !== "object") throw codedError("InvalidRuntimeSettingValue");
  if (seen.has(value)) throw codedError("InvalidRuntimeSettingValue");
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, seen);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw codedError("InvalidRuntimeSettingValue");
  for (const entry of Object.values(value)) assertJsonValue(entry, seen);
}

function serializeSettingValue(value: unknown): string {
  assertJsonValue(value);
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw codedError("InvalidRuntimeSettingValue");
  return serialized;
}

export function createRuntimeSettingsStore(
  db: DatabaseExecutor,
): RuntimeSettingsStore {
  const clientsTable = db.tables.trusted_clients;
  const settingsTable = db.tables.runtime_settings;

  const toClientRecord = (row: {
    client_id: string;
    added_by_did: string | null;
    created_at: number;
  }): TrustedClientRecord => ({
    clientId: row.client_id,
    addedByDid: row.added_by_did,
    createdAt: row.created_at,
  });

  const toSettingRecord = (row: {
    key: string;
    value_json: string;
    updated_by_did: string | null;
    updated_at: number;
  }): RuntimeSettingRecord => ({
    key: row.key,
    value: JSON.parse(row.value_json) as unknown,
    updatedByDid: row.updated_by_did,
    updatedAt: row.updated_at,
  });

  return {
    async listTrustedClients(): Promise<TrustedClientRecord[]> {
      const rows = await db.read("trusted_clients", {
        orderBy: [asc(clientsTable.created_at), asc(clientsTable.client_id)],
      });
      return rows.map(toClientRecord);
    },

    async isTrustedClient(clientId: string): Promise<boolean> {
      if (!isExactTrustedClientUrl(clientId)) return false;
      const [row] = await db.read("trusted_clients", {
        where: eq(clientsTable.client_id, clientId),
      });
      return Boolean(row);
    },

    async addTrustedClient(
      clientId: string,
      addedByDid: string | null,
    ): Promise<TrustedClientRecord> {
      const normalized = assertTrustedClientUrl(clientId);
      return db.transact(async () => {
        const [existing] = await db.read("trusted_clients", {
          where: eq(clientsTable.client_id, normalized),
        });
        if (existing) throw codedError("TrustedClientAlreadyExists");
        const now = await db.databaseTime();
        const row = {
          client_id: normalized,
          added_by_did: addedByDid,
          created_at: now,
        };
        await db.insert("trusted_clients", row);
        return toClientRecord(row);
      });
    },

    async removeTrustedClient(clientId: string): Promise<{ removed: boolean }> {
      const normalized = assertTrustedClientUrl(clientId);
      return db.transact(async () => {
        const changes = await db.remove(
          "trusted_clients",
          eq(clientsTable.client_id, normalized),
        );
        if (changes === 0) throw codedError("TrustedClientNotFound");
        return { removed: true };
      });
    },

    async getSetting<T = unknown>(key: string): Promise<T | undefined> {
      const validKey = assertSettingKey(key);
      const [row] = await db.read("runtime_settings", {
        where: eq(settingsTable.key, validKey),
      });
      if (!row) return undefined;
      return JSON.parse(row.value_json) as T;
    },

    async setSetting(
      key: string,
      value: unknown,
      updatedByDid: string | null,
    ): Promise<RuntimeSettingRecord> {
      const validKey = assertSettingKey(key);
      const serialized = serializeSettingValue(value);
      return db.transact(async () => {
        const now = await db.databaseTime();
        await db.remove("runtime_settings", eq(settingsTable.key, validKey));
        const row = {
          key: validKey,
          value_json: serialized,
          updated_by_did: updatedByDid,
          updated_at: now,
        };
        await db.insert("runtime_settings", row);
        return toSettingRecord(row);
      });
    },

    async deleteSetting(key: string): Promise<{ removed: boolean }> {
      const validKey = assertSettingKey(key);
      return db.transact(async () => {
        const changes = await db.remove(
          "runtime_settings",
          eq(settingsTable.key, validKey),
        );
        return { removed: changes > 0 };
      });
    },

    async updateSettings(
      entries: Record<string, unknown>,
      updatedByDid: string | null,
    ): Promise<{
      updated: RuntimeSettingRecord[];
      settings: RuntimeSettingRecord[];
    }> {
      const validated = Object.entries(entries).map(([key, value]) => {
        const validKey = assertSettingKey(key);
        if (value === null) return { key: validKey, delete: true as const };
        return {
          key: validKey,
          delete: false as const,
          serialized: serializeSettingValue(value),
        };
      });
      return db.transact(async () => {
        const now = await db.databaseTime();
        const updated: RuntimeSettingRecord[] = [];
        for (const item of validated) {
          await db.remove("runtime_settings", eq(settingsTable.key, item.key));
          if (!item.delete) {
            const row = {
              key: item.key,
              value_json: item.serialized,
              updated_by_did: updatedByDid,
              updated_at: now,
            };
            await db.insert("runtime_settings", row);
            updated.push(toSettingRecord(row));
          }
        }
        const rows = await db.read("runtime_settings", {
          orderBy: [asc(settingsTable.key)],
        });
        return { updated, settings: rows.map(toSettingRecord) };
      });
    },

    async listSettings(): Promise<RuntimeSettingRecord[]> {
      const rows = await db.read("runtime_settings", {
        orderBy: [asc(settingsTable.key)],
      });
      return rows.map(toSettingRecord);
    },
  };
}

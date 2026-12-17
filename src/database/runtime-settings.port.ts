export interface TrustedClientRecord {
  clientId: string;
  addedByDid: string | null;
  createdAt: number;
}

export interface RuntimeSettingRecord {
  key: string;
  value: unknown;
  updatedByDid: string | null;
  updatedAt: number;
}

export interface RuntimeSettingsStore {
  listTrustedClients(): Promise<TrustedClientRecord[]>;
  isTrustedClient(clientId: string): Promise<boolean>;
  addTrustedClient(
    clientId: string,
    addedByDid: string | null,
  ): Promise<TrustedClientRecord>;
  removeTrustedClient(clientId: string): Promise<{ removed: boolean }>;
  getSetting<T = unknown>(key: string): Promise<T | undefined>;
  setSetting(
    key: string,
    value: unknown,
    updatedByDid: string | null,
  ): Promise<RuntimeSettingRecord>;
  deleteSetting(key: string): Promise<{ removed: boolean }>;
  updateSettings(
    entries: Record<string, unknown>,
    updatedByDid: string | null,
  ): Promise<{
    updated: RuntimeSettingRecord[];
    settings: RuntimeSettingRecord[];
  }>;
  listSettings(): Promise<RuntimeSettingRecord[]>;
}

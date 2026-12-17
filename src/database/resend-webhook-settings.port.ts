/** What an administrator may learn about the webhook: never the secret itself. */
export interface ResendWebhookStatus {
  enabled: boolean;
  configured: boolean;
}

export interface ResendWebhookRewrapCounts {
  rewrapped: number;
  alreadyCurrent: number;
  conflicts: number;
}

export interface ResendWebhookSettingsStore {
  status(): Promise<ResendWebhookStatus>;
  /**
   * Stores the enabled flag and, when given, a new signing secret sealed under
   * the active registry key. Without a secret the stored one is kept, which
   * requires one to exist.
   */
  save(
    input: { enabled: boolean; secret?: string },
    updatedByDid: string | null,
  ): Promise<ResendWebhookStatus>;
  /** The plaintext signing secret while the webhook is enabled and configured. */
  readActiveSecret(): Promise<string | undefined>;
  /** Re-seals the stored secret under the active registry key. */
  rewrap(): Promise<ResendWebhookRewrapCounts>;
  /** Id of the registry key sealing the stored secret, if one is stored. */
  referencedKeyId(): Promise<string | undefined>;
}

export type KeyRotationState = "open" | "complete" | "discarded";
export type KeyRotationItemState =
  "pending" | "verified" | "excluded" | "blocked";

export interface KeyRotationOutcome {
  state: "verified" | "excluded" | "blocked";
  reason: string | null;
}

export interface KeyRotationException {
  did: string;
  state: KeyRotationItemState;
  reason: string | null;
  lastError: string | null;
}

export interface PdsKeyRotationStatus {
  state: KeyRotationState;
  /** Whether a private key is stored. The key itself is never returned. */
  keyStored: boolean;
  /** did:key of the last key entered; kept after the private key is deleted. */
  publicKey: string | null;
  counts: Record<KeyRotationItemState, number>;
  /** Accounts not verified that carry a reason or an error, by DID, at most 500. */
  exceptions: KeyRotationException[];
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

/** Durable journal and sealed key of the PLC key rotation of one existing-stock host. */
export interface PdsKeyRotationStore {
  status(hostId: string): Promise<PdsKeyRotationStatus | null>;
  /** Every account not verified, by DID, without the cap of `status`. */
  listUnverified(hostId: string): Promise<KeyRotationException[]>;
  setKey(
    hostId: string,
    key: { privateKeyHex: string; publicKey: string },
    actorDid: string | null,
  ): Promise<PdsKeyRotationStatus>;
  discard(
    hostId: string,
    actorDid: string | null,
  ): Promise<PdsKeyRotationStatus>;
  /** Open rotations with at least one due account. */
  listDue(): Promise<{ hostId: string; keyVersion: number }[]>;
  dueAccounts(hostId: string, limit: number): Promise<string[]>;
  /** Rechecks a prefetched item after acquiring account ownership. */
  isPending(hostId: string, did: string, keyVersion: number): Promise<boolean>;
  /** Plaintext for the signing closure only; undefined when absent or replaced. */
  readKey(hostId: string, keyVersion: number): Promise<string | undefined>;
  /** Journals a signature before release; throws if the rotation or item is stale. */
  recordSigned(
    hostId: string,
    did: string,
    keyVersion: number,
    cid: string,
  ): Promise<void>;
  /** Settles one account; the last one also deletes the key. False when stale. */
  recordOutcome(
    hostId: string,
    did: string,
    keyVersion: number,
    outcome: KeyRotationOutcome,
  ): Promise<boolean>;
  /** Defers a due item held by another operation without recording a failure. */
  deferBusy(hostId: string, did: string, keyVersion: number): Promise<void>;
  recordFailure(
    hostId: string,
    did: string,
    keyVersion: number,
    code: string,
  ): Promise<void>;
  rewrap(): Promise<{
    rewrapped: number;
    alreadyCurrent: number;
    conflicts: number;
  }>;
  referencedKeyIds(): Promise<string[]>;
}

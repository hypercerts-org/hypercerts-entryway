/** A credential that acts on one PDS, without its secret or digest. */
export interface AdminKey {
  /** The public part of a Basic key. */
  id: string;
  label: string;
  hostId: string;
  /** The operator group it was created under. Null when a fleet administrator
   * created it. */
  groupId: string | null;
  /** Null for the shared administrator password. */
  createdByDid: string | null;
  /** The delegate of a key that is not a Basic key. */
  audienceDid: string | null;
  /** Commands; a shorter one covers those below it. */
  capabilities: string[];
  createdAt: number;
  expiresAt: number;
  /** When it last authenticated a request, to within five minutes. */
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** Who made the change that ended it. Null for the shared administrator
   * password, and when its PDS was retired. */
  revokedByDid: string | null;
}

/** Delegated admin keys. A key is revoked, for good, in the transaction of any
 * change that takes the right of its creator to its PDS. A refusal is an `Error`
 * whose message is its code. */
export interface AdminKeyStore {
  /** Reads the right of `actorDid` to the PDS in the creating transaction, and
   * files the key under the group that gives it. A PDS has at most 100 usable
   * keys at a time; the ended ones do not count. */
  create(
    input: Pick<
      AdminKey,
      "id" | "label" | "hostId" | "capabilities" | "expiresAt"
    > & { secretDigest: Buffer },
    actorDid: string | null,
  ): Promise<AdminKey>;
  /** Newest first. */
  listForHost(hostId: string): Promise<AdminKey[]>;
  /** The key when the digest matches and it is neither revoked nor expired at
   * database time; otherwise null, whatever the reason. Records the use at most
   * once per five minutes, in a transaction of its own. */
  authenticate(id: string, digest: Buffer): Promise<AdminKey | null>;
  /** Throws `AdminKeyUnusable` unless the key is still usable. Joins the
   * caller's transaction. */
  assertUsable(id: string): Promise<void>;
  /** Reads the right of `actorDid` to the key's PDS in the same transaction.
   * Repeated, it keeps the first time and actor. */
  revoke(id: string, actorDid: string | null): Promise<AdminKey>;
}

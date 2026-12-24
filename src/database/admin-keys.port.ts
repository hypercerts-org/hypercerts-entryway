import type { AdminActor } from "../accounts/admin-audit.js";

/** A credential that acts on one PDS, without its secret or digest. */
export interface AdminKey {
  /** The public part of a Basic key, or the CID of the root Delegation of a
   * grant. */
  id: string;
  label: string;
  hostId: string;
  /** The operator group it was created under. Null when a fleet administrator
   * created it. */
  groupId: string | null;
  /** Null for the shared administrator password. */
  createdByDid: string | null;
  /** The `did:key` of the delegate of a grant. Null for a Basic key: a row has
   * a secret or a delegate, and never both. */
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
 * whose message is its code. An `actor` has the role that it was authenticated
 * with. A PDS operator who is none any more gets `PdsNotAdministered`, also one
 * who was made a fleet administrator since: that needs a new sign-in. */
export interface AdminKeyStore {
  /** Reads the right of `actor` to the PDS in the creating transaction, and
   * files the key under the group that gives it. A PDS has at most 100 usable
   * keys at a time; the ended ones do not count. */
  create(
    input: Pick<
      AdminKey,
      "id" | "label" | "hostId" | "capabilities" | "expiresAt"
    > & { secretDigest: Buffer },
    actor: AdminActor,
  ): Promise<AdminKey>;
  /** Stores a grant to a `did:key` as one key for each root Delegation, all or
   * none, under the rules of `create`. `sign` makes the Delegations for the
   * group that the grant is filed under; it can be called again when the
   * transaction is repeated, and only what it answered last is stored. */
  createGrant<Root extends { cid: string; command: string }>(
    input: Pick<AdminKey, "label" | "hostId" | "expiresAt"> & {
      audienceDid: string;
    },
    sign: (groupId: string | null) => Promise<Root[]>,
    actor: AdminActor,
  ): Promise<{ key: AdminKey; root: Root }[]>;
  /** Newest first. */
  listForHost(hostId: string): Promise<AdminKey[]>;
  /** The key when the digest matches and it is neither revoked nor expired at
   * database time; otherwise null, whatever the reason. Records the use at most
   * once per five minutes, in a transaction of its own. */
  authenticate(id: string, digest: Buffer): Promise<AdminKey | null>;
  /** The key of a root Delegation when it is neither revoked nor expired at
   * database time; otherwise null. Also null for a Basic key. */
  readGrant(rootCid: string): Promise<AdminKey | null>;
  /** Records the use of a key at most once per five minutes, in a transaction
   * of its own. */
  recordUse(key: AdminKey): Promise<void>;
  /** Throws `AdminKeyUnusable` unless the key is still usable. Joins the
   * caller's transaction. */
  assertUsable(id: string): Promise<void>;
  /** Reads the right of `actor` to the key's PDS in the same transaction.
   * Repeated, it keeps the first time and actor. */
  revoke(id: string, actor: AdminActor): Promise<AdminKey>;
}

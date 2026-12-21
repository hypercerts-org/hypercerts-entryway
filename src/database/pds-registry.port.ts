import type { pdsRegistryManifest } from "./pds-registry-manifest.js";
export const pdsModeWorkPurposes = [
  "incoming-arrival",
  "external-migration",
  "managed-migration",
  "registration",
  "unbound-key",
] as const;
export type PdsModeWorkPurpose = (typeof pdsModeWorkPurposes)[number];
export interface PdsHostConfiguration {
  hostId: string;
  serviceDid: string;
  publicUrl: string;
  internalUrl: string;
  order: number;
  stagedIncomingMigration?: boolean;
}

export interface PdsHostRevision extends PdsHostConfiguration {
  revision: number;
  stagedIncomingMigration: boolean;
}

export type PdsOnboardingMode = "empty-stock" | "existing-stock";
export type PdsImportState = "none" | "pending" | "complete";
/** An open import row outranks a pending host state; `none` is neither. */
export type PdsImportWork = "none" | "pending" | "open";

export interface PdsHost {
  hostId: string;
  revision: number;
  order: number;
  association: "unassociated" | "associated";
  lifecycle: "disabled" | "enabled" | "draining" | "retired";
  lifecycleVersion: number;
  activeRevision: number | null;
  stagedRevision: number;
  onboardingMode: PdsOnboardingMode;
  importState: PdsImportState;
}

export interface PdsRegistryStore {
  stageHost(
    input: PdsHostConfiguration,
    expectedRevision: number,
    idempotencyKey: string,
  ): Promise<PdsHostRevision>;
  listHosts(): Promise<PdsHost[]>;
  readHost(hostId: string): Promise<PdsHost | undefined>;
  readHostRevision(
    hostId: string,
    revision: number,
  ): Promise<PdsHostRevision | undefined>;
}

/** The three kinds of retained record a host keeps (DR-1 classes R1 to R3), by
 * count: the DIDs with a retained copy, the reserved keys no account uses, and
 * the deleted accounts' rows. */
export interface PdsRetentionCounts {
  retainedSources: number;
  reservedKeys: number;
  deletedAccounts: number;
}

/** What stands in the way of retiring one host: accounts still placed there,
 * work still open on it, and the copies and keys it retains. Counts and DIDs
 * only. */
export interface PdsRetirementBlockers {
  /** `other` is a row whose status this report does not name; it blocks
   * retirement like the others, and the reference proof refuses it too. */
  placements: {
    active: number;
    deactivated: number;
    provisioning: number;
    other: number;
  };
  deletedAccounts: number;
  /** Distinct DIDs carrying an active departure hold on this host. Held
   * accounts stay placed and block retirement unconditionally even after drain
   * completes or retention is released. */
  departureHolds: number;
  operations: {
    claimedArrivals: number;
    reservations: Record<PdsModeWorkPurpose, number>;
    /** Managed moves out of the host that are neither complete nor refused. A
     * journal record that names the host as source but cannot be read as a
     * move counts here too. */
    outboundMoves: number;
    /** Dispatched or recovery-approved attempts aimed at any URL of the host. */
    uncertainAttempts: number;
    drain: "none" | "active";
    import: PdsImportWork;
  };
  retention: {
    retainedSources: number;
    /** DR-1 class R2: the host's standalone `unbound-key` allocations, plus
     * the unused reserved keys of completed managed moves into it. */
    reservedKeys: number;
    /** The host's latest retention release, or null. `current` is whether its
     * digest is still that of the obligations that exist now. */
    released: {
      releasedBy: "operator";
      releasedAt: number;
      obligations: PdsRetentionCounts;
      current: boolean;
    } | null;
  };
  /** At most 20 DIDs each, ordered, so an operator can act. */
  samples: {
    placements: string[];
    outboundMoves: string[];
    retainedSources: string[];
    departureHolds: string[];
  };
}

/** The key allocations of a host that no account uses because a completed
 * managed move into the host reserved them and no record of the move names
 * them, as a repaired destination creation's superseded key. The attempt ids
 * of the allocations, ordered. */
export type PdsUnusedMoveKeys = string[];

export interface PdsCredentialRegistryStore {
  readManifest(
    hostId: string,
    revision: number,
  ): Promise<ReturnType<typeof pdsRegistryManifest> | undefined>;
  stageHostWithCredentials(
    input: {
      host: PdsHostConfiguration;
      /** Both are required for an unassociated host. A successor of an associated
       * host omits a secret to carry the active revision's forward. */
      credentials: { outboundPassword?: string; inboundToken?: string };
    },
    expectedRevision: number,
    idempotencyKey: string,
  ): Promise<PdsHostRevision>;
  readOutbound(hostId: string, revision: number): Promise<string>;
  verifyInbound(
    hostId: string,
    revision: number,
    token: string,
  ): Promise<boolean>;
  revokeInbound(
    hostId: string,
    revision: number,
  ): Promise<{ revoked: boolean }>;
  rewrap(
    hostId: string,
    credentialVersion: number,
    expectedKeyId: string,
  ): Promise<"rewrapped" | "already-current" | "conflict">;
  /** Move every credential row, of every revision, under the keyring's active
   * key. Refuses with PdsRegistryKeyringMismatch when this node's active key is
   * not `expectedActiveKeyId`. Counts only; no secret leaves the store. */
  rewrapAll(expectedActiveKeyId: string): Promise<{
    rewrapped: number;
    alreadyCurrent: number;
    conflicts: number;
    retiredReplays: number;
  }>;
}

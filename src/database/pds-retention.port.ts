import type {
  PdsRetentionCounts,
  PdsRetirementBlockers,
} from "./pds-registry.port.js";

export interface PdsRetentionRequest {
  expectedLifecycleVersion: number;
  expectedObligations: PdsRetentionCounts;
  /** The route checks each is `true`; they are the operator's statement and
   * are not stored beyond the exact request. */
  acknowledgements: {
    returnNoLongerPossible: true;
    operatorOwnsPdsDataAndBackups: true;
    spacesDataNotCarried: true;
  };
  commandKey: string;
}

/** The record of a release. Nothing was removed from any PDS: the operator
 * released the obligations and owns the retained data. */
export interface PdsRetentionRelease {
  hostId: string;
  releasedBy: "operator";
  releasedAt: number;
  obligations: PdsRetentionCounts;
}

/** `mapped` when the reference proof for retirement passes, `blocked` when it
 * finds a refusing reference, `unmapped` when it cannot read the authority. */
export type PdsRetirementReferences = "mapped" | "blocked" | "unmapped";

export interface PdsRetirementStatus {
  report: PdsRetirementBlockers;
  references: PdsRetirementReferences;
}

/** Internal storage only. Callers must authenticate the operator separately. */
export interface PdsRetentionStore {
  /** Records the operator's release of the host's retention obligations, in
   * one transaction. Nothing else is written and nothing is sent to a PDS. */
  release(
    hostId: string,
    request: PdsRetentionRequest,
  ): Promise<PdsRetentionRelease>;
  /** The report and the reference proof as `retire` would run them. Reads only. */
  status(hostId: string): Promise<PdsRetirementStatus>;
}

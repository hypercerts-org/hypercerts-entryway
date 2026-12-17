import type { PdsHostRevision } from "./pds-registry.port.js";
export type PdsCheckReason =
  | "ok"
  | "target-not-allowed"
  | "network-error"
  | "unexpected-status"
  | "invalid-response"
  | "did-mismatch"
  | "metadata-mismatch"
  | "admin-rejected"
  | "unsupported-stock-endpoint";
export interface PdsOutboundObservation {
  publicDidOk: boolean;
  internalDidOk: boolean;
  publicMetadataOk: boolean;
  internalMetadataOk: boolean;
  adminAttempted: boolean;
  adminOk: boolean;
  reason: PdsCheckReason;
}
export interface PdsOutboundReceipt extends PdsOutboundObservation {
  revision: number;
  direction: "entryway-to-pds";
  receiptId: string;
  generation: number;
  manifestFingerprint: string;
  verifierVersion: number;
  verifierPolicyFingerprint: string;
  verifierPolicyGeneration: number;
  observedAt: number;
  completedAt: number;
  expiresAt: number;
  expired: boolean;
}
export interface PdsVerifierPolicy {
  revision: number;
  generation: number;
  fingerprint: string;
}
export interface PdsVerifierPolicyStatus {
  current: PdsVerifierPolicy | null;
  intended: { revision: number; fingerprint: string } | null;
  /**
   * Whether the serving revision holds association, promotion or
   * reauthorization evidence under the stored policy generation; `null` for a
   * host that is not associated.
   */
  authorized: boolean | null;
}
export interface PdsOutboundCheckStore {
  policyStatus(hostId: string): Promise<PdsVerifierPolicyStatus>;
  transitionPolicy(
    hostId: string,
    revision: number,
    expectedGeneration: number,
    intendedFingerprint: string,
  ): Promise<PdsVerifierPolicy>;
  begin(
    hostId: string,
    expectedRevision: number,
  ): Promise<{ attemptId: string; revision: PdsHostRevision }>;
  complete(
    hostId: string,
    revision: number,
    attemptId: string,
    observation: PdsOutboundObservation,
  ): Promise<PdsOutboundReceipt>;
  status(
    hostId: string,
  ): Promise<{ pending: boolean; last: PdsOutboundReceipt | null }>;
}

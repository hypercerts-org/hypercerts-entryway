import type { PdsHost } from "./pds-registry.port.js";
export type PdsLifecycleCommand = "enable" | "drain" | "retire";
export interface PdsLifecycleStore {
  hasTrustedAssociation(): Promise<boolean>;
  transition(
    hostId: string,
    command: PdsLifecycleCommand,
    expectedRevision: number,
    expectedLifecycleVersion: number,
    commandKey: string,
  ): Promise<PdsHost>;
  candidates(requestedHostId?: string): Promise<PdsHost[]>;
  /**
   * Whether a move may be read from this host now: it is associated, not
   * retired, trusted, and its latest health observation is fresh, healthy and
   * both-pass on its serving revision. The lifecycle is otherwise not asked.
   */
  readable(hostId: string): Promise<boolean>;
}

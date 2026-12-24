export interface OperatorGroup {
  id: string;
  name: string;
  description: string | null;
  /** Null for the shared administrator password, like the other actors here. */
  createdByDid: string | null;
  createdAt: number;
  /** When the name or the description was last set. */
  updatedAt: number;
}

export interface OperatorGroupSummary extends OperatorGroup {
  members: number;
  hosts: number;
}

export interface OperatorGroupDetail extends OperatorGroup {
  members: { did: string; addedByDid: string | null; createdAt: number }[];
  hosts: { hostId: string; grantedByDid: string | null; createdAt: number }[];
}

/** Binds operator DIDs to PDS hosts through named groups. A refusal is an
 * `Error` whose message is its code. */
export interface OperatorGroupStore {
  list(): Promise<OperatorGroupSummary[]>;
  read(id: string): Promise<OperatorGroupDetail | null>;
  create(
    input: { name: string; description: string | null },
    actorDid: string | null,
  ): Promise<OperatorGroupDetail>;
  update(
    id: string,
    input: { name: string; description: string | null },
  ): Promise<OperatorGroupDetail>;
  /** Removes its members and grants with it. */
  remove(id: string): Promise<void>;
  /** Ends the stored console sessions of a DID that had no role. */
  addMember(id: string, did: string, actorDid: string | null): Promise<void>;
  removeMember(id: string, did: string): Promise<void>;
  /** Ends the stored console sessions of the members that had no role. */
  grantHost(id: string, hostId: string, actorDid: string | null): Promise<void>;
  revokeHost(id: string, hostId: string): Promise<void>;
  /** The distinct hosts granted to the DID through any group. Joins the
   * caller's transaction or snapshot when there is one. */
  resolveOperatorHostIds(did: string): Promise<string[]>;
}

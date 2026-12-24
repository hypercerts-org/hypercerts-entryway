import type { AdminKey, AdminKeyStore } from "../database/admin-keys.port.js";
import { covers } from "./admin-gateway-commands.js";
import {
  INVOCATION_REPLAY_MS,
  verifyInvocation,
  type VerifiedInvocation,
} from "./ucan/chain.js";
import { UcanError, type UcanRefusal } from "./ucan/envelope.js";
import { pdsUri } from "./ucan/root-signer.js";

/** What a refused request is logged with. The caller is told none of it. */
export interface GrantRefusal {
  code:
    | UcanRefusal
    | "ucan_unconfigured"
    | "ucan_failed"
    | "ucan_grant"
    | "ucan_replay";
  /** Set once every signature in the request was verified. */
  rootCid?: string;
}

export type GrantOutcome =
  | { refused: GrantRefusal }
  /** The grant is live. `exceeded` tells by what the request goes beyond what
   * the chain gives, if it does; nothing may be done for it then. */
  | { key: AdminKey; exceeded: "method" | "request" | null };

const EXCEEDED: Partial<Record<UcanRefusal, "method" | "request">> = {
  ucan_not_covered: "method",
  ucan_policy: "request",
};

const isGrantOf = (
  key: AdminKey,
  { rootAudience, rootCommand, hostUri }: VerifiedInvocation,
): boolean =>
  key.audienceDid === rootAudience &&
  covers(key.capabilities, rootCommand) &&
  pdsUri(key.hostId) === hostUri;

/** Finds the live grant that a UCAN Invocation comes from. The stored grant is
 * the authority: a chain that Entryway's key signed is worth nothing without
 * it. */
export function createGrantAuthentication({
  rootDid,
  adminKeys,
  recordOnce,
}: {
  /** Undefined on a node without a UCAN signing key. */
  rootDid: string | undefined;
  adminKeys: Pick<AdminKeyStore, "readGrant" | "recordUse">;
  /** False when any node recorded the nonce within the time. */
  recordOnce(nonce: string, timeFrameMs: number): Promise<boolean>;
}) {
  return async (
    container: string,
    {
      isExact,
      ...request
    }: {
      command: string;
      input: unknown;
      /** Whether the method uses every field of the input. */
      isExact: boolean;
    },
    /** Called with the live grant before anything is stored for the request.
     * Throws to stop it, and the Invocation can then be sent again. */
    admit: (key: AdminKey) => Promise<void>,
  ): Promise<GrantOutcome> => {
    if (rootDid === undefined)
      return { refused: { code: "ucan_unconfigured" } };
    let verified: VerifiedInvocation;
    try {
      verified = await verifyInvocation(container, {
        ...request,
        now: Date.now(),
        rootDid,
      });
    } catch (error) {
      if (!(error instanceof UcanError))
        return { refused: { code: "ucan_failed" } };
      const { reason, rootCid } = error;
      const exceeded = EXCEEDED[reason];
      const key =
        exceeded && rootCid ? await adminKeys.readGrant(rootCid) : null;
      if (!key || !exceeded)
        return { refused: { code: reason, ...(rootCid ? { rootCid } : {}) } };
      await admit(key);
      return { key, exceeded };
    }
    const { rootCid, invocationCid } = verified;
    const key = await adminKeys.readGrant(rootCid);
    if (!key || !isGrantOf(key, verified))
      return { refused: { code: "ucan_grant", rootCid } };
    await admit(key);
    // A policy could hold for a field that the method does not read.
    if (!isExact) return { key, exceeded: "request" };
    // Before anything is done for the request, so a failure uses it up as well.
    if (!(await recordOnce(invocationCid, INVOCATION_REPLAY_MS)))
      return { refused: { code: "ucan_replay", rootCid } };
    await adminKeys.recordUse(key);
    return { key, exceeded: null };
  };
}

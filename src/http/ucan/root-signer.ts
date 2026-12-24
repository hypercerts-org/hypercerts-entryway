import { randomBytes } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import { DELEGATION_TAG, openToken, signToken } from "./envelope.js";

/** What `hostUri` of a verified Invocation is for a PDS. */
export const pdsUri = (hostId: string): string => `entryway:pds:${hostId}`;

export interface RootGrant {
  /** The `did:key` that receives the authority. */
  readonly audienceDid: string;
  readonly command: string;
  readonly hostId: string;
  readonly groupId?: string | null;
  /** Epoch milliseconds. The Delegation ends with the second before it. */
  readonly expiresAt: number;
}

export interface RootDelegation {
  readonly bytes: Uint8Array;
  /** As `rootCid` of a verified Invocation. */
  readonly cid: string;
}

/** Holds the key that every chain starts from. It signs root Delegations and
 * nothing else, and no method returns the key. */
export class UcanRootSigner {
  readonly #key: Secp256k1Keypair;
  private constructor(key: Secp256k1Keypair) {
    this.#key = key;
  }

  public static async fromHex(hex: string): Promise<UcanRootSigner> {
    return new UcanRootSigner(
      await Secp256k1Keypair.import(Buffer.from(hex, "hex")),
    );
  }

  public did(): string {
    return this.#key.did();
  }

  /** The Delegation is worth nothing until its CID is stored as a live grant.
   * Throws a `UcanError`, with the reason `ucan_did` for an audience that is
   * not a supported `did:key`. */
  public async signRootDelegation({
    audienceDid,
    command,
    hostId,
    groupId,
    expiresAt,
  }: RootGrant): Promise<RootDelegation> {
    const { bytes, cid } = await signToken(
      {
        tag: DELEGATION_TAG,
        payload: {
          iss: this.did(),
          aud: audienceDid,
          sub: this.did(),
          cmd: command,
          pol: [["==", ".uri", pdsUri(hostId)]],
          nonce: randomBytes(16),
          exp: Math.floor(expiresAt / 1000),
          ...(groupId ? { meta: { group: groupId } } : {}),
        },
      },
      this.#key,
    );
    // Only what this Entryway will accept back leaves here.
    await openToken(bytes);
    return { bytes, cid };
  }
}

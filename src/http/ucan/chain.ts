import { encode, type LexValue } from "@atproto/lex-cbor";
import { covers } from "../admin-gateway-commands.js";
import { readContainer } from "./container.js";
import {
  isDelegation,
  isInvocation,
  openToken,
  UcanError,
  type Delegation,
  type Invocation,
  type UcanToken,
} from "./envelope.js";
import { requirePolicy } from "./policy.js";

const MAX_INVOCATION_SECONDS = 300;
const CLOCK_TOLERANCE_SECONDS = 60;

export interface VerifiedInvocation {
  readonly rootCid: string;
  readonly invocationCid: string;
  readonly hostUri: string;
  readonly invokerDid: string;
  readonly rootAudience: string;
  readonly rootCommand: string;
}

interface Expected {
  /** The command that the request needs. */
  readonly command: string;
  /** The request's own input, which the Invocation must repeat. */
  readonly input: unknown;
  /** Epoch milliseconds. */
  readonly now: number;
  readonly rootDid: string;
}

function isSameInput(claimed: unknown, input: unknown): boolean {
  try {
    const expected = encode(input as LexValue);
    return Buffer.compare(encode(claimed as LexValue), expected) === 0;
  } catch {
    // A request that has no canonical encoding, such as one with a fraction.
    return false;
  }
}

function checkInvocation(
  payload: Invocation,
  { command, input, now, rootDid }: Expected,
): void {
  if (payload.sub !== rootDid) throw new UcanError("ucan_subject");
  if (payload.aud !== undefined) throw new UcanError("ucan_audience");
  if (payload.cmd !== command) throw new UcanError("ucan_command");
  const seconds = now / 1000;
  if (payload.exp === null || payload.exp - seconds > MAX_INVOCATION_SECONDS)
    throw new UcanError("ucan_lifetime");
  if (seconds > payload.exp) throw new UcanError("ucan_expired");
  if ((payload.iat ?? 0) - seconds > CLOCK_TOLERANCE_SECONDS)
    throw new UcanError("ucan_not_yet_valid");
  if (!isSameInput(payload.args.input, input))
    throw new UcanError("ucan_input");
}

type Proof = { cid: string; payload: Delegation };

/** The Delegations in the order of the Invocation's proofs, root first. Each
 * one presented must be a proof, and each proof must be presented. */
function proofChain(
  { prf }: Invocation,
  tokens: readonly UcanToken[],
): [root: Proof, ...Proof[]] {
  const unused = new Map(
    tokens.filter(isDelegation).map((token) => [token.cid, token]),
  );
  const chain = prf.map((link) => {
    const cid = String(link);
    const proof = unused.get(cid);
    if (!proof) throw new UcanError("ucan_proofs");
    unused.delete(cid);
    return proof;
  });
  const [root, ...rest] = chain;
  if (!root) throw new UcanError("ucan_proofs");
  if (unused.size > 0) throw new UcanError("ucan_unreferenced");
  return [root, ...rest];
}

function checkChain(
  chain: readonly Proof[],
  invocation: Invocation,
  { now, rootDid }: Expected,
): void {
  const seconds = now / 1000;
  let previous: Delegation | undefined;
  for (const { payload } of chain) {
    if (payload.sub !== rootDid) throw new UcanError("ucan_subject");
    if (!previous && payload.iss !== rootDid) throw new UcanError("ucan_root");
    if (previous && payload.iss !== previous.aud)
      throw new UcanError("ucan_alignment");
    if (previous && !covers([previous.cmd], payload.cmd))
      throw new UcanError("ucan_widened");
    if (payload.exp === null) throw new UcanError("ucan_lifetime");
    if (seconds - payload.exp > CLOCK_TOLERANCE_SECONDS)
      throw new UcanError("ucan_expired");
    if ((payload.nbf ?? 0) - seconds > CLOCK_TOLERANCE_SECONDS)
      throw new UcanError("ucan_not_yet_valid");
    previous = payload;
  }
  if (previous?.aud !== invocation.iss) throw new UcanError("ucan_alignment");
  if (!covers([previous.cmd], invocation.cmd))
    throw new UcanError("ucan_widened");
}

/** Verifies a UCAN 1.0 Invocation and the Delegations that lead to it from
 * `rootDid`, or throws a `UcanError`. It reads no state: whether the root
 * Delegation is still a live grant, and whether the Invocation was used
 * before, is for the caller to decide from the two CIDs. */
export async function verifyInvocation(
  bearer: string,
  expected: Expected,
): Promise<VerifiedInvocation> {
  const tokens: UcanToken[] = [];
  for (const bytes of readContainer(bearer))
    tokens.push(await openToken(bytes));
  const [invocation, ...others] = tokens.filter(isInvocation);
  if (!invocation || others.length > 0)
    throw new UcanError("ucan_invocation_count");
  checkInvocation(invocation.payload, expected);
  const chain = proofChain(invocation.payload, tokens);
  checkChain(chain, invocation.payload, expected);
  const { args, iss } = invocation.payload;
  for (const { payload } of chain) requirePolicy(payload.pol, args);
  const [root] = chain;
  return {
    rootCid: root.cid,
    invocationCid: invocation.cid,
    hostUri: args.uri,
    invokerDid: iss,
    rootAudience: root.payload.aud,
    rootCommand: root.payload.cmd,
  };
}

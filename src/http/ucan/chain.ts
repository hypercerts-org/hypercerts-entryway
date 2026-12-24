import { isDeepStrictEqual } from "node:util";
import { covers } from "../admin-gateway-commands.js";
import { readContainer } from "./container.js";
import {
  isDelegation,
  isInvocation,
  readToken,
  UcanError,
  verifyToken,
  type Delegation,
  type Invocation,
  type UcanToken,
} from "./envelope.js";
import { requirePolicy } from "./policy.js";

const MAX_INVOCATION_SECONDS = 300;
const CLOCK_TOLERANCE_SECONDS = 60;

/** How long the caller must remember an Invocation that it accepted. The clock
 * of its signer can be ahead by the tolerance, and that of another node, which
 * would accept it again, behind by as much. */
export const INVOCATION_REPLAY_MS =
  (MAX_INVOCATION_SECONDS + 2 * CLOCK_TOLERANCE_SECONDS) * 1000;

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
  /** The very value that the request is answered from, in plain objects. The
   * Invocation must repeat it, so a value that DAG-CBOR cannot hold, such as a
   * fraction, refuses. */
  readonly input: unknown;
  /** Epoch milliseconds. */
  readonly now: number;
  readonly rootDid: string;
}

function checkInvocation(
  payload: Invocation,
  { command, input, now }: Expected,
): void {
  if (payload.aud !== undefined) throw new UcanError("ucan_audience");
  if (payload.cmd !== command) throw new UcanError("ucan_command");
  const seconds = now / 1000;
  // Each comparison is of what is accepted, so a time that is no number refuses.
  if (
    payload.exp === null ||
    !(payload.exp - seconds <= MAX_INVOCATION_SECONDS + CLOCK_TOLERANCE_SECONDS)
  )
    throw new UcanError("ucan_lifetime");
  if (!(seconds <= payload.exp)) throw new UcanError("ucan_expired");
  if (!((payload.iat ?? 0) - seconds <= CLOCK_TOLERANCE_SECONDS))
    throw new UcanError("ucan_not_yet_valid");
  // The values, and not their encodings: the encoder writes an unpaired
  // surrogate, a negative zero and an undefined property as something else.
  if (!isDeepStrictEqual(payload.args.input, input))
    throw new UcanError("ucan_input");
}

type InvocationToken = Extract<UcanToken, { payload: Invocation }>;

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
    if (payload.sub !== rootDid) throw new UcanError("ucan_link_subject");
    if (!previous && payload.iss !== rootDid) throw new UcanError("ucan_root");
    if (previous && payload.iss !== previous.aud)
      throw new UcanError("ucan_alignment");
    if (previous && !covers([previous.cmd], payload.cmd))
      throw new UcanError("ucan_widened");
    if (payload.exp === null) throw new UcanError("ucan_lifetime");
    if (!(seconds - payload.exp <= CLOCK_TOLERANCE_SECONDS))
      throw new UcanError("ucan_expired");
    if (!((payload.nbf ?? 0) - seconds <= CLOCK_TOLERANCE_SECONDS))
      throw new UcanError("ucan_not_yet_valid");
    previous = payload;
  }
  if (previous?.aud !== invocation.iss) throw new UcanError("ucan_alignment");
  // Everything else in the chain is sound here, unlike for a widened link.
  if (!covers([previous.cmd], invocation.cmd))
    throw new UcanError("ucan_not_covered");
}

function verifyTokens(
  invocation: InvocationToken,
  tokens: readonly UcanToken[],
  expected: Expected,
): VerifiedInvocation {
  checkInvocation(invocation.payload, expected);
  const chain = proofChain(invocation.payload, tokens);
  checkChain(chain, invocation.payload, expected);
  const { args, iss } = invocation.payload;
  requirePolicy(
    chain.flatMap(({ payload }) => payload.pol),
    args,
  );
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

/** Verifies a UCAN 1.0 Invocation and the Delegations that lead to it from
 * `rootDid`, or throws a `UcanError`. It reads no state: whether the root
 * Delegation is still a live grant, and whether the Invocation was used
 * before, is for the caller to decide from the two CIDs. */
export async function verifyInvocation(
  bearer: string,
  expected: Expected,
): Promise<VerifiedInvocation> {
  const received = readContainer(bearer).map(readToken);
  const [called, ...others] = received.filter(isInvocation);
  if (!called || others.length > 0)
    throw new UcanError("ucan_invocation_count");
  // Before the signatures: a request that is signed for another Entryway, or
  // for a former key of this one, is not worth checking them.
  if (called.payload.sub !== expected.rootDid)
    throw new UcanError("ucan_subject");
  const tokens: UcanToken[] = [];
  for (const token of received) tokens.push(await verifyToken(token));
  const invocation = tokens.find(isInvocation)!;
  try {
    return verifyTokens(invocation, tokens, expected);
  } catch (error) {
    if (!(error instanceof UcanError)) throw error;
    const first = String(invocation.payload.prf[0]);
    const isPresented = tokens.some(({ cid }) => cid === first);
    throw new UcanError(error.reason, isPresented ? first : undefined);
  }
}

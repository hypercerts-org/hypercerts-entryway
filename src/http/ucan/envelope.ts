import {
  multibaseToBytes,
  verifySignature,
  type Signer,
} from "@atproto/crypto";
import {
  cidForLex,
  decode,
  encode,
  type Cid,
  type LexValue,
} from "@atproto/lex-cbor";
import { ed25519 } from "@noble/curves/ed25519.js";
import { z } from "zod";

/** Every reason for which a presented UCAN is refused. */
export type UcanRefusal =
  | "ucan_container_size"
  | "ucan_container_header"
  | "ucan_container_encoding"
  | "ucan_container_shape"
  | "ucan_container_count"
  | "ucan_container_order"
  | "ucan_noncanonical"
  | "ucan_too_deep"
  | "ucan_envelope"
  | "ucan_algorithm"
  | "ucan_payload"
  | "ucan_did"
  | "ucan_key_type"
  | "ucan_signature"
  | "ucan_invocation_count"
  | "ucan_subject"
  | "ucan_link_subject"
  | "ucan_audience"
  | "ucan_command"
  | "ucan_lifetime"
  | "ucan_expired"
  | "ucan_not_yet_valid"
  | "ucan_input"
  | "ucan_proofs"
  | "ucan_unreferenced"
  | "ucan_root"
  | "ucan_alignment"
  | "ucan_widened"
  | "ucan_not_covered"
  | "ucan_policy"
  | "ucan_policy_size"
  | "ucan_policy_unsupported";

/** Carries no token content. The error it replaces can quote the token, so it
 * is not kept as a cause. */
export class UcanError extends Error {
  public constructor(
    public readonly reason: UcanRefusal,
    /** The first proof, once every signature in the request was verified. It
     * names a presented token and not yet a live grant. */
    public readonly rootCid?: string,
  ) {
    super(reason);
    this.name = "UcanError";
  }
}

/** Whether a decoded value is a map, and not a list, bytes or a link. */
export const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

/** Bounds every recursion over decoded data. */
const MAX_NESTING = 64;

const isWithin = (value: unknown, levels: number): boolean =>
  typeof value !== "object" ||
  value === null ||
  value instanceof Uint8Array ||
  (levels > 0 &&
    Object.values(value).every((child) => isWithin(child, levels - 1)));

const canonicalOnly = <T>(work: () => T): T => {
  try {
    return work();
  } catch {
    throw new UcanError("ucan_noncanonical");
  }
};

/** Decodes canonical DAG-CBOR. The decoder accepts other spellings of some
 * values, and drops a `__proto__` key, so the bytes must equal what the value
 * encodes to. */
export function decodeCanonical(bytes: Uint8Array): unknown {
  const value = canonicalOnly(() => decode(bytes));
  // Before the encoder, whose time grows with the square of the depth.
  if (!isWithin(value, MAX_NESTING)) throw new UcanError("ucan_too_deep");
  if (
    Buffer.compare(
      canonicalOnly(() => encode(value)),
      bytes,
    ) !== 0
  )
    throw new UcanError("ucan_noncanonical");
  return value;
}

/** By JWT algorithm: the multicodec prefix and the length of the public key in
 * a `did:key`, and the Varsig v1 header for a signature over DAG-CBOR. */
const ALGORITHMS = {
  EdDSA: { prefix: "ed01", keyLength: 32, header: "3401ed01ed011371" },
  ES256K: { prefix: "e701", keyLength: 33, header: "3401ec01e7011271" },
  ES256: { prefix: "8024", keyLength: 33, header: "3401ec0180241271" },
} as const;

type Algorithm = keyof typeof ALGORITHMS;

const algorithmWhere = (
  matches: (algorithm: (typeof ALGORITHMS)[Algorithm]) => boolean,
) =>
  (Object.keys(ALGORITHMS) as Algorithm[]).find((name) =>
    matches(ALGORITHMS[name]),
  );

// The length bound also bounds the base58 decoder, which is quadratic.
const DID_KEY = /^did:key:(z[1-9A-HJ-NP-Za-km-z]{40,50})$/;

interface DidKey {
  algorithm: Algorithm;
  key: Uint8Array;
}

function parseDidKey(did: string): DidKey {
  const multikey = DID_KEY.exec(did)?.[1];
  if (multikey === undefined) throw new UcanError("ucan_did");
  const bytes = multibaseToBytes(multikey);
  const prefix = Buffer.from(bytes.subarray(0, 2)).toString("hex");
  const algorithm = algorithmWhere(
    (known) => known.prefix === prefix && known.keyLength === bytes.length - 2,
  );
  if (algorithm === undefined) throw new UcanError("ucan_did");
  return { algorithm, key: bytes.subarray(2) };
}

/** Whether Entryway can delegate to the text: a `did:key` of one of the three
 * key types. */
export function isSupportedDidKey(value: string): boolean {
  try {
    parseDidKey(value);
    return true;
  } catch {
    return false;
  }
}

const bytes = z.instanceof(Uint8Array);
const seconds = z.int();
// A command is lower case, starts with a slash and has no empty segment. The
// specification also has `/`, for every command of every service: Entryway
// refuses it, because it interprets only its own commands.
const command = z
  .string()
  .refine((value) => /^(?:\/[^/]+)+$/.test(value))
  .refine((value) => value === value.toLowerCase());
const link = z.custom<Cid>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    !isMap(value),
);

const delegationPayload = z.strictObject({
  iss: z.string(),
  aud: z.string(),
  sub: z.string().nullable(),
  cmd: command,
  pol: z.array(z.unknown()),
  nonce: bytes,
  exp: seconds.nullable(),
  nbf: seconds.optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
});

// The specification also has `meta` and `cause`. Entryway acts on neither, and
// refuses what it does not interpret instead of ignoring it.
const invocationPayload = z.strictObject({
  iss: z.string(),
  sub: z.string(),
  aud: z.string().optional(),
  cmd: command,
  args: z.strictObject({ uri: z.string(), input: z.unknown() }),
  prf: z.array(link),
  nonce: bytes.refine((value) => value.length >= 12),
  exp: seconds.nullable(),
  iat: seconds.optional(),
});

export type Delegation = z.infer<typeof delegationPayload>;
export type Invocation = z.infer<typeof invocationPayload>;

export const DELEGATION_TAG = "ucan/dlg@1.0.0";
export const INVOCATION_TAG = "ucan/inv@1.0.0";

type TaggedPayload =
  | { tag: typeof DELEGATION_TAG; payload: Delegation }
  | { tag: typeof INVOCATION_TAG; payload: Invocation };

export type UcanToken = TaggedPayload & { cid: string };

/** A token whose signature was not checked: anybody can have written it. */
export type ReadToken = TaggedPayload & {
  received: Uint8Array;
  envelope: LexValue;
  issuer: DidKey;
  signature: Uint8Array;
};

export const isDelegation = <T extends TaggedPayload>(
  token: T,
): token is Extract<T, { tag: typeof DELEGATION_TAG }> =>
  token.tag === DELEGATION_TAG;

export const isInvocation = <T extends TaggedPayload>(
  token: T,
): token is Extract<T, { tag: typeof INVOCATION_TAG }> =>
  token.tag === INVOCATION_TAG;

function parsePayload(signed: Record<string, unknown>): TaggedPayload {
  const parsed = <T>(schema: z.ZodType<T>, value: unknown): T => {
    const result = schema.safeParse(value);
    if (!result.success) throw new UcanError("ucan_payload");
    return result.data;
  };
  if (Object.hasOwn(signed, DELEGATION_TAG))
    return {
      tag: DELEGATION_TAG,
      payload: parsed(delegationPayload, signed[DELEGATION_TAG]),
    };
  if (Object.hasOwn(signed, INVOCATION_TAG))
    return {
      tag: INVOCATION_TAG,
      payload: parsed(invocationPayload, signed[INVOCATION_TAG]),
    };
  throw new UcanError("ucan_envelope");
}

const SIGNATURE_LENGTH = 64;
// The head of a list of two, then the head and the bytes of the signature.
const SIGNED_OFFSET = 1 + 2 + SIGNATURE_LENGTH;

async function isSignedBy(
  { algorithm, key }: DidKey,
  did: string,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    return algorithm === "EdDSA"
      ? ed25519.verify(signature, message, key, { zip215: false })
      : await verifySignature(did, message, signature);
  } catch {
    return false;
  }
}

/** Reads one token, or refuses it, without a check of its signature. */
export function readToken(received: Uint8Array): ReadToken {
  const envelope = decodeCanonical(received);
  if (!Array.isArray(envelope) || envelope.length !== 2)
    throw new UcanError("ucan_envelope");
  const [signature, signed] = envelope as [unknown, unknown];
  if (
    !(signature instanceof Uint8Array) ||
    !isMap(signed) ||
    !(signed.h instanceof Uint8Array) ||
    Object.keys(signed).length !== 2
  )
    throw new UcanError("ucan_envelope");
  const header = Buffer.from(signed.h).toString("hex");
  const algorithm = algorithmWhere((known) => known.header === header);
  if (algorithm === undefined) throw new UcanError("ucan_algorithm");
  const token = parsePayload(signed);
  const { iss, aud, sub } = token.payload;
  const issuer = parseDidKey(iss);
  for (const did of [aud, sub]) if (typeof did === "string") parseDidKey(did);
  if (issuer.algorithm !== algorithm) throw new UcanError("ucan_key_type");
  return {
    ...token,
    received,
    envelope: envelope as LexValue,
    issuer,
    signature,
  };
}

/** Checks the signature of a token, or refuses it. */
export async function verifyToken({
  received,
  envelope,
  issuer,
  signature,
  ...token
}: ReadToken): Promise<UcanToken> {
  if (
    signature.length !== SIGNATURE_LENGTH ||
    !(await isSignedBy(
      issuer,
      token.payload.iss,
      received.subarray(SIGNED_OFFSET),
      signature,
    ))
  )
    throw new UcanError("ucan_signature");
  return { ...token, cid: String(await cidForLex(envelope)) };
}

/** Reads one signed token, or refuses it. */
export async function openToken(received: Uint8Array): Promise<UcanToken> {
  return verifyToken(readToken(received));
}

/** Signs one token. An Invocation names a Delegation as proof by its CID. */
export async function signToken(
  { tag, payload }: TaggedPayload,
  signer: Signer,
): Promise<{ bytes: Uint8Array; cid: string }> {
  const { header } = ALGORITHMS[signer.jwtAlg as Algorithm];
  const signed = { h: Buffer.from(header, "hex"), [tag]: payload } as LexValue;
  const envelope = [await signer.sign(encode(signed)), signed];
  return { bytes: encode(envelope), cid: String(await cidForLex(envelope)) };
}

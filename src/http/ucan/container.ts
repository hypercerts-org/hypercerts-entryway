import { gunzipSync } from "node:zlib";
import { encode } from "@atproto/lex-cbor";
import { decodeCanonical, isMap, UcanError } from "./envelope.js";

/** The longest container, in characters. Node refuses a request whose headers
 * exceed 16 KiB together; this leaves a quarter of that for the others. */
export const MAX_CONTAINER_LENGTH = 12 * 1024;

const MAX_INFLATED_BYTES = 64 * 1024;
// An Invocation and a chain of five Delegations.
const MAX_TOKENS = 6;

const FORMATS = new Map<
  string,
  { encoding: "base64" | "base64url"; gzip: boolean }
>([
  ["B", { encoding: "base64", gzip: false }],
  ["C", { encoding: "base64url", gzip: false }],
  ["O", { encoding: "base64", gzip: true }],
  ["P", { encoding: "base64url", gzip: true }],
]);

/** Whether a Bearer credential is meant as a container. The first character of
 * a JWT is always `e`. */
export const isContainer = (credential: string): boolean =>
  FORMATS.has(credential.charAt(0));

/** Whether reading the container can cost much more than its length tells. */
export const isCompressed = (container: string): boolean =>
  FORMATS.get(container.charAt(0))?.gzip === true;

function inflate(body: Uint8Array): Uint8Array {
  try {
    return gunzipSync(body, { maxOutputLength: MAX_INFLATED_BYTES });
  } catch (error) {
    const isTooLarge =
      (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE";
    throw new UcanError(
      isTooLarge ? "ucan_container_size" : "ucan_container_encoding",
    );
  }
}

/** The tokens of a UCAN Container v0.1.0, as received and not yet verified. */
export function readContainer(container: string): Uint8Array[] {
  if (container.length > MAX_CONTAINER_LENGTH)
    throw new UcanError("ucan_container_size");
  const format = FORMATS.get(container.charAt(0));
  if (!format) throw new UcanError("ucan_container_header");
  const text = container.slice(1);
  const body = Buffer.from(text, format.encoding);
  // The decoder skips what it does not know, so only the exact spelling counts.
  if (body.toString(format.encoding) !== text)
    throw new UcanError("ucan_container_encoding");
  // The specification asks for plain CBOR. One spelling for each list of tokens
  // leaves nothing in the container that Entryway would not interpret.
  const content = decodeCanonical(format.gzip ? inflate(body) : body);
  const tokens = isMap(content) ? content["ctn-v1"] : undefined;
  if (
    !isMap(content) ||
    Object.keys(content).length !== 1 ||
    !Array.isArray(tokens) ||
    !tokens.every((token) => token instanceof Uint8Array)
  )
    throw new UcanError("ucan_container_shape");
  if (tokens.length > MAX_TOKENS) throw new UcanError("ucan_container_count");
  // Strictly ascending, so a token cannot be there twice.
  let previous: Uint8Array | undefined;
  for (const token of tokens) {
    if (previous && Buffer.compare(previous, token) >= 0)
      throw new UcanError("ucan_container_order");
    previous = token;
  }
  return tokens;
}

/** Packs tokens as uncompressed base64url. */
export function writeContainer(tokens: readonly Uint8Array[]): string {
  const sorted = [...tokens].sort(Buffer.compare);
  const content = Buffer.from(encode({ "ctn-v1": sorted }));
  return `C${content.toString("base64url")}`;
}

import { parseDidKey } from "@atproto/crypto";
import { HttpError } from "../http/http-error.mjs";
import type { PlcSubmissionRejection } from "../database/operation-ownership.port.js";

const submission = "com.atproto.identity.submitPlcOperation";
const completedErrors = new WeakMap<
  Error,
  {
    target: string;
    method: string;
    status: number;
    error: string;
    message: string;
  }
>();
const localRejections = new Map<string, PlcSubmissionRejection["reason"]>([
  ["Invalid operation", "invalid-operation"],
  [
    "Rotation keys do not include server's rotation key",
    "missing-rotation-key",
  ],
  ["Incorrect type on atproto_pds service", "incorrect-service-type"],
  ["Incorrect endpoint on atproto_pds service", "incorrect-service-endpoint"],
  ["Incorrect signing key", "incorrect-signing-key"],
  ["Incorrect handle in alsoKnownAs", "incorrect-handle"],
]);

/** Only this concrete transport can create a completed-response receipt. Body
 * failure still propagates the public upstream status, but grants no authority
 * to settle a durable dispatch. No raw response is persisted. */
export async function readXrpcResponse(
  response: Response,
  target: string,
  method: string,
): Promise<unknown> {
  let data: unknown = {};
  let decoded = false;
  let complete = false;
  let text = "";
  try {
    text = await response.text();
    complete = true;
    if (text) {
      data = JSON.parse(text) as unknown;
      decoded = true;
    }
  } catch {
    // Empty successful replies are supported; malformed or interrupted replies
    // never count as successful acknowledgement or as a completed rejection.
  }
  if (response.ok) {
    if (!complete || (text !== "" && !decoded))
      throw new HttpError(
        502,
        "InvalidUpstreamResponse",
        "The PDS response was incomplete or invalid",
      );
    return data;
  }
  const body =
    data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const error =
    "error" in body && typeof body.error === "string"
      ? body.error
      : "UpstreamError";
  const message =
    "message" in body && typeof body.message === "string"
      ? body.message
      : `Upstream ${method} failed`;
  const failure = new HttpError(response.status, error, message);
  if (
    decoded &&
    "error" in body &&
    typeof body.error === "string" &&
    "message" in body &&
    typeof body.message === "string"
  )
    completedErrors.set(failure, {
      target,
      method,
      status: response.status,
      error,
      message,
    });
  throw failure;
}

export const reserveKemKeyMethod = "com.atproto.server.reserveKemKey";

const didKeyShape = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/;

/** A `reserveKemKey` 200 reply is accepted only when `kemKey` has the did:key
 * shape and `parseDidKey` accepts it: the check signing applies later and the
 * PDS applies to `atproto_kem`. No curve is required. */
export function isReservedKemKey(value: unknown): value is string {
  if (typeof value !== "string" || !didKeyShape.test(value)) return false;
  try {
    parseDidKey(value);
    return true;
  } catch {
    return false;
  }
}

/** A destination that definitively has no `reserveKemKey` method holds no KEM
 * key to reserve: its move names none. Four answers qualify: HTTP 501, HTTP
 * 404, the XRPC MethodNotImplemented code, and the reference PDS catch-all's
 * pre-auth answer for a method it has no route for (0.5.x): HTTP 400 with
 * error `InvalidRequest` and message exactly `No service configured for
 * <reserveKemKey>`. The message must come from a completely read JSON object
 * body. Every other failure, including 401 from a 0.5.x host that has an app
 * view configured, must stop the move rather than omit the key. */
export function reportsNoKemReservation(
  status: unknown,
  code: unknown,
  message?: unknown,
): boolean {
  return (
    status === 501 ||
    status === 404 ||
    code === "MethodNotImplemented" ||
    (status === 400 &&
      code === "InvalidRequest" &&
      message === `No service configured for ${reserveKemKeyMethod}`)
  );
}

/** The 0.6.0 PDS refuses an operation whose `#atproto_kem` key is not the one
 * it holds, or that would remove it, with this stable error code. */
const incorrectKemKey = "IncorrectKemKey";

/** The directory's refusal of a request whose `If-Match` header is not the head
 * CID, relayed unchanged by a 0.6.0 PDS. It is raised before validation and
 * before the write transaction, so it proves the request wrote nothing. It does
 * not prove the operation is absent from the directory: for a duplicate the
 * operation is the head. */
const staleHeadMessage = "If-Match does not match the most recent operation";

/** PDS 0.6.0 validates these invariants before PLC publication
 * (`submitPlcOperation.ts:20-40, 77-81`); its KEM-key refusals use the separate
 * `IncorrectKemKey` error, classified below as `incorrect-kem-key`. On 0.6.0 a
 * stale or duplicate operation is refused by the directory's `If-Match` check
 * (`stale-predecessor`); the exact signature error remains for directories and
 * PDS releases without it. Unknown 4xx/5xx and errors after publication are
 * deliberately not classified. */
export function rejectedPlcSubmission(
  error: unknown,
  target: string,
  operation: unknown,
): PlcSubmissionRejection | null {
  const receipt =
    error instanceof Error ? completedErrors.get(error) : undefined;
  if (
    !receipt ||
    receipt.target !== target ||
    receipt.method !== submission ||
    receipt.status !== 400
  )
    return null;
  if (receipt.error === incorrectKemKey)
    return { status: 400, error: incorrectKemKey, reason: "incorrect-kem-key" };
  if (receipt.error !== "InvalidRequest") return null;
  let reason = localRejections.get(receipt.message);
  if (
    !reason &&
    operation &&
    typeof operation === "object" &&
    !Array.isArray(operation) &&
    receipt.message === `Invalid signature on op: ${JSON.stringify(operation)}`
  )
    reason = "invalid-signature";
  if (
    !reason &&
    receipt.message === staleHeadMessage &&
    operation &&
    typeof operation === "object" &&
    !Array.isArray(operation) &&
    typeof (operation as { prev?: unknown }).prev === "string" &&
    (operation as { prev: string }).prev !== ""
  )
    reason = "stale-predecessor";
  return reason ? { status: 400, error: "InvalidRequest", reason } : null;
}

import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { MIMEType } from "node:util";
import { HttpError } from "../http/http-error.mjs";
import {
  adminReadFailure,
  invalidAdminResponse,
  isRecord,
  pinnedAdminTargetOf,
  pinnedReadFailure,
  type PinnedAdminDependencies,
  type PlacedPds,
} from "./pinned-admin-read.js";
import { registryPdsFetch } from "./registry-transport.mjs";

const IDLE_MS = 30_000;
const TOTAL_MS = 10 * 60_000;
const MAX_ERROR_BYTES = 65_536;
const MAX_RETRY_AFTER_SECONDS = 3_600;

/** `ok`, or why an answer was cut off. */
export type ReadOutcome =
  | "ok"
  | "ClientClosed"
  | "PdsInterrupted"
  | "PdsResponseTooLarge"
  | "PdsTimeout"
  | "ServiceStopping";

export interface RepositoryRequest {
  nsid: string;
  /** Checked by the caller. */
  query: URLSearchParams;
  /** The error names that the lexicon of the method declares. */
  errors: readonly string[];
  isHead: boolean;
}

/** The media type that a PDS names, when it is one. */
function mediaType(value: string | null): string {
  try {
    return new MIMEType(value ?? "").toString();
  } catch {
    return "application/octet-stream";
  }
}

/** Without either header, the end of a broken connection looks like the end of
 * the answer. */
const hasEnd = (headers: Headers): boolean =>
  headers.has("content-length") ||
  /(^|[\s,])chunked$/i.test(headers.get("transfer-encoding") ?? "");

/** Whether the PDS sent the content itself, as it was asked to. */
const isPlain = (headers: Headers): boolean =>
  /^(identity)?$/i.test(headers.get("content-encoding") ?? "");

/** The seconds of a valid `Retry-After`, at most an hour; null for any other. */
function retryAfter(value: string | null): number | null {
  const isDate = value?.endsWith(" GMT");
  const seconds =
    value && /^\d+$/.test(value)
      ? Number(value)
      : isDate
        ? Math.ceil((Date.parse(value!) - Date.now()) / 1_000)
        : Number.NaN;
  return Number.isNaN(seconds)
    ? null
    : Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS);
}

async function errorName(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ??
    []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_ERROR_BYTES) return undefined;
    chunks.push(chunk);
  }
  try {
    const answer: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return isRecord(answer) && typeof answer.error === "string"
      ? answer.error
      : undefined;
  } catch {
    return undefined;
  }
}

/** What the caller is told when the PDS answers with an error: a name that the
 * lexicon declares, and never a text of the PDS. */
async function refusal(
  response: Response,
  { nsid, errors }: RepositoryRequest,
): Promise<unknown> {
  const { status } = response;
  if (status < 400) return invalidAdminResponse(nsid);
  if (status === 429)
    return new HttpError(
      429,
      "RateLimitExceeded",
      "The PDS of the account limits how often it is read; try again later",
    );
  if (status < 500) {
    const name = await errorName(response);
    if (name !== undefined && errors.includes(name))
      return new HttpError(
        400,
        name,
        `The PDS of the account answered ${name}`,
      );
    if (status === 400)
      return new HttpError(
        400,
        "InvalidRequest",
        "The PDS of the account refused the request",
      );
  }
  return adminReadFailure(new HttpError(status, "", ""), nsid);
}

/** Passes the answer of a PDS to one read on to the client as it arrives. */
export function createRepositoryReader({
  maxBytes,
  idleMs = IDLE_MS,
  totalMs = TOTAL_MS,
  stopping,
  ...deps
}: PinnedAdminDependencies & {
  maxBytes: number;
  /** How long nothing may arrive, or be taken by the client. */
  idleMs?: number;
  totalMs?: number;
  /** Aborted when the process stops: it ends every open read. */
  stopping?: AbortSignal | undefined;
}) {
  const open = async (
    pds: PlacedPds,
    { nsid, query, isHead }: RepositoryRequest,
    signal: AbortSignal,
  ): Promise<Response> => {
    const { internalUrl, authorization } = await pinnedAdminTargetOf(deps, pds);
    const url = new URL(`/xrpc/${nsid}`, internalUrl);
    url.search = query.toString();
    try {
      return await (deps.registryTransport ?? registryPdsFetch)(
        url,
        {
          method: isHead ? "HEAD" : "GET",
          headers: { authorization, "accept-encoding": "identity" },
          signal,
        },
        deps.registryVerifier,
        maxBytes,
      );
    } catch (error) {
      if (error instanceof Error && error.message === "PdsRedirectRejected")
        throw invalidAdminResponse(nsid);
      throw error;
    }
  };

  /** Throws when nothing was sent to the client yet. Once the answer has begun,
   * it is passed on whole or the connection of the client is closed. */
  return async function forward(
    pds: PlacedPds,
    request: RepositoryRequest,
    res: ServerResponse,
  ): Promise<ReadOutcome> {
    const upstream = new AbortController();
    const { signal } = upstream;
    const stop = (reason: ReadOutcome) => {
      upstream.abort(reason);
    };
    const onClose = () => {
      if (!res.writableFinished) stop("ClientClosed");
    };
    const idle = setTimeout(stop, idleMs, "PdsTimeout");
    const total = setTimeout(stop, totalMs, "PdsTimeout");
    const onStopping = () => {
      stop("ServiceStopping");
    };
    res.once("close", onClose);
    stopping?.addEventListener("abort", onStopping);
    if (res.destroyed) onClose();
    else if (stopping?.aborted) onStopping();
    try {
      const response = await open(pds, request, signal);
      if (response.status !== 200) {
        const wait =
          response.status === 429
            ? retryAfter(response.headers.get("retry-after"))
            : null;
        const refused = await refusal(response, request);
        if (wait !== null && !signal.aborted)
          res.setHeader("Retry-After", wait);
        throw refused;
      }
      if (
        !isPlain(response.headers) ||
        (!request.isHead && !hasEnd(response.headers))
      )
        throw invalidAdminResponse(request.nsid);
      res.statusCode = 200;
      res.setHeader(
        "Content-Type",
        mediaType(response.headers.get("content-type")),
      );
      const length = response.headers.get("content-length");
      if (request.isHead && length !== null && /^\d+$/.test(length))
        res.setHeader("Content-Length", length);
      if (!response.body) {
        res.end();
        return "ok";
      }
      try {
        await pipeline(
          Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
          async function* (chunks: AsyncIterable<Uint8Array>) {
            for await (const chunk of chunks) {
              idle.refresh();
              yield chunk;
            }
          },
          res,
          { signal },
        );
        return "ok";
      } catch (error) {
        if (signal.aborted) return signal.reason as ReadOutcome;
        return error instanceof Error && error.message === "PdsResponseTooLarge"
          ? "PdsResponseTooLarge"
          : "PdsInterrupted";
      }
    } catch (error) {
      if (signal.reason === "ClientClosed") return "ClientClosed";
      if (signal.reason === "ServiceStopping")
        throw new HttpError(
          503,
          "ServiceUnavailable",
          "Entryway is stopping; try again",
        );
      // Only `refusal` makes one, and it holds nothing of the PDS but the name.
      throw error instanceof HttpError
        ? error
        : pinnedReadFailure(error, request.nsid);
    } finally {
      clearTimeout(idle);
      clearTimeout(total);
      res.off("close", onClose);
      stopping?.removeEventListener("abort", onStopping);
      // Also closes a connection whose answer was not read to its end.
      upstream.abort();
    }
  };
}

export type ForwardRepositoryRead = ReturnType<typeof createRepositoryReader>;

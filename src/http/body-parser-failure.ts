import { HttpError } from "./http-error.mjs";

/**
 * The body parser's own failures carry a `type`, not an XRPC error name, and
 * the parse failure's message quotes part of the body. Answer them with the
 * standard XRPC names for their statuses and fixed messages. Any other error
 * is returned unchanged.
 */
export function bodyParserFailure(error: unknown): unknown {
  if (!error || typeof error !== "object" || !("type" in error)) return error;
  switch (error.type) {
    case "entity.parse.failed":
      return new HttpError(400, "InvalidRequest", "Invalid JSON request body");
    case "entity.too.large":
      return new HttpError(413, "PayloadTooLarge", "Request body is too large");
    case "charset.unsupported":
    case "encoding.unsupported":
      return new HttpError(
        415,
        "UnsupportedMediaType",
        "Unsupported request body encoding",
      );
    default:
      return error;
  }
}

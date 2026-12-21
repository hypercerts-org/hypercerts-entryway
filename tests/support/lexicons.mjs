import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Lexicons, parseLexiconDoc } from "@atproto/lexicon";

export const lexiconsDirectory = fileURLToPath(
  new URL("../../lexicons", import.meta.url),
);

/** Every lexicon document under `lexicons/`, with its path relative to it. */
export function readLexiconDocuments(directory = lexiconsDirectory) {
  const documents = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".json"))
        documents.push({
          path: relative(directory, path),
          document: JSON.parse(readFileSync(path, "utf8")),
        });
    }
  };
  walk(directory);
  return documents;
}

export function loadLexicons(directory = lexiconsDirectory) {
  const lexicons = new Lexicons();
  for (const { document } of readLexiconDocuments(directory))
    lexicons.add(parseLexiconDoc(document));
  return lexicons;
}

// Names every XRPC method may answer without declaring them.
const standardErrors = new Set([
  "InvalidRequest",
  "AuthRequired",
  "Forbidden",
  "RateLimitExceeded",
  "InternalServerError",
]);

/**
 * Checks the traffic of every Express app in this process against the
 * lexicons for as long as it is installed: a 200 answer's query parameters,
 * JSON body and output, and an error answer's name. A mismatch is recorded in
 * `violations` instead of thrown, so the test under observation still runs to
 * its own assertions. Call `restore` when the test file is done.
 */
export function installLexiconConformance(express, lexicons, prefix) {
  const violations = [];
  const exercised = new Set();
  const original = express.response.json;
  const assertSuccess = (nsid, definition, req, body) => {
    exercised.add(nsid);
    if (definition.type === "query")
      lexicons.assertValidXrpcParams(nsid, { ...req.query });
    else {
      const { _csrf: _ignored, ...input } = req.body ?? {};
      lexicons.assertValidXrpcInput(nsid, input);
    }
    lexicons.assertValidXrpcOutput(nsid, body);
  };
  const undeclaredError = (definition, status, body) =>
    status >= 400 &&
    typeof body?.error === "string" &&
    !standardErrors.has(body.error) &&
    !definition.errors?.some((error) => error.name === body.error)
      ? `undeclared error ${body.error} (HTTP ${status})`
      : null;
  express.response.json = function conformingJson(body) {
    const marker = "/xrpc/";
    const path = this.req.originalUrl.split("?")[0];
    if (path.startsWith(`${marker}${prefix}`)) {
      const nsid = path.slice(marker.length);
      const definition = lexicons.getDef(nsid);
      try {
        let problem = null;
        if (definition?.type !== "query" && definition?.type !== "procedure")
          problem = "no lexicon";
        else if (this.statusCode === 200)
          assertSuccess(nsid, definition, this.req, body);
        else problem = undeclaredError(definition, this.statusCode, body);
        if (problem) violations.push(`${nsid}: ${problem}`);
      } catch (error) {
        violations.push(
          `${nsid}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return original.call(this, body);
  };
  return {
    violations,
    exercised,
    restore() {
      express.response.json = original;
    },
  };
}

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

/** What a compiled schema takes: `"value"` or `"did"`, `"list"` or `"dids"` for
 * several of them, an object by field name, or `{ byType }` for a union. */
function shapeOf(schema) {
  const byName = (entries, value) =>
    Object.fromEntries(entries.map((entry) => [entry[0], value(entry[1])]));
  if (schema.shape) return byName(Object.entries(schema.shape), shapeOf);
  if (schema.type === "typedUnion")
    return {
      byType: byName(
        schema.validators.map(({ validator }) => [validator.$type, validator]),
        shapeOf,
      ),
    };
  const inner = schema.validator ?? schema.schema;
  if (schema.type === "array")
    return shapeOf(inner) === "did" ? "dids" : "list";
  if (inner) return shapeOf(inner);
  return schema.options?.format === "did" ? "did" : "value";
}

/** What a stock XRPC server answers for a method without declaring it: the
 * names its server library derives from the HTTP status. */
export const stockServerErrors = new Set([
  "InvalidRequest",
  "AuthenticationRequired",
  "Forbidden",
  "RateLimitExceeded",
  "InternalServerError",
  "PayloadTooLarge",
  "MethodNotImplemented",
  "UpstreamFailure",
  "NotEnoughResources",
  "UpstreamTimeout",
]);

/**
 * The `com.atproto` methods of the reference PDS this repository pins, read
 * from the schemas that `@atproto/pds` ships compiled, so a bump of the PDS
 * moves the contract. It answers like `Lexicons`: `getDef`,
 * `assertValidXrpcParams`, `assertValidXrpcInput` and `assertValidXrpcOutput`.
 * Only queries and procedures are loaded.
 */
export async function loadProtocolLexicons() {
  const require = createRequire(import.meta.url);
  const packageFile = require.resolve("@atproto/pds/package.json");
  const { version } = JSON.parse(readFileSync(packageFile, "utf8"));
  const directory = join(dirname(packageFile), "dist", "lexicons");
  const methods = new Map();
  const walk = async (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".defs.js")) {
        const { main } = await import(pathToFileURL(path).href);
        if (main?.type === "query" || main?.type === "procedure")
          methods.set(main.nsid, main);
      }
    }
  };
  await walk(join(directory, "com", "atproto"));
  const method = (nsid, ...types) => {
    const main = methods.get(nsid);
    if (!main || !types.includes(main.type))
      throw new Error(`Lexicon not found: ${nsid}`);
    return main;
  };
  const assertValid = (result) => {
    if (!result.success) throw new Error(result.message);
  };
  return {
    version,
    getDef(nsid) {
      const main = methods.get(nsid);
      return (
        main && {
          type: main.type,
          errors: (main.errors ?? []).map((name) => ({ name })),
          output: main.output.encoding ? {} : undefined,
        }
      );
    },
    /** Each parameter by name: whether it is optional, and whether a list. */
    parametersOf(nsid) {
      const { shape } = method(nsid, "query").parameters;
      return Object.fromEntries(
        Object.entries(shape).map(([name, schema]) => {
          const isOptional = schema.type === "optional";
          const { type } = isOptional ? schema.validator : schema;
          return [name, { isOptional, isList: type === "array" }];
        }),
      );
    },
    /** What the parameters or the body of a method can hold. */
    inputShapeOf(nsid) {
      const { type, parameters, input } = method(nsid, "query", "procedure");
      return shapeOf(type === "query" ? parameters : input.schema);
    },
    /** Whether the server of the PDS accepts the pairs of a query string. */
    acceptsQuery(nsid, pairs) {
      const { parameters } = method(nsid, "query");
      try {
        parameters.fromURLSearchParams(new URLSearchParams(pairs));
        return true;
      } catch {
        return false;
      }
    },
    assertValidXrpcParams(nsid, query) {
      const { parameters } = method(nsid, "query", "procedure");
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query))
        for (const one of [value].flat()) search.append(key, String(one));
      assertValid(parameters.safeParse(parameters.fromURLSearchParams(search)));
    },
    assertValidXrpcInput(nsid, body) {
      const { input } = method(nsid, "procedure");
      if (input.encoding) assertValid(input.schema.safeParse(body));
    },
    assertValidXrpcOutput(nsid, body) {
      const { output } = method(nsid, "query", "procedure");
      // One that is not JSON, such as a CAR file, has no schema.
      if (output.schema) assertValid(output.schema.safeParse(body));
    },
  };
}

/** Reads the lexicons, and answers with what tells the input shape of a method,
 * a stock one or Entryway's. */
export async function loadInputShapes() {
  const protocol = await loadProtocolLexicons();
  const own = new Map(
    readLexiconDocuments().map(({ document }) => [document.id, document]),
  );
  return (nsid) => {
    const document = own.get(nsid);
    if (!document) return protocol.inputShapeOf(nsid);
    const { properties } = document.defs.main.input.schema;
    return Object.fromEntries(
      Object.entries(properties).map(([name, { type, format }]) => {
        if (type !== "string") throw new Error(`Unexpected type of ${name}`);
        return [name, format === "did" ? "did" : "value"];
      }),
    );
  };
}

/**
 * Checks the traffic of every Express app in this process against the
 * lexicons for as long as it is installed: a 200 answer's query parameters,
 * JSON body and output, and an error answer's name. A mismatch is recorded in
 * `violations` instead of thrown, so the test under observation still runs to
 * its own assertions. Call `restore` when the test file is done.
 *
 * `methods` selects what is checked: one entry or several, each either a full
 * NSID or an NSID prefix ending in a dot. A method that declares no output is
 * not made to answer an empty body, but one that answers a non-empty body is
 * listed in `unlistedOutput`. An error name that the method does not declare
 * is a violation unless `undeclaredErrors` has it.
 */
export function installLexiconConformance(
  express,
  lexicons,
  methods,
  { undeclaredErrors = standardErrors, ignoreStatuses = [] } = {},
) {
  const ignored = new Set(ignoreStatuses);
  const marker = "/xrpc/";
  const selected = [methods].flat();
  const isChecked = (nsid) =>
    selected.some((entry) =>
      entry.endsWith(".") ? nsid.startsWith(entry) : nsid === entry,
    );
  const violations = [];
  const exercised = new Set();
  const unlistedOutput = new Set();
  const original = express.response.json;
  // A query string carries text only; an XRPC server converts the parameters
  // declared as integers and booleans before it validates them.
  const typedQuery = (definition, query) =>
    Object.fromEntries(
      Object.entries(query).map(([name, value]) => {
        if (typeof value !== "string") return [name, value];
        const type = definition.parameters?.properties?.[name]?.type;
        if (type === "integer" && /^-?\d+$/.test(value))
          return [name, Number(value)];
        if (type === "boolean" && (value === "true" || value === "false"))
          return [name, value === "true"];
        return [name, value];
      }),
    );
  const assertSuccess = (nsid, definition, req, body) => {
    exercised.add(nsid);
    if (definition.type === "query")
      lexicons.assertValidXrpcParams(nsid, typedQuery(definition, req.query));
    else {
      const { _csrf: _ignored, ...input } = req.body ?? {};
      lexicons.assertValidXrpcInput(nsid, input);
    }
    lexicons.assertValidXrpcOutput(nsid, body);
    if (!definition.output && Object.keys(body ?? {}).length)
      unlistedOutput.add(nsid);
  };
  const errorProblem = (definition, status, body) => {
    if (status < 400) return `unexpected status ${status}`;
    if (typeof body?.error !== "string" || !body.error)
      return `missing error name (HTTP ${status})`;
    return !undeclaredErrors.has(body.error) &&
      !definition.errors?.some((error) => error.name === body.error)
      ? `undeclared error ${body.error} (HTTP ${status})`
      : null;
  };
  express.response.json = function conformingJson(body) {
    const path = this.req.originalUrl.split("?")[0];
    const nsid = path.slice(marker.length);
    if (
      path.startsWith(marker) &&
      isChecked(nsid) &&
      !ignored.has(this.statusCode)
    ) {
      try {
        const definition = lexicons.getDef(nsid);
        let problem = null;
        if (definition?.type !== "query" && definition?.type !== "procedure")
          problem = "no lexicon";
        else if (this.statusCode === 200)
          assertSuccess(nsid, definition, this.req, body);
        else problem = errorProblem(definition, this.statusCode, body);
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
    unlistedOutput,
    restore() {
      express.response.json = original;
    },
  };
}

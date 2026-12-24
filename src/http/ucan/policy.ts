import { isDeepStrictEqual } from "node:util";
import { isMap, UcanError } from "./envelope.js";

// The identity, or field names. Every other selector form is refused.
const SELECTOR = /^(?:\.|(?:\.[A-Za-z_][A-Za-z0-9_]*)+)$/;

/** `undefined` when nothing is there. */
function select(selector: unknown, args: unknown): unknown {
  if (typeof selector !== "string" || !SELECTOR.test(selector))
    throw new UcanError("ucan_policy_unsupported");
  if (selector === ".") return args;
  let value = args;
  for (const name of selector.slice(1).split(".")) {
    if (!isMap(value) || !Object.hasOwn(value, name)) return undefined;
    value = value[name];
  }
  return value;
}

/** The literal texts between the wildcards of a pattern. `*` is the wildcard
 * and `\*` the character. The specification gives no other use of a backslash a
 * meaning, so a pattern with one is refused. */
function literalParts(pattern: unknown): string[] {
  if (typeof pattern !== "string" || /\\(?!\*)/.test(pattern))
    throw new UcanError("ucan_policy_unsupported");
  return pattern
    .split(/(?<!\\)\*/)
    .map((part) => part.replaceAll(String.raw`\*`, "*"));
}

/** The index after the first `part` in the text from `position`, or -1. It is
 * the Knuth-Morris-Pratt search, because the time of `indexOf` can grow with
 * the product of the lengths, and the caller chooses both. */
function indexAfter(text: string, part: string, position: number): number {
  if (part === "") return position;
  // By matched length: the longest shorter match that ends at the same place.
  const fallback = new Uint32Array(part.length + 1);
  let matched = 0;
  const advance = (character: string): void => {
    while (matched > 0 && part[matched] !== character)
      matched = fallback[matched] ?? 0;
    if (part[matched] === character) matched += 1;
  };
  for (let index = 1; index < part.length; index += 1) {
    advance(part.charAt(index));
    fallback[index + 1] = matched;
  }
  matched = 0;
  for (let index = position; index < text.length; index += 1) {
    advance(text.charAt(index));
    if (matched === part.length) return index + 1;
  }
  return -1;
}

function isLike(text: string, parts: readonly string[]): boolean {
  const [first = "", ...rest] = parts;
  const last = rest.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let position = first.length;
  for (const part of rest) {
    position = indexAfter(text, part, position);
    if (position < 0) return false;
  }
  return text.length - last.length >= position && text.endsWith(last);
}

/** `undefined` when the outcome depends on a value that is not there. It stays
 * so under `not`, so a missing value cannot make a policy hold. */
type Outcome = boolean | undefined;

const negate = (outcome: Outcome): Outcome =>
  outcome === undefined ? undefined : !outcome;

function evaluate(statement: unknown, args: unknown): Outcome {
  if (!Array.isArray(statement) || typeof statement[0] !== "string")
    throw new UcanError("ucan_policy_unsupported");
  const [operator, first, second] = statement as [string, unknown, unknown];
  // Evaluates each statement, so an unsupported one always refuses.
  const outcomes = (): Outcome[] => {
    if (!Array.isArray(first)) throw new UcanError("ucan_policy_unsupported");
    return first.map((inner) => evaluate(inner, args));
  };
  switch (`${operator}/${statement.length - 1}`) {
    case "==/2": {
      const value = select(first, args);
      return value === undefined ? undefined : isDeepStrictEqual(value, second);
    }
    case "!=/2":
      return negate(evaluate(["==", first, second], args));
    case "like/2": {
      const value = select(first, args);
      const parts = literalParts(second);
      if (value === undefined) return undefined;
      return typeof value === "string" && isLike(value, parts);
    }
    case "not/1":
      return negate(evaluate(first, args));
    case "and/1": {
      const inner = outcomes();
      if (inner.includes(false)) return false;
      return inner.includes(undefined) ? undefined : true;
    }
    case "or/1": {
      const inner = outcomes();
      // The specification makes an empty `or` true.
      if (inner.length === 0 || inner.includes(true)) return true;
      return inner.includes(undefined) ? undefined : false;
    }
    default:
      throw new UcanError("ucan_policy_unsupported");
  }
}

/** The most statements that one request can have evaluated. */
export const MAX_POLICY_STATEMENTS = 64;

/** The statement and those inside it. */
function countStatements(statement: unknown): number {
  if (!Array.isArray(statement)) return 1;
  const [operator, inner] = statement as unknown[];
  if (operator === "not") return 1 + countStatements(inner);
  if ((operator === "and" || operator === "or") && Array.isArray(inner))
    return 1 + countAll(inner);
  return 1;
}

const countAll = (statements: readonly unknown[]): number =>
  statements.reduce<number>(
    (total, statement) => total + countStatements(statement),
    0,
  );

/** Refuses unless every statement holds for the arguments. A statement outside
 * the accepted subset refuses whatever the others say. Pass the policies of a
 * whole chain together, because the limit is for the request. */
export function requirePolicy(policy: readonly unknown[], args: unknown): void {
  if (countAll(policy) > MAX_POLICY_STATEMENTS)
    throw new UcanError("ucan_policy_size");
  const outcomes = policy.map((statement) => evaluate(statement, args));
  if (!outcomes.every((outcome) => outcome === true))
    throw new UcanError("ucan_policy");
}

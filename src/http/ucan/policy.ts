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

function isLike(text: string, parts: readonly string[]): boolean {
  const [first = "", ...rest] = parts;
  const last = rest.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let position = first.length;
  for (const part of rest) {
    const found = text.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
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

/** Refuses unless every statement of the policy holds for the arguments. A
 * statement outside the accepted subset refuses whatever the others say. */
export function requirePolicy(policy: readonly unknown[], args: unknown): void {
  const outcomes = policy.map((statement) => evaluate(statement, args));
  if (!outcomes.every((outcome) => outcome === true))
    throw new UcanError("ucan_policy");
}

import type {
  AccountDirectoryPage,
  AccountSearch,
} from "../database/account-directory.port.js";
import { HttpError } from "../http/http-error.mjs";
import { isValidDid } from "@atproto/syntax";
import { normalizeEmail } from "./rules.js";

const DEFAULT_ACCOUNT_PAGE = 50;
const MAX_ACCOUNT_PAGE = 100;
const MAX_SEARCH_LENGTH = 320;
const EMAIL_START_PATTERN = /^[^@\s]+(?:@[^@\s]*)?$/;

/** The answer to a cursor that names an account which is not in the list any
 * more. */
export const ACCOUNT_LIST_CHANGED =
  "The list changed. Start again from its first page.";

const invalid = (message: string) =>
  new HttpError(400, "InvalidRequest", message);

/** One query parameter. A form submits an empty field for "not set". */
export function queryText(
  query: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = query[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string")
    throw invalid("Provide each query parameter once");
  return value;
}

/** The term of a search without the space around it, or null when it cannot be
 * one: PostgreSQL text cannot hold NUL, and no term needs a control
 * character. */
export function accountSearchTerm(raw: string): string | null {
  const term = raw.trim();
  return term && raw.length <= MAX_SEARCH_LENGTH && !/\p{Cc}/u.test(term)
    ? term
    : null;
}

/** Every address that starts with the term, also when the term could be a whole
 * address; null for a term that starts none. */
export function parseEmailPrefix(term: string): AccountSearch | null {
  return EMAIL_START_PATTERN.test(term)
    ? { by: "emailPrefix", prefix: term.toLowerCase() }
    : null;
}

/** What could be a whole address matches that address only; otherwise as
 * `parseEmailPrefix`. */
export function parseEmailSearch(term: string): AccountSearch | null {
  try {
    return { by: "email", email: normalizeEmail(term) };
  } catch {
    return parseEmailPrefix(term);
  }
}

export function parseAccountLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_ACCOUNT_PAGE;
  const limit = /^[1-9]\d{0,2}$/.test(raw) ? Number(raw) : 0;
  if (limit < 1 || limit > MAX_ACCOUNT_PAGE)
    throw invalid("Provide a limit from 1 to 100");
  return limit;
}

/** The position that `accountCursor` wrote for the same kind of caller. */
export function parseAccountPosition(
  raw: string,
  hostScoped: boolean,
): { before: number } | { beforeDid: string } {
  if (hostScoped && isValidDid(raw)) return { beforeDid: raw };
  const before =
    !hostScoped && /^[1-9]\d{0,15}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(before))
    throw invalid("Provide the cursor of an earlier page");
  return { before };
}

/** The cursor of the next page, or undefined on the last one. For a caller who
 * sees single hosts it is the last account of the page, because the number
 * would tell how many accounts the fleet has. */
export function accountCursor(
  { accounts, next }: AccountDirectoryPage,
  hostScoped: boolean,
): string | undefined {
  if (next === null) return undefined;
  return hostScoped ? accounts.at(-1)?.did : String(next);
}

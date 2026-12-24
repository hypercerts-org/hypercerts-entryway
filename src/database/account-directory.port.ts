import type { AccountStatus } from "../accounts/types.js";

export const ACCOUNT_STATUSES = [
  "provisioning",
  "active",
  "deactivated",
  "departed",
  "deleted",
] as const satisfies readonly AccountStatus[];

export const ACCOUNT_ATTENTION = [
  "takenDown",
  "takedownPending",
  "departureHold",
  "transfer",
  "arrival",
  "operation",
] as const;
export type AccountAttention = (typeof ACCOUNT_ATTENTION)[number];

/** The `prefix` of a handle is lower case and holds only `[a-z0-9.-]`, so it is
 * a safe LIKE pattern without escaping. The `prefix` of an email address is
 * lower case and may hold any other character; the one of a DID keeps its case.
 * `email` is normalized. */
export type AccountSearch =
  | { by: "did"; did: string }
  /** Any of at most 100 DIDs. */
  | { by: "dids"; dids: readonly string[] }
  | { by: "didPrefix"; prefix: string }
  | { by: "email"; email: string }
  | { by: "emailPrefix"; prefix: string }
  | { by: "handle"; prefix: string }
  /** `prefix` meets the rule for a handle. */
  | { by: "handleOrEmail"; prefix: string };

export interface AccountDirectoryQuery {
  /** 1 to 100. */
  limit: number;
  /** Only accounts older than this position. */
  before?: number;
  /** Only accounts older than this one. Positions count every account of the
   * fleet, so a caller who may not learn that number pages by DID. A DID
   * without an account on `hostIds` is refused with `AccountCursorNotFound`. */
  beforeDid?: string;
  hostId?: string;
  /** Only accounts on these hosts. An empty list matches no account. */
  hostIds?: readonly string[];
  status?: AccountStatus;
  attention?: AccountAttention;
  emailConfirmed?: boolean;
  search?: AccountSearch;
}

export interface AccountDirectoryItem {
  did: string;
  handle: string;
  email: string;
  emailConfirmed: boolean;
  hostId: string;
  status: string;
  attention: AccountAttention[];
}

export interface AccountDirectoryPage {
  accounts: AccountDirectoryItem[];
  /** Position to pass as `before` for the next page; null on the last page. */
  next: number | null;
}

export interface AccountDirectorySibling {
  did: string;
  handle: string;
  hostId: string;
  status: string;
}

export interface AccountDirectoryDetail {
  did: string;
  handle: string;
  email: string;
  emailConfirmed: boolean;
  /** False when no sign-in identity is bound to the account. */
  signInBound: boolean;
  hostId: string;
  status: string;
  takedown: { applied: boolean; ref: string | null; confirmed: boolean };
  /** The scheduled deletion date as stored, usually ISO 8601. */
  deleteAfter: string | null;
  backupEmails: string[];
  /** Other accounts with the same primary email, at most 50. */
  sharedEmailAccounts: AccountDirectorySibling[];
  sharedEmailMore: boolean;
  transfer: { kind: "managed" | "incoming" } | null;
  /** The unresolved hold on the current hosting generation. */
  departureHold: {
    sourceHostId: string;
    reason: string;
    createdAt: number;
  } | null;
  operationPending: boolean;
  /** Unexpired browser sessions of the bound sign-in identity; 0 when unbound. */
  browserSessions: number;
}

export interface AccountDirectory {
  /** Newest first. Never lists more than `limit + 1` account rows. */
  list(query: AccountDirectoryQuery): Promise<AccountDirectoryPage>;
  /** Limited to `hostIds`, the account and those that share its address alike:
   * an account on another host answers null, like an unknown DID. */
  read(
    did: string,
    options?: { hostIds?: readonly string[] | undefined },
  ): Promise<AccountDirectoryDetail | null>;
}

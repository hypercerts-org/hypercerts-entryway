import { DomainError } from "./errors.js";
import type { AccountRow, BindVerifiedIdentity } from "./types.js";

const GONE_OR_UNFINISHED = new Set(["provisioning", "departed", "deleted"]);

/** Whether the account is set up on its PDS and still there. */
export const isHosted = ({ status }: { status: string }): boolean =>
  !GONE_OR_UNFINISHED.has(status);

export function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (
    normalized.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
  ) {
    throw new DomainError(
      "InvalidAccount",
      400,
      "Provide a valid email address",
    );
  }
  return normalized;
}

export function assertAccountShape(row: AccountRow): void {
  if (
    !row.did.startsWith("did:") ||
    !row.handle ||
    !row.pdsId ||
    !["provisioning", "active", "deactivated", "departed", "deleted"].includes(
      row.status,
    )
  ) {
    throw new DomainError(
      "InvalidAccount",
      400,
      "Invalid account authority fields",
    );
  }
  if (row.email !== normalizeEmail(row.email)) {
    throw new DomainError(
      "InvalidAccount",
      400,
      "Account email must be normalized",
    );
  }
}

export function assertBindingMatchesAccount(
  row: AccountRow | null,
  input: Pick<BindVerifiedIdentity, "did" | "email">,
): AccountRow {
  if (!row || !["active", "deactivated"].includes(row.status)) {
    throw new DomainError("AccountNotFound", 404, "Account not found");
  }
  if (row.did !== input.did || row.email !== normalizeEmail(input.email)) {
    throw new DomainError(
      "AccountMismatch",
      403,
      "Verified identity does not match account",
    );
  }
  return row;
}

interface HintableAccount {
  did?: unknown;
  handle?: unknown;
}

export function matchesLoginHint(
  account: HintableAccount | null | undefined,
  hint: unknown,
): boolean {
  if (hint == null) return true;
  if (typeof hint !== "string" || !hint) return false;
  const normalized = hint.toLowerCase();
  return [account?.did, account?.handle].some(
    (value) => typeof value === "string" && value.toLowerCase() === normalized,
  );
}

export function matchesAuthorizationHint(
  account: HintableAccount | null | undefined,
  ...hints: unknown[]
): boolean {
  return hints.every((hint) => matchesLoginHint(account, hint));
}

interface HintedFlow {
  accountHint?: unknown;
  parameters?: { login_hint?: unknown } | null;
}

/** The account hints an authorization flow carries, ignoring absent ones. */
export function flowLoginHints(flow: HintedFlow): unknown[] {
  return [flow.accountHint, flow.parameters?.login_hint].filter(
    (hint) => hint != null,
  );
}

export function matchesFlowHints(
  account: HintableAccount | null | undefined,
  flow: HintedFlow,
): boolean {
  return matchesAuthorizationHint(account, ...flowLoginHints(flow));
}

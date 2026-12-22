import { z } from "zod";
import { isValidIsoDatetime } from "../accounts/identity-validation.js";
import { normalizeEmail } from "../accounts/rules.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { PdsImportError } from "../database/pds-import.port.js";
import { readTakedown } from "./account-takedown.js";
import { registryXrpc } from "./client.mjs";
import {
  adminReadFailure,
  invalidAdminResponse,
  rejectAdminCredentials,
  resolvePinnedAdminTarget,
} from "./pinned-admin-read.js";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const getAccountInfosMethod = "com.atproto.admin.getAccountInfos";
const TAKEDOWN_READS = 10;

const accountInfoItemSchema = z.object({
  did: z.string().min(1),
  handle: z.string().optional(),
  email: z.string().optional(),
  emailConfirmedAt: z.string().nullable().optional(),
  deactivatedAt: z.string().nullable().optional(),
});

const accountInfosResponseSchema = z.object({
  infos: z.array(accountInfoItemSchema),
});

type AccountInfoItem = z.infer<typeof accountInfoItemSchema>;

export interface ImportAccountVerifyItem {
  did: string;
  handle: string;
  email: string;
  emailConfirmedAt: string | null;
  status: "active" | "deactivated";
  /** Whether the export marks the account as taken down on the PDS. */
  takenDown?: boolean | undefined;
}

export interface ReadImportAccountInfosInput {
  placement: ReturnType<typeof createPdsPlacement>;
  registryVerifier: ReturnType<typeof snapshotPdsRegistryVerifier>;
  registryTransport?: typeof registryPdsFetch | undefined;
  hostId: string;
  revision: number;
  serviceDid: string;
  publicUrl: string;
  internalUrl: string;
  /** Reads the host's current onboarding state; consulted before any admin call. */
  readHostEligibility: () => Promise<ImportHostEligibility | null>;
  accounts: readonly ImportAccountVerifyItem[];
}

export interface ImportHostEligibility {
  onboardingMode: string;
  importState: string;
}

export type ImportAccountMismatchCode =
  | "PdsAccountNotFound"
  | "PdsEmailMismatch"
  | "PdsEmailConfirmationMismatch"
  | "PdsHandleMismatch"
  | "PdsStatusMismatch"
  | "PdsTakedownMismatch";

export interface ImportAccountInfoMismatch {
  did: string;
  code: ImportAccountMismatchCode;
}

export interface ReadImportAccountInfosResult {
  ok: boolean;
  mismatches: ImportAccountInfoMismatch[];
}

const invalidResponse = () => invalidAdminResponse(getAccountInfosMethod);

const invalidRequest = (): Error & { code: "InvalidPdsImportRequest" } =>
  Object.assign(new Error("InvalidPdsImportRequest"), {
    code: "InvalidPdsImportRequest" as const,
  });

function validateBatchAccounts(
  accounts: readonly ImportAccountVerifyItem[],
): void {
  if (accounts.length === 0 || accounts.length > 100) {
    throw invalidRequest();
  }
  const seenDids = new Set<string>();
  for (const account of accounts) {
    if (
      typeof account.did !== "string" ||
      account.did.length === 0 ||
      seenDids.has(account.did)
    ) {
      throw invalidRequest();
    }
    seenDids.add(account.did);
  }
}

function parseInfosResponse(raw: unknown): Map<string, AccountInfoItem> {
  rejectAdminCredentials(raw, getAccountInfosMethod);
  const parsed = accountInfosResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalidResponse();
  }
  const byDid = new Map<string, AccountInfoItem>();
  for (const info of parsed.data.infos) {
    if (byDid.has(info.did)) {
      throw invalidResponse();
    }
    byDid.set(info.did, info);
  }
  return byDid;
}

function tryNormalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  try {
    return normalizeEmail(value);
  } catch {
    return null;
  }
}

function emailConfirmationMatches(
  expected: string | null,
  actual: string | null | undefined,
): boolean {
  if (expected === null) {
    return actual == null;
  }
  if (!isValidIsoDatetime(expected) || !isValidIsoDatetime(actual)) {
    return false;
  }
  return Date.parse(actual) === Date.parse(expected);
}

function verifySingleAccountInfo(
  account: ImportAccountVerifyItem,
  info: AccountInfoItem | undefined,
): ImportAccountMismatchCode | null {
  if (!info) {
    return "PdsAccountNotFound";
  }
  if (info.deactivatedAt != null && !isValidIsoDatetime(info.deactivatedAt)) {
    throw invalidResponse();
  }
  const actualEmail = tryNormalizeEmail(info.email);
  const expectedEmail = tryNormalizeEmail(account.email);
  if (
    actualEmail === null ||
    expectedEmail === null ||
    actualEmail !== expectedEmail
  ) {
    return "PdsEmailMismatch";
  }
  if (
    !emailConfirmationMatches(account.emailConfirmedAt, info.emailConfirmedAt)
  ) {
    return "PdsEmailConfirmationMismatch";
  }
  if (
    typeof info.handle !== "string" ||
    info.handle.trim().toLowerCase() !== account.handle.trim().toLowerCase()
  ) {
    return "PdsHandleMismatch";
  }
  const actualStatus = info.deactivatedAt != null ? "deactivated" : "active";
  if (actualStatus !== account.status) {
    return "PdsStatusMismatch";
  }
  return null;
}

/** Read-only pinned com.atproto.admin.getAccountInfos batch check for existing
 * stock PDS account import verification. Keeps outbound admin credentials
 * inside this closure and runs strictly outside database transactions. */
export async function readImportAccountInfos(
  input: ReadImportAccountInfosInput,
): Promise<ReadImportAccountInfosResult> {
  validateBatchAccounts(input.accounts);
  const host = await input.readHostEligibility();
  if (
    host?.onboardingMode !== "existing-stock" ||
    host.importState !== "pending"
  ) {
    throw new PdsImportError("PdsImportConflict");
  }
  const { internalUrl, authorization } = await resolvePinnedAdminTarget({
    placement: input.placement,
    registryVerifier: input.registryVerifier,
    hostId: input.hostId,
    revision: input.revision,
    serviceDid: input.serviceDid,
    publicUrl: input.publicUrl,
    internalUrl: input.internalUrl,
  });

  const searchParams = new URLSearchParams();
  for (const account of input.accounts) {
    searchParams.append("dids", account.did);
  }

  let raw: unknown;
  try {
    raw = await registryXrpc(
      internalUrl,
      `${getAccountInfosMethod}?${searchParams.toString()}`,
      undefined,
      authorization,
      input.registryVerifier,
      input.registryTransport ?? registryPdsFetch,
    );
  } catch (error: unknown) {
    throw adminReadFailure(error, getAccountInfosMethod);
  }

  const byDid = parseInfosResponse(raw);
  const mismatches: ImportAccountInfoMismatch[] = [];
  const matching: ImportAccountVerifyItem[] = [];
  for (const account of input.accounts) {
    const code = verifySingleAccountInfo(account, byDid.get(account.did));
    if (code !== null) {
      mismatches.push({ did: account.did, code });
    } else {
      matching.push(account);
    }
  }
  // The account infos do not carry takedowns; each needs its own read.
  const takedownTarget = {
    internalUrl,
    authorization,
    registryVerifier: input.registryVerifier,
    registryTransport: input.registryTransport,
  };
  for (let start = 0; start < matching.length; start += TAKEDOWN_READS) {
    const chunk = matching.slice(start, start + TAKEDOWN_READS);
    const observed = await Promise.all(
      chunk.map((account) => readTakedown(takedownTarget, account.did)),
    );
    chunk.forEach((account, index) => {
      if (observed[index] !== (account.takenDown === true)) {
        mismatches.push({ did: account.did, code: "PdsTakedownMismatch" });
      }
    });
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

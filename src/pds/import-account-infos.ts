import { z } from "zod";
import { DomainError } from "../accounts/errors.js";
import { normalizeEmail } from "../accounts/rules.js";
import type { createPdsPlacement } from "../database/drizzle/pds-placement.js";
import { registryXrpc } from "./client.mjs";
import { authorizeRegistryTarget } from "./registry-policy.mjs";
import type { snapshotPdsRegistryVerifier } from "./registry-targets.mjs";
import { registryPdsFetch } from "./registry-transport.mjs";

const getAccountInfosMethod = "com.atproto.admin.getAccountInfos";
const isoDatetimeSchema = z.iso.datetime({ offset: true });
const credentialFields = new Set([
  "password",
  "adminpassword",
  "privatekey",
  "privatekeys",
  "accessjwt",
  "refreshjwt",
  "signingsecret",
]);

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
  accounts: readonly ImportAccountVerifyItem[];
}

export type ImportAccountMismatchCode =
  | "PdsAccountNotFound"
  | "PdsEmailMismatch"
  | "PdsEmailConfirmationMismatch"
  | "PdsHandleMismatch"
  | "PdsStatusMismatch";

export interface ImportAccountInfoMismatch {
  did: string;
  code: ImportAccountMismatchCode;
}

export interface ReadImportAccountInfosResult {
  ok: boolean;
  mismatches: ImportAccountInfoMismatch[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalidResponse = (): DomainError =>
  new DomainError(
    "AccountUnavailable",
    502,
    `The source PDS returned an invalid ${getAccountInfosMethod} response`,
  );

const invalidRequest = (): Error & { code: "InvalidPdsImportRequest" } =>
  Object.assign(new Error("InvalidPdsImportRequest"), {
    code: "InvalidPdsImportRequest" as const,
  });

/** Admin observations must not carry credentials, including in nested records. */
function rejectAdminCredentials(value: unknown): void {
  const remaining: unknown[] = [value];
  while (remaining.length > 0) {
    const current = remaining.pop();
    if (Array.isArray(current)) {
      remaining.push(...current);
    } else if (isRecord(current)) {
      for (const [field, child] of Object.entries(current)) {
        if (credentialFields.has(field.toLowerCase())) {
          throw invalidResponse();
        }
        remaining.push(child);
      }
    }
  }
}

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

async function resolvePinnedCredentials(
  input: ReadImportAccountInfosInput,
): Promise<{
  internalUrl: string;
  authorization: string;
}> {
  const authorized: unknown = await authorizeRegistryTarget(
    input.placement,
    input.registryVerifier,
    {
      id: input.hostId,
      revision: input.revision,
      url: input.publicUrl,
      internalUrl: input.internalUrl,
      did: input.serviceDid,
    },
  );
  if (
    !isRecord(authorized) ||
    authorized.url !== input.publicUrl ||
    authorized.internalUrl !== input.internalUrl ||
    authorized.did !== input.serviceDid
  ) {
    throw Object.assign(new Error("PdsVerifierPolicyConflict"), {
      code: "PdsVerifierPolicyConflict",
    });
  }

  const credentials = await input.placement.resolveMigration(
    input.hostId,
    input.revision,
  );
  if (
    credentials?.url !== authorized.url ||
    credentials.internalUrl !== authorized.internalUrl ||
    credentials.did !== authorized.did ||
    typeof credentials.adminPassword !== "string" ||
    !credentials.adminPassword
  ) {
    throw new DomainError(
      "AccountUnavailable",
      502,
      "The source data server credentials are unavailable",
    );
  }

  const basicCredentials = Buffer.from(
    `admin:${credentials.adminPassword}`,
  ).toString("base64");
  return {
    internalUrl: authorized.internalUrl,
    authorization: `Basic ${basicCredentials}`,
  };
}

function parseInfosResponse(raw: unknown): Map<string, AccountInfoItem> {
  rejectAdminCredentials(raw);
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

function isValidIsoDatetime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    isoDatetimeSchema.safeParse(value).success &&
    Number.isFinite(Date.parse(value))
  );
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
  const { internalUrl, authorization } = await resolvePinnedCredentials(input);

  const searchParams = new URLSearchParams();
  for (const account of input.accounts) {
    searchParams.append("dids", account.did);
  }

  const raw = await registryXrpc(
    internalUrl,
    `${getAccountInfosMethod}?${searchParams.toString()}`,
    undefined,
    authorization,
    input.registryVerifier,
    input.registryTransport ?? registryPdsFetch,
  );

  const byDid = parseInfosResponse(raw);
  const mismatches: ImportAccountInfoMismatch[] = [];
  for (const account of input.accounts) {
    const code = verifySingleAccountInfo(account, byDid.get(account.did));
    if (code !== null) {
      mismatches.push({ did: account.did, code });
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

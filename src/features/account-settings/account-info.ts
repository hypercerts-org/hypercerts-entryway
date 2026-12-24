import { isValidDid } from "@atproto/syntax";
import {
  ACCOUNT_LIST_CHANGED,
  accountCursor,
  accountSearchTerm,
  parseAccountLimit,
  parseAccountPosition,
  parseEmailSearch,
  queryText,
} from "../../accounts/account-query.js";
import { DomainError } from "../../accounts/errors.js";
import type {
  AccountDirectory,
  AccountDirectoryItem,
  AccountDirectoryPage,
} from "../../database/account-directory.port.js";
import { HttpError } from "../../http/http-error.mjs";
import type {
  PdsAccountInfo,
  ReadAccountInfos,
} from "../../pds/account-info.js";
import type { TakedownPds } from "../../pds/account-takedown.js";

const MAX_DIDS = 100;
/** Accounts that are not public yet, or not any more. */
const HIDDEN_STATUSES = new Set(["provisioning", "departed", "deleted"]);

/** The hosts whose accounts and codes the caller may see; undefined for all. */
type HostIds = readonly string[] | undefined;

export interface AccountInfoCaller {
  hostIds: HostIds;
  assertHost(hostId: string | undefined): void;
}

/** The codes that belong to an account, and the one it signed up with. */
export interface AccountInviteFacts {
  invites: object[];
  invitedBy?: object;
  invitesDisabled: boolean;
}

export interface AccountInfoDependencies {
  accounts: { associatedPds(): Promise<TakedownPds[]> };
  accountDirectory: Pick<AccountDirectory, "list">;
  readAccountInfos: ReadAccountInfos;
  readInviteFacts(
    dids: readonly string[],
    options: { hostIds: HostIds },
  ): Promise<Map<string, AccountInviteFacts>>;
}

const invalid = (message: string) =>
  new HttpError(400, "InvalidRequest", message);

/** Entryway keeps whether an address is confirmed, and not when. So the time is
 * the PDS's if the PDS has the same address, and else that of the account. */
const confirmedAt = (email: string, info: PdsAccountInfo): string =>
  (info.email?.toLowerCase() === email ? info.emailConfirmedAt : undefined) ??
  info.indexedAt;

const accountView = (
  { did, handle, email, emailConfirmed }: AccountDirectoryItem,
  info: PdsAccountInfo,
  { invites, invitedBy, invitesDisabled }: AccountInviteFacts,
) => ({
  did,
  handle,
  email,
  emailConfirmed,
  ...(emailConfirmed ? { emailConfirmedAt: confirmedAt(email, info) } : {}),
  indexedAt: info.indexedAt,
  ...(info.deactivatedAt === undefined
    ? {}
    : { deactivatedAt: info.deactivatedAt }),
  ...(invitedBy === undefined ? {} : { invitedBy }),
  invites,
  invitesDisabled,
});

/** Accounts as the stock administrator methods show them, put together from
 * what Entryway and the PDS of each account own. The answer is whole or none:
 * one PDS that cannot be read fails it. */
export function createAccountInfo({
  accounts,
  accountDirectory,
  readAccountInfos,
  readInviteFacts,
}: AccountInfoDependencies) {
  /** One request to each host, all at the same time. */
  const readFromHosts = async (rows: readonly AccountDirectoryItem[]) => {
    const didsOn = new Map<string, string[]>();
    for (const { hostId, did } of rows) {
      const dids = didsOn.get(hostId);
      if (dids) dids.push(did);
      else didsOn.set(hostId, [did]);
    }
    const associated = await accounts.associatedPds();
    const answers = await Promise.all(
      [...didsOn].map(([hostId, dids]) => {
        const pds = associated.find(({ id }) => id === hostId);
        if (!pds)
          throw new DomainError(
            "UpstreamUnavailable",
            503,
            "The PDS of an account is not in service",
          );
        return readAccountInfos(pds, dids);
      }),
    );
    return new Map(answers.flatMap((infos) => [...infos]));
  };

  /** Leaves out an account that its PDS does not have. */
  const infoOf = async (
    { accounts: page }: AccountDirectoryPage,
    hostIds: HostIds,
  ) => {
    const rows = page.filter(({ status }) => !HIDDEN_STATUSES.has(status));
    if (!rows.length) return [];
    const infos = await readFromHosts(rows);
    const facts = await readInviteFacts(
      rows.map(({ did }) => did),
      { hostIds },
    );
    return rows.flatMap((row) => {
      const info = infos.get(row.did);
      return info ? [accountView(row, info, facts.get(row.did)!)] : [];
    });
  };

  const onHosts = (hostIds: HostIds) => (hostIds ? { hostIds } : {});

  return {
    /** One account. `assertHost` refuses a caller who may not see its host, and
     * is given undefined when there is no such account on `hostIds`. */
    async readOne(did: unknown, { hostIds, assertHost }: AccountInfoCaller) {
      if (typeof did !== "string" || !isValidDid(did))
        throw invalid("Provide a valid DID");
      const page = await accountDirectory.list({
        limit: 1,
        ...onHosts(hostIds),
        search: { by: "did", did },
      });
      assertHost(page.accounts[0]?.hostId);
      const [info] = await infoOf(page, hostIds);
      if (!info) throw new HttpError(400, "NotFound", "Account not found");
      return info;
    },

    /** Those of the named accounts that exist on `hostIds`. The answer does not
     * say that others were left out. */
    async readMany(
      dids: readonly unknown[],
      { hostIds }: Pick<AccountInfoCaller, "hostIds">,
    ) {
      if (
        dids.length < 1 ||
        dids.length > MAX_DIDS ||
        !dids.every(
          (did): did is string => typeof did === "string" && isValidDid(did),
        )
      )
        throw invalid("Provide 1 to 100 valid DIDs");
      const page = await accountDirectory.list({
        limit: MAX_DIDS,
        ...onHosts(hostIds),
        search: { by: "dids", dids },
      });
      return infoOf(page, hostIds);
    },

    /** A page can hold fewer accounts than `limit`, also none, and still have a
     * cursor: an account that is left out keeps its place in the pages. */
    async search(
      query: Record<string, unknown>,
      { hostIds }: Pick<AccountInfoCaller, "hostIds">,
    ) {
      const hostScoped = hostIds !== undefined;
      const cursor = queryText(query, "cursor");
      const search = query.email === undefined ? undefined : emailOf(query);
      const page = await accountDirectory
        .list({
          limit: parseAccountLimit(queryText(query, "limit")),
          ...(cursor === undefined
            ? {}
            : parseAccountPosition(cursor, hostScoped)),
          ...onHosts(hostIds),
          ...(search === undefined ? {} : { search }),
        })
        .catch((error: unknown) => {
          throw error instanceof Error &&
            error.message === "AccountCursorNotFound"
            ? invalid(ACCOUNT_LIST_CHANGED)
            : error;
        });
      const next = accountCursor(page, hostScoped);
      return {
        accounts: await infoOf(page, hostIds),
        ...(next === undefined ? {} : { cursor: next }),
      };
    },
  };
}

/** The refusal does not repeat the address. An empty one is refused, because
 * without it the search would list every account. */
function emailOf(query: Record<string, unknown>) {
  const term = accountSearchTerm(queryText(query, "email") ?? "");
  const search = term === null ? null : parseEmailSearch(term);
  if (search === null)
    throw invalid("Search by an email address or the start of one");
  return search;
}

export type AccountInfo = ReturnType<typeof createAccountInfo>;
